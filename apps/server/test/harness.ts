import type { AddressInfo } from 'node:net';
import { SyncClient, type SyncClientOptions } from '@collab/client';
import { RgaDoc } from '@collab/crdt';
import { randomId } from '@collab/protocol';
import { type App, createApp } from '../src/app';
import type { Config } from '../src/config';
import { MemoryPersistence } from '../src/persistence/memory';
import type { Persistence } from '../src/persistence/types';
import { LocalBus } from '../src/pubsub/local';
import type { PubSub } from '../src/pubsub/types';

export interface TestServer {
  app: App;
  url: string;
  wsUrl: string;
  serverId: string;
  pubsub: PubSub;
  stop(): Promise<void>;
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: '',
    redisUrl: '',
    corsOrigins: ['http://localhost:5173'],
    serverId: `test-${randomId(6)}`,
    compactAfterOps: 10_000,
    roomIdleMs: 60_000,
    antiEntropyMs: 60_000,
    ...overrides,
  };
}

export async function startServer(opts: {
  persistence: Persistence;
  pubsub: PubSub;
  config?: Partial<Config>;
}): Promise<TestServer> {
  const config = testConfig(opts.config);
  const app = createApp({ config, persistence: opts.persistence, pubsub: opts.pubsub });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address() as AddressInfo;
  return {
    app,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    serverId: config.serverId,
    pubsub: opts.pubsub,
    async stop() {
      await app.close();
      await opts.pubsub.close();
    },
  };
}

/** N server instances sharing one storage and one bus, like a load-balanced deployment. */
export async function startCluster(
  n: number,
  config: Partial<Config> = {},
  persistence: Persistence = new MemoryPersistence(),
) {
  const bus = new LocalBus();
  const servers: TestServer[] = [];
  const add = async () => {
    const serverId = `test-${servers.length}-${randomId(4)}`;
    const server = await startServer({
      persistence,
      pubsub: bus.connect(serverId),
      config: { ...config, serverId },
    });
    servers.push(server);
    return server;
  };
  for (let i = 0; i < n; i++) await add();
  return {
    bus,
    persistence,
    servers,
    add,
    async stop() {
      await Promise.all(servers.map((s) => s.stop()));
    },
  };
}

export async function createDoc(server: { url: string }): Promise<string> {
  const res = await fetch(`${server.url}/api/docs`, { method: 'POST' });
  if (res.status !== 201) throw new Error(`create failed: ${res.status}`);
  return ((await res.json()) as { id: string }).id;
}

/** A SyncClient plus a mirror string maintained only from the change events, like an editor. */
export class TestClient {
  readonly sync: SyncClient;
  mirror: string;

  constructor(wsUrl: string, docId: string, doc?: RgaDoc, opts: Partial<SyncClientOptions> = {}) {
    const replica = doc ?? new RgaDoc(randomId(8));
    this.mirror = replica.toString();
    this.sync = new SyncClient({
      url: wsUrl,
      docId,
      doc: replica,
      flushDelayMs: 5,
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      ...opts,
    });
    this.sync.on('remoteChanges', (changes) => {
      for (const c of changes)
        this.mirror = this.mirror.slice(0, c.from) + c.insert + this.mirror.slice(c.to);
    });
    this.sync.start();
  }

  get text(): string {
    return this.sync.doc.toString();
  }

  type(index: number, text: string): void {
    this.sync.pushLocalOps(this.sync.doc.insert(index, text));
    this.mirror = this.sync.doc.toString();
  }

  erase(index: number, length: number): void {
    this.sync.pushLocalOps(this.sync.doc.delete(index, length));
    this.mirror = this.sync.doc.toString();
  }

  online(): Promise<void> {
    return waitFor(() => this.sync.status === 'online', `client ${this.sync.doc.clientId} online`);
  }

  close(): void {
    this.sync.dispose();
  }
}

export async function waitFor(
  predicate: () => boolean,
  what = 'condition',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Wait until every client has the same text and nothing is pending. */
export async function converged(clients: TestClient[], timeoutMs = 5_000): Promise<string> {
  await waitFor(
    () =>
      clients.every(
        (c) =>
          c.sync.status === 'online' && c.sync.pendingCount === 0 && c.text === clients[0]!.text,
      ),
    'convergence',
    timeoutMs,
  ).catch((err: Error) => {
    const states = clients.map((c) => ({
      status: c.sync.status,
      pending: c.sync.pendingCount,
      text: c.text,
    }));
    throw new Error(`${err.message}: ${JSON.stringify(states)}`);
  });
  for (const c of clients) {
    if (c.mirror !== c.text) throw new Error(`editor mirror diverged: ${c.mirror} vs ${c.text}`);
  }
  return clients[0]!.text;
}
