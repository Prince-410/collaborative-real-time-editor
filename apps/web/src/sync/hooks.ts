import type { SyncStatus } from '@collab/client';
import type { ClientId } from '@collab/crdt';
import type { AwarenessState } from '@collab/protocol';
import { useEffect, useState } from 'react';
import { CollabSession } from './session';

/** Open (and later dispose) the session for a document. */
export function useCollabSession(docId: string): CollabSession | null {
  const [session, setSession] = useState<CollabSession | null>(null);
  useEffect(() => {
    let disposed = false;
    let opened: CollabSession | null = null;
    void CollabSession.open(docId).then((s) => {
      if (disposed) return s.dispose();
      opened = s;
      s.start();
      setSession(s);
    });
    return () => {
      disposed = true;
      opened?.dispose();
      setSession(null);
    };
  }, [docId]);
  return session;
}

export interface SyncState {
  status: SyncStatus;
  pending: number;
  peers: ReadonlyMap<ClientId, AwarenessState>;
  simulatedOffline: boolean;
}

/** Connection status, pending edit count and presence, kept up to date. */
export function useSyncState(session: CollabSession): SyncState {
  const read = (): SyncState => ({
    status: session.client.status,
    pending: session.client.pendingCount,
    peers: new Map(session.client.presentPeers),
    simulatedOffline: session.client.isSimulatedOffline,
  });
  const [state, setState] = useState(read);
  useEffect(() => {
    const update = () => setState(read());
    update();
    const offs = [
      session.client.on('status', update),
      session.client.on('ack', update),
      session.client.on('peers', update),
      session.onChange(update),
    ];
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  return state;
}

/** The document text, refreshed at most every `intervalMs` (for previews and titles). */
export function useDocText(session: CollabSession, intervalMs = 150): string {
  const [text, setText] = useState(() => session.doc.toString());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    setText(session.doc.toString());
    const off = session.onChange(() => {
      timer ??= setTimeout(() => {
        timer = null;
        setText(session.doc.toString());
      }, intervalMs);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [session, intervalMs]);
  return text;
}
