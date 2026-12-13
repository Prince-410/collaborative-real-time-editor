import { RgaDoc } from '@collab/crdt';
import type { ServerMessage } from '@collab/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryPersistence } from '../src/persistence/memory';
import type { Persistence } from '../src/persistence/types';
import { TestClient, converged, createDoc, startCluster, waitFor } from './harness';

type Cluster = Awaited<ReturnType<typeof startCluster>>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function cluster(n: number, config = {}, persistence?: Persistence): Promise<Cluster> {
  const c = await startCluster(n, config, persistence);
  cleanups.push(() => c.stop());
  return c;
}

function client(wsUrl: string, docId: string, doc?: RgaDoc): TestClient {
  const c = new TestClient(wsUrl, docId, doc);
  cleanups.push(() => c.close());
  return c;
}

describe('sync through one server', () => {
  it('two clients typing concurrently converge', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    const b = client(servers[0]!.wsUrl, docId);
    await Promise.all([a.online(), b.online()]);

    a.type(0, 'Hello');
    b.type(0, 'World');
    a.type(a.text.length, '!');
    b.type(0, '> ');
    const text = await converged([a, b]);
    expect(text).toHaveLength('Hello'.length + 'World'.length + 3);
    expect(text).toContain('Hello');
    expect(text).toContain('World');
  });

  it('a late joiner receives the document as a snapshot', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    await a.online();
    a.type(0, 'existing content');
    a.erase(0, 9);
    await converged([a]);

    const late = client(servers[0]!.wsUrl, docId);
    await converged([a, late]);
    expect(late.text).toBe('content');
  });

  it('merges edits made while offline', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    const b = client(servers[0]!.wsUrl, docId);
    await Promise.all([a.online(), b.online()]);
    a.type(0, 'base');
    await converged([a, b]);

    a.sync.setSimulatedOffline(true);
    a.type(4, ' from A');
    a.erase(0, 1);
    b.type(0, 'B says: ');
    await waitFor(() => b.sync.pendingCount === 0, 'b acked');
    expect(a.sync.pendingCount).toBe(8);
    expect(a.text).toBe('ase from A');

    a.sync.setSimulatedOffline(false);
    expect(await converged([a, b])).toBe('B says: ase from A');
  });

  it('restores offline edits from a previous session (persisted replica)', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    await a.online();
    a.type(0, 'saved');
    await converged([a]);

    // Session 1 goes offline, edits, and "closes the tab", keeping only the serialised replica.
    a.sync.setSimulatedOffline(true);
    a.type(5, ' offline');
    const stored = JSON.parse(JSON.stringify(a.sync.doc.toJSON()));
    const ackedSv = a.sync.ackedStateVector;
    a.close();

    // Session 2: a new tab restores the replica with a fresh client id.
    const restored = RgaDoc.fromJSON(stored, 'tab2');
    const a2 = client(servers[0]!.wsUrl, docId, restored);
    expect(a2.sync.pendingCount).toBeGreaterThan(0); // before connecting, assumes nothing acked
    const observer = client(servers[0]!.wsUrl, docId);
    expect(await converged([a2, observer])).toBe('saved offline');
    expect(ackedSv).not.toEqual(a2.sync.ackedStateVector);
  });

  it('reports not_found for an unknown document', async () => {
    const { servers } = await cluster(1);
    const c = client(servers[0]!.wsUrl, 'does-not-exist');
    await waitFor(() => c.sync.status === 'not_found', 'not_found');
  });

  it('ignores duplicate ops and rejects malformed messages', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const doc = new RgaDoc('raw');
    const ops = doc.insert(0, 'abc');

    const ws = new WebSocket(servers[0]!.wsUrl);
    const received: ServerMessage[] = [];
    ws.onmessage = (e) => received.push(JSON.parse(String(e.data)) as ServerMessage);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ t: 'hello', docId, clientId: 'raw', sv: {} }));
    ws.send(JSON.stringify({ t: 'ops', ops }));
    ws.send(JSON.stringify({ t: 'ops', ops }));
    ws.send(JSON.stringify({ t: 'ops', ops: [{ kind: 'ins', bogus: true }] }));
    await waitFor(() => received.filter((m) => m.t === 'ack').length === 2, 'two acks');
    await waitFor(() => received.some((m) => m.t === 'error'), 'error');
    ws.close();

    const observer = client(servers[0]!.wsUrl, docId);
    await converged([observer]);
    expect(observer.text).toBe('abc');
    const acks = received.filter((m): m is Extract<ServerMessage, { t: 'ack' }> => m.t === 'ack');
    expect(acks.map((a) => a.sv)).toEqual([{ raw: 3 }, { raw: 3 }]);
    const errors = received.filter((m) => m.t === 'error');
    expect(errors).toEqual([expect.objectContaining({ code: 'bad_request' })]);
  });

  it('relays presence and clears it when a client leaves', async () => {
    const { servers } = await cluster(1);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    const b = client(servers[0]!.wsUrl, docId);
    await Promise.all([a.online(), b.online()]);
    a.type(0, 'hello');
    await converged([a, b]);

    const anchor = a.sync.doc.relPos(2);
    a.sync.setPresence({ name: 'Ada', color: '#ff0080', anchor, head: anchor });
    await waitFor(() => b.sync.presentPeers.size === 1, 'b sees a');
    const seen = [...b.sync.presentPeers.values()][0]!;
    expect(seen.name).toBe('Ada');
    expect(b.sync.doc.absPos(seen.head)).toBe(2);

    // A late joiner gets current presence on join.
    const c = client(servers[0]!.wsUrl, docId);
    await waitFor(() => c.sync.presentPeers.size === 1, 'c sees a');

    a.close();
    await waitFor(() => b.sync.presentPeers.size === 0, 'b sees a leave');
  });
});

describe('sync across server instances', () => {
  it('clients on different servers converge through the bus', async () => {
    const { servers } = await cluster(3);
    const docId = await createDoc(servers[0]!);
    const clients = servers.map((s) => client(s.wsUrl, docId));
    await Promise.all(clients.map((c) => c.online()));

    clients.forEach((c, i) => c.type(0, `client${i} `));
    await converged(clients);
    clients[1]!.erase(0, 3);
    clients[2]!.type(clients[2]!.text.length, 'end');
    const text = await converged(clients);
    expect(text.endsWith('end')).toBe(true);
  });

  it('recovers from a lossy bus via anti-entropy', async () => {
    const { servers, bus } = await cluster(2, { antiEntropyMs: 100 });
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    const b = client(servers[1]!.wsUrl, docId);
    await Promise.all([a.online(), b.online()]);

    bus.dropMessages = true; // every cross-server message is lost
    a.type(0, 'lost on the bus');
    b.type(0, 'also lost ');
    await waitFor(() => a.sync.pendingCount === 0 && b.sync.pendingCount === 0, 'acked');
    bus.dropMessages = false;
    // Neither server forwarded anything, but both re-read storage periodically.
    expect(await converged([a, b])).toHaveLength('lost on the bus'.length + 'also lost '.length);
  });

  it('catches up after a bus reconnect', async () => {
    const { servers, bus } = await cluster(2);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    const b = client(servers[1]!.wsUrl, docId);
    await Promise.all([a.online(), b.online()]);
    bus.dropMessages = true;
    a.type(0, 'during outage');
    await waitFor(() => a.sync.pendingCount === 0, 'acked');
    bus.dropMessages = false;
    bus.simulateReconnect();
    expect(await converged([a, b])).toBe('during outage');
  });

  it('a client reconnecting to a different server loses nothing', async () => {
    const c = await cluster(2);
    const docId = await createDoc(c.servers[0]!);
    const a = client(c.servers[0]!.wsUrl, docId);
    const observer = client(c.servers[1]!.wsUrl, docId);
    await Promise.all([a.online(), observer.online()]);
    a.type(0, 'before crash');
    await converged([a, observer]);

    // Server 0 goes away; the client's replica moves to server 1 (as a load balancer would do).
    a.sync.setSimulatedOffline(true);
    a.type(0, '[offline] ');
    await c.servers[0]!.stop();
    c.servers.splice(0, 1);
    const moved = client(c.servers[0]!.wsUrl, docId, RgaDoc.fromJSON(a.sync.doc.toJSON(), 'moved'));
    expect(await converged([moved, observer])).toBe('[offline] before crash');
  });
});

describe('durability', () => {
  it('a document survives a full restart of all servers', async () => {
    const persistence = new MemoryPersistence();
    const first = await startCluster(1, {}, persistence);
    const docId = await createDoc(first.servers[0]!);
    const a = new TestClient(first.servers[0]!.wsUrl, docId);
    await a.online();
    a.type(0, 'durable text');
    await converged([a]);
    a.close();
    await first.stop();

    const second = await cluster(1, {}, persistence);
    const b = client(second.servers[0]!.wsUrl, docId);
    expect(await converged([b])).toBe('durable text');
  });

  it('does not acknowledge ops it failed to store, and stores them on retry', async () => {
    const persistence = new MemoryPersistence();
    let failures = 1;
    const flaky: Persistence = Object.assign(Object.create(persistence) as Persistence, {
      appendOps: async (...args: Parameters<Persistence['appendOps']>) => {
        if (failures-- > 0) throw new Error('database unavailable');
        return persistence.appendOps(...args);
      },
    });
    const { servers } = await cluster(1, {}, flaky);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    await a.online();
    a.type(0, 'retry me');
    // The first write fails: the server closes the socket without acking; the client reconnects
    // and the handshake re-sends the unacknowledged ops.
    await converged([a]);
    const observer = client(servers[0]!.wsUrl, docId);
    expect(await converged([a, observer])).toBe('retry me');
  });

  it('compacts the op log into a snapshot without changing the document', async () => {
    const persistence = new MemoryPersistence();
    const { servers } = await cluster(1, { compactAfterOps: 50 }, persistence);
    const docId = await createDoc(servers[0]!);
    const a = client(servers[0]!.wsUrl, docId);
    await a.online();
    for (let i = 0; i < 12; i++) {
      a.type(a.text.length, `line ${i}\n`);
      if (i % 3 === 0) a.erase(0, 2);
      await new Promise((r) => setTimeout(r, 5));
    }
    const text = await converged([a]);
    await waitFor(() => persistence.logSize(docId) < 50, 'compaction');

    const stored = await persistence.loadSince(docId, {});
    expect(stored.snapshot).not.toBeNull();
    const rebuilt = RgaDoc.fromJSON(stored.snapshot!, 'check');
    rebuilt.apply(stored.ops);
    expect(rebuilt.toString()).toBe(text);
  });
});
