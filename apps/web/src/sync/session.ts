import { SyncClient } from '@collab/client';
import { type Op, RgaDoc } from '@collab/crdt';
import { randomId } from '@collab/protocol';
import { wsUrl } from '../config';
import { DocPersister, loadStoredDoc } from './offlineStore';

/**
 * Everything one open document needs: the local CRDT replica, the sync client, and local
 * persistence. Restores the replica from IndexedDB first, so the document is readable and
 * editable immediately, even with no network.
 */
export class CollabSession {
  private readonly persister: DocPersister;
  private readonly changeListeners = new Set<() => void>();
  private readonly cleanups: (() => void)[] = [];

  private constructor(
    readonly docId: string,
    readonly doc: RgaDoc,
    readonly client: SyncClient,
    /** Whether the document was restored from this browser's storage. */
    readonly restored: boolean,
  ) {
    this.persister = new DocPersister(docId, doc, () => client.ackedStateVector);
    this.cleanups.push(
      client.on('remoteChanges', () => {
        this.persister.schedule();
        this.emitChange();
      }),
      client.on('ack', () => this.persister.schedule()),
    );
  }

  static async open(docId: string): Promise<CollabSession> {
    const stored = await loadStoredDoc(docId);
    // A fresh client id per tab session: two tabs never collide on sequence numbers, and a
    // restored replica keeps its old ops under their original ids.
    const clientId = randomId(10);
    const doc = stored ? RgaDoc.fromJSON(stored.snapshot, clientId) : new RgaDoc(clientId);
    const client = new SyncClient({ url: wsUrl, docId, doc, ackedSv: stored?.ackedSv });
    return new CollabSession(docId, doc, client, stored !== null);
  }

  start(): void {
    const onOnline = () => this.client.reconnectNow();
    const onHide = () => void this.persister.flush();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onHide();
      else this.client.reconnectNow();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVisibility);
    this.cleanups.push(() => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisibility);
    });
    this.client.start();
  }

  /** Ops from a local edit (already applied to `doc`). */
  pushLocalOps(ops: Op[]): void {
    if (ops.length === 0) return;
    this.client.pushLocalOps(ops);
    this.persister.schedule();
    this.emitChange();
  }

  /** Fires after any local or remote change to the text. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  dispose(): void {
    for (const fn of this.cleanups.splice(0)) fn();
    void this.persister.flush();
    this.client.dispose();
    this.changeListeners.clear();
  }

  private emitChange(): void {
    for (const l of this.changeListeners) l();
  }
}
