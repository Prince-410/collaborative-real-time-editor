import type { ClientId, Op } from '@collab/crdt';
import type { AwarenessState } from '@collab/protocol';

/** Messages exchanged between server instances about one document. */
export type BusMessage =
  | { kind: 'ops'; ops: Op[] }
  | { kind: 'awareness'; clientId: ClientId; state: AwarenessState | null };

export interface BusEnvelope {
  /** Sending server, so instances can ignore their own messages. */
  from: string;
  docId: string;
  message: BusMessage;
}

export type BusHandler = (envelope: BusEnvelope) => void;

/**
 * Fan-out between server instances. Delivery is best effort (at most once), like Redis pub/sub:
 * correctness never depends on it, because Postgres is the source of truth and rooms periodically
 * re-read it (anti-entropy).
 */
export interface PubSub {
  /**
   * Receive messages for a document from other servers. Returns a function that removes exactly
   * this subscription (a room being evicted must not remove its successor's handler).
   */
  subscribe(docId: string, handler: BusHandler): Promise<() => Promise<void>>;
  publish(docId: string, message: BusMessage): Promise<void>;
  /** Called after the bus reconnects, when messages may have been lost. */
  onReconnect(handler: () => void): void;
  close(): Promise<void>;
}
