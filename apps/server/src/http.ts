import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomId } from '@collab/protocol';
import type { Config } from './config';
import { log } from './log';
import type { Persistence } from './persistence/types';
import type { RoomManager } from './roomManager';

export interface HttpDeps {
  config: Pick<Config, 'corsOrigins' | 'serverId'>;
  persistence: Persistence;
  manager: RoomManager;
}

export function isAllowedOrigin(origin: string | undefined, allowed: string[]): boolean {
  if (origin === undefined) return true; // non-browser clients (tests, curl)
  return allowed.includes('*') || allowed.includes(origin);
}

/** A deliberately tiny REST API: create a document, check one exists, health. */
export function createHttpHandler(deps: HttpDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin, deps.config.corsOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const docMatch = /^\/api\/docs\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        });
        res.end();
      } else if (req.method === 'POST' && url.pathname === '/api/docs') {
        const id = randomId(10);
        await deps.persistence.createDocument(id);
        log.info('document created', { docId: id });
        json(201, { id });
      } else if (req.method === 'GET' && docMatch) {
        const id = docMatch[1]!;
        if (await deps.manager.documentExists(id)) json(200, { id });
        else json(404, { error: 'document not found' });
      } else if (req.method === 'GET' && url.pathname === '/healthz') {
        json(200, { ok: true, serverId: deps.config.serverId, rooms: deps.manager.size });
      } else {
        json(404, { error: 'not found' });
      }
    } catch (err) {
      log.error('http error', { err, url: req.url });
      if (!res.headersSent) json(500, { error: 'internal error' });
      else res.end();
    }
  };
}
