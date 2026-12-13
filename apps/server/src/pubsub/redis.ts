import { Redis } from 'ioredis';
import { log } from '../log';
import type { BusEnvelope, BusHandler, BusMessage, PubSub } from './types';

const channel = (docId: string) => `doc:${docId}`;

export class RedisPubSub implements PubSub {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, Set<BusHandler>>();
  private readonly reconnectHandlers: (() => void)[] = [];
  private everReady = false;

  constructor(
    url: string,
    private readonly serverId: string,
  ) {
    this.pub = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
    this.sub = new Redis(url, { lazyConnect: true });

    this.sub.on('message', (ch: string, raw: string) => {
      const docId = ch.slice('doc:'.length);
      const handlers = this.handlers.get(docId);
      if (!handlers) return;
      let envelope: BusEnvelope;
      try {
        envelope = JSON.parse(raw) as BusEnvelope;
      } catch {
        log.warn('dropping malformed bus message', { channel: ch });
        return;
      }
      if (envelope.from === this.serverId) return;
      for (const h of handlers) h(envelope);
    });

    // ioredis re-subscribes automatically after a reconnect, but anything published while we
    // were disconnected is gone. Tell rooms so they can catch up from Postgres.
    this.sub.on('ready', () => {
      if (this.everReady) {
        log.warn('redis subscriber reconnected; triggering resync');
        for (const h of this.reconnectHandlers) h();
      }
      this.everReady = true;
    });
    for (const conn of [this.pub, this.sub]) {
      conn.on('error', (err: Error) => log.warn('redis error', { err: err.message }));
    }
  }

  async connect(): Promise<void> {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
  }

  async subscribe(docId: string, handler: BusHandler): Promise<() => Promise<void>> {
    let set = this.handlers.get(docId);
    if (!set) {
      set = new Set();
      this.handlers.set(docId, set);
    }
    set.add(handler);
    await this.sub.subscribe(channel(docId));
    return async () => {
      const current = this.handlers.get(docId);
      if (!current?.delete(handler) || current.size > 0) return;
      this.handlers.delete(docId);
      await this.sub.unsubscribe(channel(docId));
    };
  }

  async publish(docId: string, message: BusMessage): Promise<void> {
    const envelope: BusEnvelope = { from: this.serverId, docId, message };
    await this.pub.publish(channel(docId), JSON.stringify(envelope));
  }

  onReconnect(handler: () => void): void {
    this.reconnectHandlers.push(handler);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
