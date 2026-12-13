/**
 * Integration tests against real Postgres and Redis (docker compose up -d).
 * Skipped automatically when they are not reachable, so `npm test` works without Docker.
 */
import { RgaDoc } from '@collab/crdt';
import { randomId } from '@collab/protocol';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { migrate } from '../src/migrate';
import { PostgresPersistence } from '../src/persistence/postgres';
import { RedisPubSub } from '../src/pubsub/redis';
import { TestClient, type TestServer, converged, createDoc, startServer, waitFor } from './harness';

const { databaseUrl, redisUrl } = loadConfig();

async function reachable(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1_500 });
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 1_500,
    maxRetriesPerRequest: 0,
  });
  try {
    await pool.query('SELECT 1');
    await redis.connect();
    await redis.ping();
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => {});
    redis.disconnect();
  }
}

const available = await reachable();
if (!available)
  console.warn('Postgres/Redis not reachable: skipping infra tests (docker compose up -d)');

describe.skipIf(!available)('Postgres persistence', () => {
  let pool: pg.Pool;
  let store: PostgresPersistence;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await migrate(pool);
    await migrate(pool); // idempotent
    store = new PostgresPersistence(pool);
  });
  afterAll(() => store.close());

  async function newDoc(): Promise<string> {
    const id = `test-${randomId(10)}`;
    await store.createDocument(id);
    return id;
  }

  it('appends ops idempotently and loads what a state vector lacks', async () => {
    const docId = await newDoc();
    const a = new RgaDoc('a');
    const ops = a.insert(0, 'hello');
    expect(await store.appendOps(docId, ops)).toBe(5);
    expect(await store.appendOps(docId, ops)).toBe(0);

    const all = await store.loadSince(docId, {});
    expect(all.snapshot).toBeNull();
    expect(all.ops).toEqual(ops);
    const tail = await store.loadSince(docId, { a: 3 });
    expect(tail.ops.map((o) => o.id.seq)).toEqual([4, 5]);
    expect(await store.documentExists(docId)).toBe(true);
    expect(await store.documentExists('nope-' + randomId())).toBe(false);
  });

  it('compacts into a snapshot that is equivalent to the log', async () => {
    const docId = await newDoc();
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    await store.appendOps(docId, a.insert(0, 'abcdef'));
    b.apply(a.opsSince());
    await store.appendOps(docId, [...a.delete(0, 2), ...b.insert(6, 'XYZ')]);
    a.apply(b.opsSince(a.stateVector()));

    const result = await store.compact(docId);
    expect(result).toEqual({ foldedOps: 11, totalOps: 11 });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM doc_ops WHERE doc_id = $1', [
      docId,
    ]);
    expect(rows[0].n).toBe(0);

    const loaded = await store.loadSince(docId, {});
    expect(RgaDoc.fromJSON(loaded.snapshot!, 'x').toString()).toBe(a.toString());
    // A replica that already has everything gets nothing back, not even the snapshot.
    expect(await store.loadSince(docId, a.stateVector())).toEqual({ snapshot: null, ops: [] });
    // Ops re-sent after compaction (e.g. by a client that never saw the ack) are not re-added.
    expect(await store.appendOps(docId, a.opsSince())).toBe(0);
  });

  it('keeps every op when compactions and writes race', async () => {
    const docId = await newDoc();
    const writer = new RgaDoc('w');
    const writes: Promise<number>[] = [];
    const compactions: Promise<unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      writes.push(store.appendOps(docId, writer.insert(writer.length, `${i % 10}`)));
      if (i % 5 === 0) compactions.push(store.compact(docId), store.compact(docId));
    }
    await Promise.all([...writes, ...compactions]);
    await store.compact(docId);

    const loaded = await store.loadSince(docId, {});
    const doc = loaded.snapshot ? RgaDoc.fromJSON(loaded.snapshot, 'x') : new RgaDoc('x');
    doc.apply(loaded.ops);
    expect(doc.toString()).toBe(writer.toString());
  });
});

describe.skipIf(!available)('cluster on Postgres + Redis', () => {
  const servers: TestServer[] = [];
  const clients: TestClient[] = [];
  const pools: pg.Pool[] = [];

  async function server(): Promise<TestServer> {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    pools.push(pool);
    await migrate(pool);
    const serverId = `infra-${randomId(5)}`;
    const pubsub = new RedisPubSub(redisUrl, serverId);
    await pubsub.connect();
    const s = await startServer({
      persistence: new PostgresPersistence(pool),
      pubsub,
      config: { serverId, antiEntropyMs: 500 },
    });
    servers.push(s);
    return s;
  }

  function client(s: TestServer, docId: string, doc?: RgaDoc): TestClient {
    const c = new TestClient(s.wsUrl, docId, doc);
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await Promise.all(servers.splice(0).map((s) => s.stop()));
    await Promise.all(pools.splice(0).map((p) => p.end()));
  });

  it('clients on two servers converge via Redis, and the document survives restarts', async () => {
    const [s1, s2] = [await server(), await server()];
    const docId = await createDoc(s1);
    const a = client(s1, docId);
    const b = client(s2, docId);
    await Promise.all([a.online(), b.online()]);
    a.type(0, 'via redis');
    b.type(0, '>> ');
    const text = await converged([a, b]);
    expect(text).toContain('via redis');

    // Restart everything; the document comes back from Postgres.
    for (const c of clients.splice(0)) c.close();
    await Promise.all(servers.splice(0).map((s) => s.stop()));
    const s3 = await server();
    const c = client(s3, docId);
    expect(await converged([c])).toBe(text);
  });

  it('survives the Redis subscriber connection being killed', async () => {
    const [s1, s2] = [await server(), await server()];
    const docId = await createDoc(s1);
    const a = client(s1, docId);
    const b = client(s2, docId);
    await Promise.all([a.online(), b.online()]);

    const admin = new Redis(redisUrl);
    await admin.call('CLIENT', 'KILL', 'TYPE', 'pubsub');
    admin.disconnect();
    a.type(0, 'typed while the bus was down');
    await waitFor(() => a.sync.pendingCount === 0, 'acked');
    expect(await converged([a, b], 10_000)).toBe('typed while the bus was down');
  });
});
