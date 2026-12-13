import { type ClientId, type Op, RgaDoc, type StateVector, svCovers } from '@collab/crdt';
import { AWARENESS_TIMEOUT_MS, type AwarenessState, type ServerMessage } from '@collab/protocol';
import type { Config } from './config';
import { log } from './log';
import { type Persistence, SERVER_REPLICA_ID, applyStoredState } from './persistence/types';
import type { BusEnvelope, PubSub } from './pubsub/types';

/** One local WebSocket connection, as seen by a room. */
export interface Peer {
  readonly clientId: ClientId;
  send(message: ServerMessage): void;
}

export interface RoomDeps {
  config: Pick<Config, 'compactAfterOps' | 'roomIdleMs' | 'antiEntropyMs'>;
  persistence: Persistence;
  pubsub: PubSub;
  /** Called when the room has had no local peers for `roomIdleMs`. */
  onIdle: (room: Room) => void;
  now?: () => number;
}

interface PresenceEntry {
  state: AwarenessState;
  lastSeen: number;
  /** The local connection that owns this entry, or null if it lives on another server. */
  peer: Peer | null;
}

export class RoomClosedError extends Error {
  constructor(docId: string) {
    super(`room ${docId} is closed`);
  }
}

const AWARENESS_SWEEP_MS = 5_000;

/**
 * The in-memory replica of one document on one server instance.
 *
 * Invariant: everything in `doc` is durable in Postgres. Client ops are persisted *before* they are
 * applied in memory, and ops from other servers (via the bus) or from Postgres were persisted by
 * whoever wrote them. So the state vector we hand out in `sync` and `ack` never claims more than
 * storage holds, and a client never drops an edit the server could still lose.
 */
export class Room {
  private readonly doc = new RgaDoc(SERVER_REPLICA_ID);
  private readonly peers = new Set<Peer>();
  private readonly presence = new Map<ClientId, PresenceEntry>();
  /** Serialises writes so ops are persisted and applied in arrival order. */
  private writeQueue: Promise<void> = Promise.resolve();
  private opsSinceCompaction = 0;
  private closed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly now: () => number;
  private unsubscribe: (() => Promise<void>) | null = null;

  private constructor(
    readonly docId: string,
    private readonly deps: RoomDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Subscribe to the bus *before* reading storage, buffering what arrives meanwhile. Otherwise an
   * op another server persists and publishes between our read and our subscribe would be missed.
   */
  static async load(docId: string, deps: RoomDeps): Promise<Room> {
    const room = new Room(docId, deps);
    const buffered: BusEnvelope[] = [];
    let live = false;
    room.unsubscribe = await deps.pubsub.subscribe(docId, (env) => {
      if (live) room.onBus(env);
      else buffered.push(env);
    });
    try {
      applyStoredState(room.doc, await deps.persistence.loadSince(docId, {}));
    } catch (err) {
      await room.unsubscribe();
      throw err;
    }
    live = true;
    for (const env of buffered) room.onBus(env);
    room.startTimers();
    log.info('room loaded', { docId, chars: room.doc.length });
    return room;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Current text (for tests and debugging). */
  text(): string {
    return this.doc.toString();
  }

  stateVector(): StateVector {
    return this.doc.stateVector();
  }

  // ---------------------------------------------------------------------------------------------
  // Local peers
  // ---------------------------------------------------------------------------------------------

  join(peer: Peer, clientSv: StateVector): void {
    if (this.closed) throw new RoomClosedError(this.docId);
    this.peers.add(peer);
    this.cancelIdleTimer();

    // A client that has nothing gets a compact snapshot instead of the full op history. Ops we
    // are still buffering (waiting on a dependency) are forwarded too: they were broadcast when
    // they arrived, before this client was here, and would otherwise never reach it.
    const fresh = Object.keys(clientSv).length === 0 && this.doc.length > 0;
    peer.send({
      t: 'sync',
      ops: [...(fresh ? [] : this.doc.opsSince(clientSv)), ...this.doc.pendingOps()],
      snapshot: fresh ? this.doc.toJSON() : null,
      sv: this.doc.stateVector(),
    });

    const others = [...this.presence]
      .filter(([clientId]) => clientId !== peer.clientId)
      .map(([clientId, entry]) => ({ clientId, state: entry.state }));
    if (others.length > 0) peer.send({ t: 'awareness', peers: others });
  }

  leave(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    const entry = this.presence.get(peer.clientId);
    // Only clear presence this connection owns: after a reconnect, an old half-open socket may
    // close after the new one has already announced itself.
    if (entry && entry.peer === peer) this.setPresence(peer.clientId, null, peer);
    if (this.peers.size === 0) this.scheduleIdle();
  }

  /** Persist, apply and fan out ops from a local client, then acknowledge them. */
  receiveOps(peer: Peer, ops: Op[]): Promise<void> {
    const task = this.writeQueue.then(() => this.writeOps(peer, ops));
    this.writeQueue = task.catch(() => {});
    return task;
  }

  updatePresence(peer: Peer, state: AwarenessState | null): void {
    this.setPresence(peer.clientId, state, peer);
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------------------------

  /** Re-read storage for anything this replica is missing (lost bus messages). */
  async resync(): Promise<void> {
    if (this.closed) return;
    const before = this.doc.stateVector();
    const stored = await this.deps.persistence.loadSince(this.docId, before);
    if (!stored.snapshot && stored.ops.length === 0) return;
    applyStoredState(this.doc, stored);
    const missed = this.doc.opsSince(before);
    if (missed.length > 0) {
      log.info('resync recovered ops', { docId: this.docId, ops: missed.length });
      this.broadcast({ t: 'ops', ops: missed });
    }
  }

  async compact(): Promise<void> {
    try {
      const result = await this.deps.persistence.compact(this.docId);
      if (result && result.foldedOps > 0) log.info('compacted', { docId: this.docId, ...result });
    } catch (err) {
      log.warn('compaction failed', { docId: this.docId, err });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelIdleTimer();
    for (const t of this.timers) clearInterval(t);
    await this.unsubscribe?.().catch(() => {});
    await this.writeQueue;
    await this.compact();
    log.info('room closed', { docId: this.docId });
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private async writeOps(peer: Peer, ops: Op[]): Promise<void> {
    if (this.closed) throw new RoomClosedError(this.docId);
    const sv = this.doc.stateVector();
    const fresh = ops.filter((op) => !svCovers(sv, op.id));
    if (fresh.length > 0) {
      // 1. Durable first. If this throws, nothing was applied and the client keeps the ops.
      const written = await this.deps.persistence.appendOps(this.docId, fresh);
      // 2. Apply, 3. fan out to local peers and other servers.
      this.doc.apply(fresh);
      this.broadcast({ t: 'ops', ops: fresh }, peer);
      this.deps.pubsub
        .publish(this.docId, { kind: 'ops', ops: fresh })
        .catch((err: unknown) => log.warn('publish failed', { docId: this.docId, err }));
      this.opsSinceCompaction += written;
      if (this.opsSinceCompaction >= this.deps.config.compactAfterOps) {
        this.opsSinceCompaction = 0;
        void this.compact();
      }
    }
    // 4. Acknowledge. The sender can now forget everything covered by this state vector.
    peer.send({ t: 'ack', sv: this.doc.stateVector() });
  }

  private onBus(envelope: BusEnvelope): void {
    if (this.closed) return;
    const message = envelope.message;
    if (message.kind === 'ops') {
      const sv = this.doc.stateVector();
      const fresh = message.ops.filter((op) => !svCovers(sv, op.id));
      if (fresh.length === 0) return;
      this.doc.apply(fresh);
      this.broadcast({ t: 'ops', ops: fresh });
    } else {
      const { clientId, state } = message;
      if (state) this.presence.set(clientId, { state, lastSeen: this.now(), peer: null });
      else this.presence.delete(clientId);
      this.broadcast({ t: 'awareness', peers: [{ clientId, state }] });
    }
  }

  private setPresence(clientId: ClientId, state: AwarenessState | null, peer: Peer): void {
    if (state) this.presence.set(clientId, { state, lastSeen: this.now(), peer });
    else this.presence.delete(clientId);
    this.broadcast({ t: 'awareness', peers: [{ clientId, state }] }, peer);
    this.deps.pubsub
      .publish(this.docId, { kind: 'awareness', clientId, state })
      .catch((err: unknown) => log.warn('publish failed', { docId: this.docId, err }));
  }

  /** Drop presence nobody has refreshed lately (e.g. its server crashed without saying goodbye). */
  private sweepPresence(): void {
    const cutoff = this.now() - AWARENESS_TIMEOUT_MS;
    const expired: { clientId: ClientId; state: null }[] = [];
    for (const [clientId, entry] of this.presence) {
      if (entry.lastSeen < cutoff) {
        this.presence.delete(clientId);
        expired.push({ clientId, state: null });
      }
    }
    if (expired.length > 0) this.broadcast({ t: 'awareness', peers: expired });
  }

  private broadcast(message: ServerMessage, except?: Peer): void {
    for (const p of this.peers) if (p !== except) p.send(message);
  }

  private startTimers(): void {
    const sweep = setInterval(() => this.sweepPresence(), AWARENESS_SWEEP_MS);
    const antiEntropy = setInterval(() => {
      if (this.peers.size === 0) return;
      this.resync().catch((err: unknown) =>
        log.warn('anti-entropy resync failed', { docId: this.docId, err }),
      );
    }, this.deps.config.antiEntropyMs);
    for (const t of [sweep, antiEntropy]) {
      t.unref();
      this.timers.push(t);
    }
  }

  private scheduleIdle(): void {
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.peers.size === 0) this.deps.onIdle(this);
    }, this.deps.config.roomIdleMs);
    this.idleTimer.unref();
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
