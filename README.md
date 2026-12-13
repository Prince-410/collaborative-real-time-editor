# Collab: a real-time collaborative editor on a hand-written CRDT

A Google Docs-style Markdown editor. Several people edit the same document at once, see each
other's cursors live, keep working offline, and have their edits merge automatically when they
reconnect. The merge logic is a **sequence CRDT (RGA) written from scratch**; no Yjs or Automerge.

![Two people editing: remote selection and cursor, Markdown preview](docs/images/editor.png)

## Highlights

- **Own CRDT.** A Replicated Growable Array with Lamport timestamps, causal delivery and
  tombstones. Property-based tests check that replicas converge under arbitrary reordering,
  duplication and message loss.
- **Offline-first.** Each tab keeps its replica in IndexedDB. On reconnect, a state-vector
  handshake works out exactly which edits each side is missing. The outbox is _derived_
  (`ops the server hasn't acknowledged`) rather than stored, so lost frames, crashes and offline
  sessions all go through the same recovery path.
- **Live presence.** Remote cursors and selections are anchored to CRDT ids, so they stay attached
  to the right text while it moves.
- **Horizontally scalable.** Any number of WebSocket servers fan out through Redis pub/sub and
  persist to Postgres. The design never relies on Redis delivering a message: there is
  subscribe-before-load, resync after a reconnect, and periodic anti-entropy.
- **Durable and compact.** An append-only op log (idempotent writes) is folded into snapshots by an
  advisory-locked compaction that is safe to run concurrently from any server.
- **Undo is per user.** Ctrl+Z reverts your own edits and never someone else's.

![Offline: edits queue up locally](docs/images/offline.png)

## Quick start

Requirements: Node 22+ (developed on Node 24) and Docker.

```bash
npm install
npm run infra:up      # Postgres 17 + Redis 7 via docker compose
npm run dev           # server on :4000, web app on http://localhost:5173
```

Open http://localhost:5173, create a document, and open the link in a second window (or a private
window, to get a separate identity). Try **Go offline** in one window, edit both, then go back
online.

**Two server instances:**

```bash
npm run dev:cluster   # servers on :4001 and :4002, web app proxied to :4001
```

Open the same document once with `?server=localhost:4001` and once with `?server=localhost:4002`
appended. The two tabs talk to different servers and stay in sync through Redis.

**Without Docker:** `STORAGE=memory npm run dev` uses in-memory storage and a single instance.
Nothing survives a restart.

## How it works

```
 Browser tab                                   Server instances (stateless, N of them)
┌───────────────────────────────┐   WebSocket  ┌──────────────────────────┐
│ CodeMirror ⇄ RGA replica       │ ───────────▶ │ room: RGA replica         │──┐  Redis pub/sub
│              ⇅                 │ ◀─────────── │ persist → apply → fan out │◀─┘  (doc:<id>)
│          SyncClient            │  hello/sync  └────────────┬─────────────┘
│              ⇅                 │  ops/ack                  │
│         IndexedDB              │  awareness          Postgres: op log + snapshots
└───────────────────────────────┘
```

1. Every keystroke becomes CRDT ops on the local replica (applied instantly), batched to the server
   every 30 ms.
2. The server **persists, then applies**, then fans out to local clients and to other instances
   over Redis, then acknowledges. A state vector it hands out never claims more than Postgres
   holds.
3. On every (re)connect the client sends its state vector. The server returns what the client
   lacks plus its own state vector, and the client sends back what the server lacks.

The algorithm, the convergence argument, the protocol, and the race conditions handled
(subscribe-before-load, compaction during writes, presence after an instance crash, and others)
are described in **[docs/design.md](docs/design.md)**.

## Project layout

```
packages/crdt       RGA sequence CRDT: no dependencies, property-tested, benchmarked
packages/protocol   wire messages + zod validation shared by client and server
packages/client     SyncClient: handshake, outbox, backoff, presence (browser + Node)
apps/server         Node WebSocket/HTTP server: rooms, Postgres, Redis, compaction
apps/web            React + CodeMirror 6 app: binding, remote cursors, IndexedDB
e2e                 Playwright tests (multi-user, offline, multi-server)
docs/design.md      design notes
```

## Testing

```bash
npm test              # unit, property-based and server integration tests
npm run e2e           # Playwright: real browsers against two server instances
npm run typecheck
npm run bench         # CRDT micro-benchmarks
FC_RUNS_MULTIPLIER=20 npm test -w @collab/crdt   # 20x more randomized convergence runs
```

- **CRDT:** fast-check model-based tests. Three replicas make random edits and exchange random
  subsets of ops (shuffled, duplicated, dropped). Checked: identical text after a full sync, local
  edits matching a plain-string model, and editor change events reproducing the text.
- **Server:** in-process clusters (1 to 3 instances) driven by the real `SyncClient` over real
  WebSockets. Covered: offline merge, a lossy bus with anti-entropy, a server crash with the client
  moving to another instance, failed writes not being acknowledged, and compaction. The same
  harness runs against real Postgres and Redis when they are available, including racing
  compactions and a killed Redis connection.
- **End to end:** Playwright with separate browser profiles. Covered: concurrent typing, cursors,
  offline merge, edits surviving a closed tab, two server instances, and undo scope.

## Configuration

| Variable            | Default                                          |                                                        |
| ------------------- | ------------------------------------------------ | ------------------------------------------------------ |
| `PORT`              | `4000`                                           | server port                                            |
| `DATABASE_URL`      | `postgres://collab:collab@localhost:5432/collab` |                                                        |
| `REDIS_URL`         | `redis://localhost:6379`                         |                                                        |
| `CORS_ORIGINS`      | `http://localhost:5173,...`                      | allowed browser origins (`*` for any)                  |
| `COMPACT_AFTER_OPS` | `500`                                            | fold the op log into a snapshot after this many writes |
| `ANTI_ENTROPY_MS`   | `30000`                                          | how often open rooms re-check Postgres                 |
| `STORAGE`           | (unset)                                          | `memory` to run without Postgres/Redis                 |
| `VITE_SERVER_PORT`  | `4000`                                           | which server the Vite dev proxy targets                |

## Limitations

Tombstones are never garbage-collected, index lookups are O(n), and there is no authentication
(anyone with the link can edit). See [design notes](docs/design.md#limitations-and-next-steps) for
these and what would come next.
