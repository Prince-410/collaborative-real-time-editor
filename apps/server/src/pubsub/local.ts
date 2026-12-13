import type { BusEnvelope, BusHandler, BusMessage, PubSub } from './types';

/**
 * An in-process bus shared by several server instances in the same process. Used by tests to run
 * a multi-instance cluster without Redis, and by single-process local runs.
 */
export class LocalBus {
  private readonly members = new Set<LocalPubSub>();
  /** Tests can set this to simulate a lossy bus. */
  dropMessages = false;

  connect(serverId: string): LocalPubSub {
    const member = new LocalPubSub(this, serverId);
    this.members.add(member);
    return member;
  }

  /** @internal */
  deliver(envelope: BusEnvelope): void {
    if (this.dropMessages) return;
    for (const m of this.members) m.receive(envelope);
  }

  /** @internal */
  leave(member: LocalPubSub): void {
    this.members.delete(member);
  }

  /** Simulate every member reconnecting after an outage. */
  simulateReconnect(): void {
    for (const m of this.members) m.reconnected();
  }
}

export class LocalPubSub implements PubSub {
  private readonly handlers = new Map<string, Set<BusHandler>>();
  private readonly reconnectHandlers: (() => void)[] = [];

  constructor(
    private readonly bus: LocalBus,
    private readonly serverId: string,
  ) {}

  async subscribe(docId: string, handler: BusHandler): Promise<() => Promise<void>> {
    let set = this.handlers.get(docId);
    if (!set) {
      set = new Set();
      this.handlers.set(docId, set);
    }
    set.add(handler);
    return async () => {
      const current = this.handlers.get(docId);
      current?.delete(handler);
      if (current?.size === 0) this.handlers.delete(docId);
    };
  }

  async publish(docId: string, message: BusMessage): Promise<void> {
    // Serialise like the real transport, and deliver asynchronously like a network would.
    const envelope = JSON.parse(
      JSON.stringify({ from: this.serverId, docId, message }),
    ) as BusEnvelope;
    queueMicrotask(() => this.bus.deliver(envelope));
  }

  onReconnect(handler: () => void): void {
    this.reconnectHandlers.push(handler);
  }

  async close(): Promise<void> {
    this.handlers.clear();
    this.bus.leave(this);
  }

  /** @internal */
  receive(envelope: BusEnvelope): void {
    if (envelope.from === this.serverId) return;
    for (const h of this.handlers.get(envelope.docId) ?? []) h(envelope);
  }

  /** @internal */
  reconnected(): void {
    for (const h of this.reconnectHandlers) h();
  }
}
