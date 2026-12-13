import type { StateVector } from '@collab/crdt';
import type { Config } from './config';
import { log } from './log';
import type { Persistence } from './persistence/types';
import type { PubSub } from './pubsub/types';
import { type Peer, Room, RoomClosedError } from './room';

export interface RoomManagerDeps {
  config: Pick<Config, 'compactAfterOps' | 'roomIdleMs' | 'antiEntropyMs'>;
  persistence: Persistence;
  pubsub: PubSub;
}

/** Loads documents into rooms on demand and unloads them when idle. */
export class RoomManager {
  private readonly rooms = new Map<string, Promise<Room>>();
  /** Rooms being closed; a new load waits for the final compaction to finish. */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(private readonly deps: RoomManagerDeps) {
    // After a bus outage, every open room may have missed messages.
    deps.pubsub.onReconnect(() => {
      for (const p of this.rooms.values()) {
        p.then((room) => room.resync()).catch((err: unknown) => log.warn('resync failed', { err }));
      }
    });
  }

  get size(): number {
    return this.rooms.size;
  }

  async documentExists(docId: string): Promise<boolean> {
    return this.rooms.has(docId) || (await this.deps.persistence.documentExists(docId));
  }

  /** Join a peer to a document's room, loading the room if needed. */
  async join(docId: string, peer: Peer, sv: StateVector): Promise<Room> {
    for (let attempt = 0; ; attempt++) {
      const room = await this.get(docId);
      try {
        room.join(peer, sv);
        return room;
      } catch (err) {
        // Lost a race with eviction; the next get() loads a fresh room.
        if (!(err instanceof RoomClosedError) || attempt >= 3) throw err;
      }
    }
  }

  /** The room for a document if it is loaded on this server (for tests and health checks). */
  async peek(docId: string): Promise<Room | undefined> {
    return this.rooms.get(docId);
  }

  async closeAll(): Promise<void> {
    const rooms = await Promise.allSettled(this.rooms.values());
    this.rooms.clear();
    await Promise.allSettled(
      rooms.map((r) => (r.status === 'fulfilled' ? r.value.close() : Promise.resolve())),
    );
  }

  private async get(docId: string): Promise<Room> {
    let room = this.rooms.get(docId);
    if (!room) {
      room = (async () => {
        await this.closing.get(docId);
        return Room.load(docId, { ...this.deps, onIdle: (r) => this.evict(r) });
      })();
      this.rooms.set(docId, room);
      room.catch(() => this.rooms.delete(docId));
    }
    return room;
  }

  private evict(room: Room): void {
    const current = this.rooms.get(room.docId);
    if (!current) return;
    void current.then((r) => {
      if (r !== room || room.peerCount > 0) return;
      this.rooms.delete(room.docId);
      const closing = room.close().finally(() => {
        if (this.closing.get(room.docId) === closing) this.closing.delete(room.docId);
      });
      this.closing.set(room.docId, closing);
    });
  }
}
