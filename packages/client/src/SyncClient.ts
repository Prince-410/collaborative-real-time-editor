import {
  type ClientId,
  type Op,
  RgaDoc,
  type StateVector,
  type TextChange,
  mergeStateVectors,
} from '@collab/crdt';
import {
  AWARENESS_HEARTBEAT_MS,
  type AwarenessState,
  type ClientMessage,
  type ServerMessage,
  chunkOps,
} from '@collab/protocol';

/**
 * - `connecting`: opening a socket (first attempt or a reconnect)
 * - `syncing`:    socket open, handshake in progress
 * - `online`:     in sync; local edits stream to the server
 * - `offline`:    no connection (network down, server unreachable, or simulated); edits queue up
 * - `not_found`:  the document does not exist; the client stops retrying
 */
export type SyncStatus = 'connecting' | 'syncing' | 'online' | 'offline' | 'not_found';

export interface SyncClientEvents {
  /** Remote ops were integrated; apply `changes` (sequential) to the editor. */
  remoteChanges: (changes: TextChange[], ops: Op[]) => void;
  status: (status: SyncStatus) => void;
  /** Other users' presence changed. */
  peers: (peers: ReadonlyMap<ClientId, AwarenessState>) => void;
  /** The set of edits the server has durably stored grew (pending count may have dropped). */
  ack: (ackedSv: StateVector) => void;
  error: (message: string) => void;
}

export interface SyncClientOptions {
  /** WebSocket URL of the sync endpoint, e.g. ws://localhost:4000/ws */
  url: string;
  docId: string;
  /** The local replica. It may already contain offline edits restored from storage. */
  doc: RgaDoc;
  /** What the server had durably stored at the end of the previous session, if known. */
  ackedSv?: StateVector;
  /** How long to batch local keystrokes before sending. */
  flushDelayMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Injectable for Node (tests) and for deterministic jitter. */
  WebSocket?: typeof WebSocket;
  random?: () => number;
}

type Listeners = { [K in keyof SyncClientEvents]: Set<SyncClientEvents[K]> };

/**
 * Keeps a local RGA replica in sync with the server.
 *
 * The outbox is not stored separately: it is *derived* as "ops the server has not acknowledged",
 * i.e. `doc.opsSince(ackedSv)`. On every (re)connect the client says what it has (`hello`), the
 * server replies with what the client lacks plus its own state vector (`sync`), and the client
 * sends back exactly what the server lacks. Offline edits, lost frames and server restarts are
 * all handled by that one exchange; everything else is an optimisation.
 */
export class SyncClient {
  readonly doc: RgaDoc;
  readonly docId: string;

  private readonly opts: Required<Omit<SyncClientOptions, 'ackedSv' | 'doc' | 'docId'>>;
  private readonly listeners: Listeners = {
    remoteChanges: new Set(),
    status: new Set(),
    peers: new Set(),
    ack: new Set(),
    error: new Set(),
  };

  private ws: WebSocket | null = null;
  private _status: SyncStatus = 'offline';
  private ackedSv: StateVector;
  /** Local ops created while online, waiting for the next flush. */
  private unsent: Op[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private started = false;
  private simulatedOffline = false;
  private disposed = false;
  private presence: AwarenessState | null = null;
  private readonly peers = new Map<ClientId, AwarenessState>();

  constructor(options: SyncClientOptions) {
    this.doc = options.doc;
    this.docId = options.docId;
    this.ackedSv = { ...(options.ackedSv ?? {}) };
    this.opts = {
      url: options.url,
      flushDelayMs: options.flushDelayMs ?? 30,
      backoffBaseMs: options.backoffBaseMs ?? 500,
      backoffMaxMs: options.backoffMaxMs ?? 10_000,
      WebSocket: options.WebSocket ?? globalThis.WebSocket,
      random: options.random ?? Math.random,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  on<K extends keyof SyncClientEvents>(event: K, listener: SyncClientEvents[K]): () => void {
    this.listeners[event].add(listener);
    return () => this.listeners[event].delete(listener);
  }

  get status(): SyncStatus {
    return this._status;
  }

  /** Edits made locally that the server has not yet durably stored. */
  get pendingCount(): number {
    return this.doc.countOpsSince(this.ackedSv);
  }

  get ackedStateVector(): StateVector {
    return { ...this.ackedSv };
  }

  /** Other users currently present in the document, by client id. */
  get presentPeers(): ReadonlyMap<ClientId, AwarenessState> {
    return this.peers;
  }

  get isSimulatedOffline(): boolean {
    return this.simulatedOffline;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.connect();
  }

  /** Report ops produced by local edits (from `doc.insert` / `doc.delete`). */
  pushLocalOps(ops: readonly Op[]): void {
    if (ops.length === 0) return;
    // While not online, nothing to do: the reconnect handshake derives the outbox from `doc`.
    if (this._status !== 'online') return;
    this.unsent.push(...ops);
    this.flushTimer ??= setTimeout(() => this.flush(), this.opts.flushDelayMs);
  }

  /** Update our cursor/selection; sent immediately when online and re-sent as a heartbeat. */
  setPresence(state: AwarenessState | null): void {
    this.presence = state;
    if (this._status === 'online') this.send({ t: 'awareness', state });
  }

  /** Simulate going offline (for demos and tests): closes the socket and stops reconnecting. */
  setSimulatedOffline(offline: boolean): void {
    if (offline === this.simulatedOffline) return;
    this.simulatedOffline = offline;
    if (offline) {
      this.clearReconnect();
      this.closeSocket();
      this.setStatus('offline');
    } else {
      this.reconnectNow();
    }
  }

  /** Skip the backoff wait (e.g. when the browser reports it is back online). */
  reconnectNow(): void {
    if (!this.started || this.disposed || this.simulatedOffline || this._status === 'not_found') {
      return;
    }
    if (this.ws && this._status !== 'offline') return; // already connecting / connected
    this.clearReconnect();
    this.attempt = 0;
    this.connect();
  }

  dispose(): void {
    if (this.disposed) return;
    if (this._status === 'online') this.send({ t: 'awareness', state: null });
    this.flush();
    this.disposed = true;
    this.clearReconnect();
    this.stopHeartbeat();
    this.closeSocket();
    for (const set of Object.values(this.listeners)) set.clear();
  }

  // ---------------------------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------------------------

  private connect(): void {
    if (this.disposed || this.simulatedOffline) return;
    this.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new this.opts.WebSocket(this.opts.url);
    } catch (err) {
      this.emit('error', `could not open socket: ${String(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.setStatus('syncing');
      this.send({
        t: 'hello',
        docId: this.docId,
        clientId: this.doc.clientId,
        sv: this.doc.stateVector(),
      });
    };
    ws.onmessage = (event: MessageEvent) => {
      if (this.ws !== ws) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        this.emit('error', 'malformed message from server');
        return;
      }
      this.handleMessage(message);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onDisconnected();
    };
    ws.onerror = () => {
      // A close event always follows; reconnection is handled there.
    };
  }

  private onDisconnected(): void {
    this.stopHeartbeat();
    this.clearFlush();
    this.unsent = [];
    if (this.peers.size > 0) {
      this.peers.clear();
      this.emit('peers', this.peers);
    }
    if (this._status === 'not_found' || this.disposed) return;
    this.setStatus('offline');
    if (!this.simulatedOffline) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    // Exponential backoff with full jitter, so clients do not reconnect in lockstep after a
    // server restart.
    const cap = Math.min(this.opts.backoffMaxMs, this.opts.backoffBaseMs * 2 ** this.attempt);
    const delay = Math.round(this.opts.random() * cap);
    this.attempt = Math.min(this.attempt + 1, 16);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.stopHeartbeat();
    this.clearFlush();
    this.unsent = [];
    if (this.peers.size > 0) {
      this.peers.clear();
      this.emit('peers', this.peers);
    }
    if (ws && (ws.readyState === ws.CONNECTING || ws.readyState === ws.OPEN)) ws.close(1000);
  }

  // ---------------------------------------------------------------------------------------------
  // Protocol
  // ---------------------------------------------------------------------------------------------

  private handleMessage(message: ServerMessage): void {
    switch (message.t) {
      case 'sync': {
        const incoming = [...message.ops];
        if (message.snapshot) {
          const remote = RgaDoc.fromJSON(message.snapshot, '_snapshot');
          incoming.push(...remote.opsSince(this.doc.stateVector()));
        }
        this.applyRemote(incoming);
        // The server has durably stored exactly `message.sv`; send everything it lacks. This is
        // where offline edits (and anything lost in flight last session) get uploaded.
        this.ackedSv = { ...message.sv };
        this.emit('ack', this.ackedStateVector);
        const outgoing = this.doc.opsSince(message.sv);
        for (const chunk of chunkOps(outgoing)) this.send({ t: 'ops', ops: chunk });
        this.attempt = 0;
        this.setStatus('online');
        if (this.presence) this.send({ t: 'awareness', state: this.presence });
        this.startHeartbeat();
        break;
      }
      case 'ops':
        this.applyRemote(message.ops);
        break;
      case 'ack':
        this.ackedSv = mergeStateVectors(this.ackedSv, message.sv);
        this.emit('ack', this.ackedStateVector);
        break;
      case 'awareness':
        for (const { clientId, state } of message.peers) {
          if (clientId === this.doc.clientId) continue;
          if (state) this.peers.set(clientId, state);
          else this.peers.delete(clientId);
        }
        this.emit('peers', this.peers);
        break;
      case 'error':
        this.emit('error', `${message.code}: ${message.message}`);
        if (message.code === 'not_found') {
          this.setStatus('not_found');
          this.closeSocket();
        }
        break;
    }
  }

  private applyRemote(ops: Op[]): void {
    if (ops.length === 0) return;
    const changes = this.doc.apply(ops);
    // Ops relayed by the server are durable there (it persists before broadcasting), so they
    // are acknowledged too. Without this they would count as "pending" until our next write.
    const sv: StateVector = {};
    for (const op of ops) if (op.id.seq > (sv[op.id.client] ?? 0)) sv[op.id.client] = op.id.seq;
    this.ackedSv = mergeStateVectors(this.ackedSv, sv);
    if (changes.length > 0) this.emit('remoteChanges', changes, ops);
  }

  private flush(): void {
    this.clearFlush();
    if (this.unsent.length === 0 || this._status !== 'online') return;
    for (const chunk of chunkOps(this.unsent)) this.send({ t: 'ops', ops: chunk });
    this.unsent = [];
  }

  private clearFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.presence && this._status === 'online') {
        this.send({ t: 'awareness', state: this.presence });
      }
    }, AWARENESS_HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private send(message: ClientMessage): void {
    const ws = this.ws;
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  private setStatus(status: SyncStatus): void {
    if (status === this._status) return;
    this._status = status;
    this.emit('status', status);
  }

  private emit<K extends keyof SyncClientEvents>(
    event: K,
    ...args: Parameters<SyncClientEvents[K]>
  ): void {
    for (const listener of this.listeners[event]) {
      (listener as (...a: Parameters<SyncClientEvents[K]>) => void)(...args);
    }
  }
}
