import { type Op, type RgaSnapshot, type StateVector, idKey, svCovers } from '@collab/crdt';
import {
  type CompactionResult,
  type Persistence,
  type StoredState,
  foldIntoSnapshot,
  svHasMore,
} from './types';

interface MemoryDoc {
  snapshot: { state: RgaSnapshot; sv: StateVector; opCount: number } | null;
  ops: Map<string, Op>;
}

/** In-process storage with the same semantics as Postgres; for tests and DB-less local runs. */
export class MemoryPersistence implements Persistence {
  private docs = new Map<string, MemoryDoc>();

  async createDocument(id: string): Promise<void> {
    if (this.docs.has(id)) throw new Error(`document ${id} already exists`);
    this.docs.set(id, { snapshot: null, ops: new Map() });
  }

  async documentExists(id: string): Promise<boolean> {
    return this.docs.has(id);
  }

  async loadSince(docId: string, sv: StateVector): Promise<StoredState> {
    const doc = this.get(docId);
    const snapshot =
      doc.snapshot && svHasMore(doc.snapshot.sv, sv) ? clone(doc.snapshot.state) : null;
    const ops = [...doc.ops.values()].filter((op) => !svCovers(sv, op.id)).map(clone);
    return { snapshot, ops };
  }

  async appendOps(docId: string, ops: readonly Op[]): Promise<number> {
    const doc = this.get(docId);
    let written = 0;
    for (const op of ops) {
      const key = idKey(op.id);
      if (doc.ops.has(key) || (doc.snapshot && svCovers(doc.snapshot.sv, op.id))) continue;
      doc.ops.set(key, clone(op));
      written++;
    }
    return written;
  }

  async compact(docId: string): Promise<CompactionResult | null> {
    const doc = this.get(docId);
    if (doc.ops.size === 0) return { foldedOps: 0, totalOps: doc.snapshot?.opCount ?? 0 };
    const folded = foldIntoSnapshot({
      snapshot: doc.snapshot ? doc.snapshot.state : null,
      ops: [...doc.ops.values()],
    });
    const sv = folded.stateVector();
    const totalOps = Object.values(sv).reduce((a, b) => a + b, 0);
    doc.snapshot = { state: clone(folded.toJSON()), sv, opCount: totalOps };
    let foldedOps = 0;
    for (const [key, op] of doc.ops) {
      if (svCovers(sv, op.id)) {
        doc.ops.delete(key);
        foldedOps++;
      }
    }
    return { foldedOps, totalOps };
  }

  async close(): Promise<void> {}

  /** Test helper: number of ops currently in the log (not folded into the snapshot). */
  logSize(docId: string): number {
    return this.get(docId).ops.size;
  }

  private get(docId: string): MemoryDoc {
    const doc = this.docs.get(docId);
    if (!doc) throw new Error(`document ${docId} does not exist`);
    return doc;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
