import {
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
  parseClientMessage,
} from '@collab/protocol';
import WebSocket from 'ws';
import { log } from './log';
import type { Peer, Room } from './room';
import type { RoomManager } from './roomManager';

/** Token bucket: allows bursts (a big paste is split into several frames) but caps the rate. */
class TokenBucket {
  private tokens: number;
  private last = Date.now();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {
    this.tokens = capacity;
  }

  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((now - this.last) / 1000) * this.refillPerSecond,
    );
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Close codes in the 4000-4999 range are application specific. */
export const CloseCode = {
  NotFound: 4404,
  RateLimited: 4429,
  BadRequest: 4400,
  Internal: 1011,
  GoingAway: 1001,
} as const;

/**
 * Drives one client connection: `hello` joins a room, after which `ops` and `awareness` flow.
 * Messages are handled strictly in order, one at a time.
 */
export function handleConnection(ws: WebSocket, manager: RoomManager): void {
  let room: Room | null = null;
  let peer: Peer | null = null;
  let queue: Promise<void> = Promise.resolve();
  const bucket = new TokenBucket(400, 200);

  const send = (message: ServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const fail = (code: ErrorCode, message: string, closeCode?: number) => {
    send({ t: 'error', code, message });
    if (closeCode !== undefined) ws.close(closeCode, message.slice(0, 100));
  };

  const handle = async (msg: ClientMessage): Promise<void> => {
    if (msg.t === 'hello') {
      if (room) return fail('bad_request', 'already joined a document');
      if (!(await manager.documentExists(msg.docId))) {
        return fail('not_found', 'document not found', CloseCode.NotFound);
      }
      peer = { clientId: msg.clientId, send };
      room = await manager.join(msg.docId, peer, msg.sv);
      log.debug('client joined', { docId: msg.docId, clientId: msg.clientId });
      return;
    }
    if (!room || !peer) return fail('bad_request', 'send hello first', CloseCode.BadRequest);
    if (msg.t === 'ops') await room.receiveOps(peer, msg.ops);
    else room.updatePresence(peer, msg.state);
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary)
      return fail('bad_request', 'binary frames are not supported', CloseCode.BadRequest);
    if (!bucket.take()) return fail('rate_limited', 'too many messages', CloseCode.RateLimited);
    const parsed = parseClientMessage(rawToString(data));
    if (!parsed.ok) return fail('bad_request', parsed.error);
    queue = queue
      .then(() => handle(parsed.message))
      .catch((err: unknown) => {
        // Typically storage being unavailable. Nothing was applied, so the client will resend
        // the same ops after it reconnects.
        log.error('error handling message', { err, docId: room?.docId });
        fail('internal', 'internal error', CloseCode.Internal);
      });
  });

  ws.on('close', () => {
    void queue.then(() => {
      if (room && peer) room.leave(peer);
    });
  });

  ws.on('error', (err) => log.warn('websocket error', { err: err.message }));
}

function rawToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
