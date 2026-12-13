import { RgaDoc, type Op, type RgaSnapshot, type StateVector } from '@collab/crdt';

/** What durable storage holds for a document: a compacted snapshot plus the ops written since. */
export interface StoredState {
  snapshot: RgaSnapshot | null;
  ops: Op[];
}

export interface CompactionResult {
  /** Ops folded into the new snapshot (and removed from the op log). */
  foldedOps: number;
  /** Total ops the snapshot now covers. */
  totalOps: number;
}

export interface Persistence {
  createDocument(id: string): Promise<void>;
  documentExists(id: string): Promise<boolean>;

  /**
   * Everything not already covered by `sv`, read from one consistent view of storage: the
   * snapshot if it contains anything beyond `sv`, plus the ops in the log that `sv` lacks.
   * `loadSince(id, {})` loads the whole document.
   */
  loadSince(docId: string, sv: StateVector): Promise<StoredState>;

  /** Append ops to the log. Idempotent: ops already stored are ignored. Returns rows written. */
  appendOps(docId: string, ops: readonly Op[]): Promise<number>;

  /**
   * Fold the op log into the snapshot and delete the folded ops. Safe to call concurrently from
   * several servers; returns null if another server is compacting this document right now.
   */
  compact(docId: string): Promise<CompactionResult | null>;

  close(): Promise<void>;
}

/** A fixed client id for documents materialised server-side; servers never author ops. */
export const SERVER_REPLICA_ID = 'server';

/** Integrate stored state into a document (used for both initial load and resync). */
export function applyStoredState(doc: RgaDoc, stored: StoredState): void {
  if (stored.snapshot) {
    const snap = RgaDoc.fromJSON(stored.snapshot, SERVER_REPLICA_ID);
    doc.apply(snap.opsSince(doc.stateVector()));
  }
  doc.apply(stored.ops);
}

/** Build the doc a new snapshot represents: previous snapshot + every op in the log. */
export function foldIntoSnapshot(stored: StoredState): RgaDoc {
  const doc = stored.snapshot
    ? RgaDoc.fromJSON(stored.snapshot, SERVER_REPLICA_ID)
    : new RgaDoc(SERVER_REPLICA_ID);
  doc.apply(stored.ops);
  return doc;
}

/** Whether `a` has anything `b` lacks. */
export function svHasMore(a: StateVector, b: StateVector): boolean {
  return Object.entries(a).some(([client, seq]) => seq > (b[client] ?? 0));
}
