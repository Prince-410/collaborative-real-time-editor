import {
  type ClientId,
  type OpId,
  type StateVector,
  compareTimestamps,
  idKey,
  svCovers,
} from './ids';

/** Insert one UTF-16 code unit immediately after `origin` (null = start of document). */
export interface InsertOp {
  kind: 'ins';
  id: OpId;
  lamport: number;
  origin: OpId | null;
  ch: string;
}

/** Tombstone the character inserted by `target`. */
export interface DeleteOp {
  kind: 'del';
  id: OpId;
  lamport: number;
  target: OpId;
}

export type Op = InsertOp | DeleteOp;

/**
 * A change to the visible text, expressed in visible-character offsets. A list of changes returned
 * by `apply` is *sequential*: each change's offsets refer to the text after the previous change.
 */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/**
 * A position that survives concurrent edits: the id of the character immediately to its left, or
 * null for the start of the document.
 */
export type RelPos = OpId | null;

/** Compact serialised form, used for snapshots in Postgres and IndexedDB. */
export interface RgaSnapshot {
  v: 1;
  /** Client-id table; rows below refer to clients by index into it. */
  clients: string[];
  /** [client, seq, lamport, originClient (-1 = none), originSeq, ch, deleted] in document order. */
  items: [number, number, number, number, number, string, 0 | 1][];
  /** [client, seq, lamport, targetClient, targetSeq] */
  deletes: [number, number, number, number, number][];
  /** Ops that arrived before their causal dependencies. */
  pending: Op[];
}

interface Item {
  id: OpId;
  lamport: number;
  origin: OpId | null;
  ch: string;
  deleted: boolean;
}

/** Causal order: Lamport timestamps never decrease along happens-before. */
export function compareOps(a: Op, b: Op): number {
  return compareTimestamps(a.lamport, a.id.client, b.lamport, b.id.client) || a.id.seq - b.id.seq;
}

/**
 * Replicated Growable Array (RGA): a sequence CRDT for collaborative plain text.
 *
 * Every character is an item that remembers the character it was typed after (its *origin*).
 * Concurrent inserts after the same origin are ordered by (lamport, client), highest first. Deleted
 * characters stay in the sequence as tombstones so that later ops can still refer to them.
 *
 * Replicas that have integrated the same set of ops hold identical sequences, regardless of the
 * order the ops arrived in.
 */
export class RgaDoc {
  readonly clientId: ClientId;

  private items: Item[] = [];
  private byKey = new Map<string, Item>();
  private deleteOps = new Map<string, DeleteOp>();
  private sv: StateVector = {};
  private maxLamport = 0;
  private visibleCount = 0;
  /** Ops that are not yet causally ready, keyed by op id. */
  private pending = new Map<string, Op>();
  /** Pending ops indexed by the key of the op each one is blocked on. */
  private waiting = new Map<string, Op[]>();
  /**
   * The most recently inserted item, with its array position and the number of visible items
   * before it. Typing (and syncing typed text) inserts each character after the previous one, so
   * this turns the O(n) origin lookup into O(1) for the common case. Kept exact by every mutation.
   */
  private hint: { item: Item; pos: number; visibleBefore: number } | null = null;

  constructor(clientId: ClientId) {
    if (!clientId) throw new Error('clientId must be a non-empty string');
    this.clientId = clientId;
  }

  /** Number of visible characters. */
  get length(): number {
    return this.visibleCount;
  }

  /** Number of received ops still waiting for their causal dependencies. */
  get pendingCount(): number {
    return this.pending.size;
  }

  toString(): string {
    const chars: string[] = [];
    for (const it of this.items) if (!it.deleted) chars.push(it.ch);
    return chars.join('');
  }

  stateVector(): StateVector {
    return { ...this.sv };
  }

  // ---------------------------------------------------------------------------------------------
  // Local edits. These apply immediately and return the ops to broadcast.
  // ---------------------------------------------------------------------------------------------

  insert(index: number, text: string): InsertOp[] {
    this.checkRange(index, 0);
    if (text.length === 0) return [];

    let origin: OpId | null = null;
    let pos = 0;
    if (index > 0) {
      const p = this.findVisible(index - 1);
      origin = this.items[p]!.id;
      pos = p + 1;
    }

    // A new local op has the highest Lamport timestamp this replica has seen, so RGA places it
    // directly after its origin; no need to scan past concurrent siblings.
    const ops: InsertOp[] = [];
    const newItems: Item[] = [];
    for (let i = 0; i < text.length; i++) {
      const op: InsertOp = {
        kind: 'ins',
        id: this.nextId(),
        lamport: ++this.maxLamport,
        origin,
        ch: text[i]!,
      };
      const item = itemFromOp(op);
      this.byKey.set(idKey(op.id), item);
      newItems.push(item);
      ops.push(op);
      origin = op.id;
    }
    this.spliceItems(pos, newItems);
    this.visibleCount += newItems.length;
    this.hint = {
      item: newItems[newItems.length - 1]!,
      pos: pos + newItems.length - 1,
      visibleBefore: index + newItems.length - 1,
    };
    return ops;
  }

  delete(index: number, length: number): DeleteOp[] {
    this.checkRange(index, length);
    if (length === 0) return [];

    const ops: DeleteOp[] = [];
    let p = this.findVisible(index);
    let remaining = length;
    while (remaining > 0) {
      const it = this.items[p++]!;
      if (it.deleted) continue;
      const op: DeleteOp = {
        kind: 'del',
        id: this.nextId(),
        lamport: ++this.maxLamport,
        target: it.id,
      };
      it.deleted = true;
      this.deleteOps.set(idKey(op.id), op);
      ops.push(op);
      remaining--;
    }
    this.visibleCount -= length;
    this.hint = null;
    return ops;
  }

  // ---------------------------------------------------------------------------------------------
  // Remote ops
  // ---------------------------------------------------------------------------------------------

  /**
   * Integrate ops from other replicas, in any order, including duplicates. Ops whose causal
   * dependencies are missing are buffered until those dependencies arrive.
   *
   * @returns the resulting visible-text changes, in sequential order.
   */
  apply(ops: readonly Op[]): TextChange[] {
    const changes: TextChange[] = [];
    // Sorting by Lamport time gives a causal order, so a batch rarely needs the pending buffer.
    for (const op of [...ops].sort(compareOps)) this.receive(op, changes);
    return changes;
  }

  /**
   * All integrated ops that a replica with state vector `sv` is missing, in causal order. Applying
   * them in this order never needs the pending buffer.
   */
  opsSince(sv: StateVector = {}): Op[] {
    const out: Op[] = [];
    for (const it of this.items) {
      if (!svCovers(sv, it.id)) out.push(opFromItem(it));
    }
    for (const d of this.deleteOps.values()) {
      if (!svCovers(sv, d.id)) out.push(d);
    }
    return out.sort(compareOps);
  }

  /** Ops received but not yet integrated because a causal dependency is still missing. */
  pendingOps(): Op[] {
    return [...this.pending.values()];
  }

  /** Number of integrated ops a replica with state vector `sv` is missing. */
  countOpsSince(sv: StateVector): number {
    let n = 0;
    for (const [client, seq] of Object.entries(this.sv)) n += Math.max(0, seq - (sv[client] ?? 0));
    return n;
  }

  // ---------------------------------------------------------------------------------------------
  // Positions (for cursors and selections)
  // ---------------------------------------------------------------------------------------------

  relPos(index: number): RelPos {
    const clamped = Math.min(Math.max(index, 0), this.visibleCount);
    if (clamped === 0) return null;
    const { client, seq } = this.items[this.findVisible(clamped - 1)]!.id;
    return { client, seq };
  }

  /** Resolve a relative position to a visible offset, or null if its character is unknown here. */
  absPos(rel: RelPos): number | null {
    if (rel === null) return 0;
    const target = this.byKey.get(idKey(rel));
    if (!target) return null;
    let visible = 0;
    for (const it of this.items) {
      if (!it.deleted) visible++;
      if (it === target) break;
    }
    return visible;
  }

  // ---------------------------------------------------------------------------------------------
  // Serialisation
  // ---------------------------------------------------------------------------------------------

  toJSON(): RgaSnapshot {
    const clients: string[] = [];
    const index = new Map<string, number>();
    const ci = (client: string): number => {
      let i = index.get(client);
      if (i === undefined) {
        i = clients.length;
        clients.push(client);
        index.set(client, i);
      }
      return i;
    };
    const items = this.items.map((it): RgaSnapshot['items'][number] => [
      ci(it.id.client),
      it.id.seq,
      it.lamport,
      it.origin ? ci(it.origin.client) : -1,
      it.origin ? it.origin.seq : 0,
      it.ch,
      it.deleted ? 1 : 0,
    ]);
    const deletes = [...this.deleteOps.values()].map((d): RgaSnapshot['deletes'][number] => [
      ci(d.id.client),
      d.id.seq,
      d.lamport,
      ci(d.target.client),
      d.target.seq,
    ]);
    return { v: 1, clients, items, deletes, pending: [...this.pending.values()] };
  }

  /** Rebuild a document from a snapshot. `clientId` is the id this replica will use for new edits. */
  static fromJSON(snapshot: RgaSnapshot, clientId: ClientId): RgaDoc {
    if (snapshot.v !== 1) throw new Error(`unsupported snapshot version ${String(snapshot.v)}`);
    const doc = new RgaDoc(clientId);
    const client = (i: number): string => {
      const c = snapshot.clients[i];
      if (c === undefined) throw new Error(`snapshot refers to unknown client index ${i}`);
      return c;
    };
    for (const [c, seq, lamport, oc, oseq, ch, deleted] of snapshot.items) {
      const item: Item = {
        id: { client: client(c), seq },
        lamport,
        origin: oc < 0 ? null : { client: client(oc), seq: oseq },
        ch,
        deleted: deleted === 1,
      };
      doc.items.push(item);
      doc.byKey.set(idKey(item.id), item);
      if (!item.deleted) doc.visibleCount++;
      doc.observe(item.id, lamport);
    }
    for (const [c, seq, lamport, tc, tseq] of snapshot.deletes) {
      const op: DeleteOp = {
        kind: 'del',
        id: { client: client(c), seq },
        lamport,
        target: { client: client(tc), seq: tseq },
      };
      doc.deleteOps.set(idKey(op.id), op);
      doc.observe(op.id, lamport);
    }
    // Re-receive buffered ops so they are indexed by what they wait on (and integrate if ready).
    doc.apply(snapshot.pending);
    return doc;
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private nextId(): OpId {
    const seq = (this.sv[this.clientId] ?? 0) + 1;
    this.sv[this.clientId] = seq;
    return { client: this.clientId, seq };
  }

  private observe(id: OpId, lamport: number): void {
    if (id.seq > (this.sv[id.client] ?? 0)) this.sv[id.client] = id.seq;
    if (lamport > this.maxLamport) this.maxLamport = lamport;
  }

  /**
   * The key of the op that must be integrated before `op` can be, or null if `op` is causally
   * ready: it must be next in its client's sequence, and the character it refers to must exist.
   */
  private blockerOf(op: Op): string | null {
    const expected = (this.sv[op.id.client] ?? 0) + 1;
    if (op.id.seq > expected) return idKey({ client: op.id.client, seq: op.id.seq - 1 });
    const dep = op.kind === 'ins' ? op.origin : op.target;
    if (dep !== null && !this.byKey.has(idKey(dep))) return idKey(dep);
    return null;
  }

  private receive(op: Op, changes: TextChange[]): void {
    const key = idKey(op.id);
    if (svCovers(this.sv, op.id) || this.pending.has(key)) return; // duplicate

    const blocker = this.blockerOf(op);
    if (blocker !== null) {
      this.pending.set(key, op);
      this.addWaiter(blocker, op);
      return;
    }

    this.integrate(op, changes);

    // Wake ops that were waiting for this one; each either integrates (waking its own waiters)
    // or goes back to waiting on its next missing dependency.
    const woken = [key];
    while (woken.length > 0) {
      const integrated = woken.pop()!;
      const waiters = this.waiting.get(integrated);
      if (!waiters) continue;
      this.waiting.delete(integrated);
      for (const w of waiters) {
        const b = this.blockerOf(w);
        if (b !== null) {
          this.addWaiter(b, w);
        } else {
          const wKey = idKey(w.id);
          this.pending.delete(wKey);
          this.integrate(w, changes);
          woken.push(wKey);
        }
      }
    }
  }

  private addWaiter(blocker: string, op: Op): void {
    const list = this.waiting.get(blocker);
    if (list) list.push(op);
    else this.waiting.set(blocker, [op]);
  }

  private integrate(op: Op, changes: TextChange[]): void {
    this.observe(op.id, op.lamport);
    if (op.kind === 'ins') this.integrateInsert(op, changes);
    else this.integrateDelete(op, changes);
  }

  private integrateInsert(op: InsertOp, changes: TextChange[]): void {
    const items = this.items;
    let pos = 0;
    let visible = 0;

    if (op.origin !== null) {
      const origin = this.byKey.get(idKey(op.origin))!;
      const hint = this.hint;
      if (hint !== null && hint.item === origin && items[hint.pos] === origin) {
        pos = hint.pos;
        visible = hint.visibleBefore;
      } else {
        while (items[pos] !== origin) {
          if (!items[pos]!.deleted) visible++;
          pos++;
        }
      }
      if (!origin.deleted) visible++;
      pos++;
    }

    // RGA rule: skip items with a larger (lamport, client) than ours. Anything inserted after
    // such an item is causally later still, so whole subtrees are skipped; the first smaller
    // item marks where we belong.
    while (pos < items.length) {
      const it = items[pos]!;
      if (compareTimestamps(it.lamport, it.id.client, op.lamport, op.id.client) < 0) break;
      if (!it.deleted) visible++;
      pos++;
    }

    const item = itemFromOp(op);
    items.splice(pos, 0, item);
    this.byKey.set(idKey(op.id), item);
    this.visibleCount++;
    this.hint = { item, pos, visibleBefore: visible };
    pushChange(changes, { from: visible, to: visible, insert: op.ch });
  }

  private integrateDelete(op: DeleteOp, changes: TextChange[]): void {
    this.deleteOps.set(idKey(op.id), op);
    const target = this.byKey.get(idKey(op.target))!;
    if (target.deleted) return; // concurrent delete of the same character

    let pos = 0;
    let visible = 0;
    const hint = this.hint;
    if (hint !== null && hint.item === target) {
      pos = hint.pos;
      visible = hint.visibleBefore;
    } else {
      while (this.items[pos] !== target) {
        if (!this.items[pos]!.deleted) visible++;
        pos++;
      }
      // A visible item before the hint disappears, so fewer visible items precede the hint.
      if (hint !== null && pos < hint.pos) hint.visibleBefore--;
    }
    target.deleted = true;
    this.visibleCount--;
    pushChange(changes, { from: visible, to: visible + 1, insert: '' });
  }

  /** Array position of the `index`-th visible item. */
  private findVisible(index: number): number {
    let seen = 0;
    for (let p = 0; p < this.items.length; p++) {
      if (this.items[p]!.deleted) continue;
      if (seen === index) return p;
      seen++;
    }
    throw new RangeError(`visible index ${index} out of range (length ${this.visibleCount})`);
  }

  private checkRange(index: number, length: number): void {
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(length) ||
      index < 0 ||
      length < 0 ||
      index + length > this.visibleCount
    ) {
      throw new RangeError(
        `range [${index}, ${index + length}) out of bounds (length ${this.visibleCount})`,
      );
    }
  }

  private spliceItems(pos: number, newItems: Item[]): void {
    // Spreading a very large array into splice() can overflow the call stack (e.g. a big paste).
    if (newItems.length < 10_000) {
      this.items.splice(pos, 0, ...newItems);
    } else {
      this.items = this.items.slice(0, pos).concat(newItems, this.items.slice(pos));
    }
  }
}

function itemFromOp(op: InsertOp): Item {
  return { id: op.id, lamport: op.lamport, origin: op.origin, ch: op.ch, deleted: false };
}

function opFromItem(it: Item): InsertOp {
  return { kind: 'ins', id: it.id, lamport: it.lamport, origin: it.origin, ch: it.ch };
}

/** Append a change, merging it with the previous one where that is lossless (typing runs). */
function pushChange(changes: TextChange[], c: TextChange): void {
  const last = changes[changes.length - 1];
  if (last) {
    const lastIsInsert = last.from === last.to;
    const lastIsDelete = last.insert === '';
    const cIsInsert = c.from === c.to;
    const cIsDelete = c.insert === '';
    if (lastIsInsert && cIsInsert && c.from === last.from + last.insert.length) {
      last.insert += c.insert;
      return;
    }
    if (lastIsDelete && cIsDelete && c.from === last.from) {
      last.to += c.to - c.from; // forward delete run
      return;
    }
    if (lastIsDelete && cIsDelete && c.to === last.from) {
      last.from = c.from; // backward delete run
      return;
    }
  }
  changes.push(c);
}
