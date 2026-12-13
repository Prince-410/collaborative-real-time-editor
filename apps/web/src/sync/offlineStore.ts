import { RgaDoc, type RgaSnapshot, type StateVector, mergeStateVectors } from '@collab/crdt';
import { type DBSchema, type IDBPDatabase, openDB } from 'idb';

/** What a browser remembers about a document between sessions. */
export interface StoredDoc {
  docId: string;
  /** The full local replica, including edits the server has not acknowledged yet. */
  snapshot: RgaSnapshot;
  /** What the server had durably stored, as far as this browser knows. */
  ackedSv: StateVector;
  savedAt: number;
}

interface Schema extends DBSchema {
  docs: { key: string; value: StoredDoc };
}

let dbPromise: Promise<IDBPDatabase<Schema>> | null = null;

function db(): Promise<IDBPDatabase<Schema>> {
  dbPromise ??= openDB<Schema>('collab-editor', 1, {
    upgrade(database) {
      database.createObjectStore('docs', { keyPath: 'docId' });
    },
  });
  return dbPromise;
}

export async function loadStoredDoc(docId: string): Promise<StoredDoc | null> {
  try {
    return (await (await db()).get('docs', docId)) ?? null;
  } catch (err) {
    // Private browsing or storage disabled: work online-only.
    console.warn('IndexedDB unavailable; offline persistence disabled', err);
    return null;
  }
}

export async function saveDoc(docId: string, doc: RgaDoc, ackedSv: StateVector): Promise<void> {
  const tx = (await db()).transaction('docs', 'readwrite');
  const existing = await tx.store.get(docId);
  let snapshot = doc.toJSON();
  let sv = ackedSv;
  if (existing) {
    // Another tab of the same document may have saved edits this tab has not seen (e.g. both
    // were offline). Merge the replicas instead of overwriting, so closing either tab never
    // loses the other's unsynced edits. The merge is synchronous, so the transaction stays open.
    const other = RgaDoc.fromJSON(existing.snapshot, '_stored');
    const missing = other.opsSince(doc.stateVector());
    if (missing.length > 0) {
      const merged = RgaDoc.fromJSON(snapshot, '_merged');
      merged.apply(missing);
      snapshot = merged.toJSON();
    }
    sv = mergeStateVectors(existing.ackedSv, ackedSv);
  }
  await tx.store.put({ docId, snapshot, ackedSv: sv, savedAt: Date.now() });
  await tx.done;
}

export async function deleteStoredDoc(docId: string): Promise<void> {
  try {
    await (await db()).delete('docs', docId);
  } catch {
    // ignore
  }
}

/** Debounced, serialised saves of one document. */
export class DocPersister {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly docId: string,
    private readonly doc: RgaDoc,
    private readonly ackedSv: () => StateVector,
    private readonly delayMs = 300,
  ) {}

  schedule(): void {
    this.dirty = true;
    this.timer ??= setTimeout(() => void this.flush(), this.delayMs);
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return this.chain;
    this.dirty = false;
    this.chain = this.chain
      .then(() => saveDoc(this.docId, this.doc, this.ackedSv()))
      .catch((err: unknown) => console.warn('failed to save document locally', err));
    return this.chain;
  }
}
