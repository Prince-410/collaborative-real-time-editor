import { type Server, createServer } from 'node:http';
import { MAX_MESSAGE_BYTES } from '@collab/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Config } from './config';
import { CloseCode, handleConnection } from './connection';
import { createHttpHandler, isAllowedOrigin } from './http';
import { log } from './log';
import type { Persistence } from './persistence/types';
import type { PubSub } from './pubsub/types';
import { RoomManager } from './roomManager';

export interface AppDeps {
  config: Config;
  persistence: Persistence;
  pubsub: PubSub;
}

export interface App {
  server: Server;
  manager: RoomManager;
  /** Stop accepting connections, flush and compact all rooms. Does not close storage or bus. */
  close(): Promise<void>;
}

const HEARTBEAT_MS = 30_000;

export function createApp({ config, persistence, pubsub }: AppDeps): App {
  const manager = new RoomManager({ config, persistence, pubsub });
  const server = createServer(createHttpHandler({ config, persistence, manager }));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    // Browsers attach Origin to WebSocket handshakes but CORS does not apply to them, so check it
    // here to stop other sites from opening sockets with a visitor's browser.
    if (pathname !== '/ws' || !isAllowedOrigin(req.headers.origin, config.corsOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  // Detect dead peers (e.g. a laptop lid closed) that never send a TCP FIN.
  const alive = new WeakMap<WebSocket, boolean>();
  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    handleConnection(ws, manager);
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.get(ws)) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    server,
    manager,
    async close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.close(CloseCode.GoingAway, 'server shutting down');
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await manager.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      log.info('app closed', { serverId: config.serverId });
    },
  };
}
