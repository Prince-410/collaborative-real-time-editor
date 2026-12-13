# Design notes

This document explains how the editor keeps many replicas of a document consistent: the CRDT,
the sync protocol, how the server scales out, and the failure cases each piece is designed for.

- [Architecture](#architecture)
- [The CRDT](#the-crdt-rga)
- [Sync protocol](#sync-protocol)
- [Server](#server)
- [Client](#client)
- [Testing strategy](#testing-strategy)
- [Limitations and next steps](#limitations-and-next-steps)

## Architecture

```mermaid
flowchart LR
  subgraph Browser A
    EA[CodeMirror] <--> RA[RGA replica] <--> SA[SyncClient]
    RA <--> IA[(IndexedDB)]
  end
  subgraph Browser B
    EB[CodeMirror] <--> RB[RGA replica] <--> SB[SyncClient]
    RB <--> IB[(IndexedDB)]
  end
  SA <-- WebSocket --> S1[Server 1<br/>room replica]
  SB <-- WebSocket --> S2[Server 2<br/>room replica]
  S1 <-- pub/sub --> R[(Redis)]
  S2 <-- pub/sub --> R
  S1 --> P[(Postgres<br/>op log + snapshots)]
  S2 --> P
```

| Package             | Role                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------- |
| `packages/crdt`     | The RGA sequence CRDT. No dependencies, no I/O.                                         |
| `packages/protocol` | Wire messages, zod validation, shared limits.                                           |
| `packages/client`   | `SyncClient`: handshake, outbox, reconnection, presence. Works in browsers and in Node. |
| `apps/server`       | WebSocket and HTTP server, rooms, Postgres persistence, Redis fan-out.                  |
| `apps/web`          | React UI, CodeMirror binding, remote cursors, IndexedDB persistence.                    |

Every participant (each browser tab and each server room) holds a full replica of the document.
Replicas exchange **operations**, and the CRDT guarantees that replicas which have seen the same
set of operations hold the same text, whatever order the operations arrived in.

## The CRDT (RGA)

### Data model

The document is a sequence of _items_, one per UTF-16 code unit. Using code units makes offsets
match CodeMirror's offsets exactly. Each item has:

| Field                | Meaning                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id = {client, seq}` | Globally unique. `seq` counts 1, 2, 3, ... per client, so a replica's knowledge fits in a **state vector** `{client: maxSeq}`. |
| `lamport`            | Lamport timestamp: greater than every timestamp the author had seen when it typed the character.                               |
| `origin`             | The id of the character immediately to its left when it was typed (or `null` for the start).                                   |
| `ch`, `deleted`      | The character, and a tombstone flag.                                                                                           |

There are two operations: `ins {id, lamport, origin, ch}` and `del {id, lamport, target}`.
Deletion only sets the tombstone flag. The item stays in the sequence so that concurrent
operations referring to it still resolve.

### Integration rule

To integrate an insert, start right after its `origin` and **skip every item with a larger
`(lamport, client)`**. Insert at the first item with a smaller timestamp, or at the end.

This yields the same order on every replica. View the items as a tree in which each item is a
child of its origin. The sequence is a depth-first traversal of that tree, with siblings ordered
by descending timestamp. Two facts make the linear scan correct:

1. Every descendant of an item X has a larger Lamport timestamp than X, because it was typed after
   X existed. So when the scan meets a sibling with a larger timestamp, it also skips that
   sibling's whole subtree.
2. The first item after the origin's subtree is a later sibling of the origin or of one of its
   ancestors. Its timestamp is smaller than the origin's, so the scan always stops inside the
   origin's subtree.

The position therefore depends only on the tree, and the tree depends only on the set of
operations, not on their arrival order. Deletes commute with everything: a tombstone is a flag,
and setting it twice is the same as setting it once. Hence **convergence**.

Two useful consequences:

- **Text typed forward never interleaves.** Each character's origin is the previous character of
  the same run, so two people typing at the same spot get `helloworld` or `worldhello`, never
  `hweolrllod` (tested).
- **A local edit lands exactly where the user typed it.** A new local op has the largest
  timestamp the replica has seen, so it goes directly after its origin (also tested, against a
  plain-string model).

### Causal delivery

An op is integrated only when it is _causally ready_:

- it is the next `seq` from its client, which keeps state vectors exact, and
- its `origin` or `target` is already present.

Ops that arrive early wait in a buffer indexed by the op they are blocked on. When that op
integrates, only its waiters are re-checked, so out-of-order delivery costs O(1) per op instead
of a rescan. Duplicates are recognised from the state vector and ignored, so `apply` is
idempotent.

`opsSince(sv)` returns the ops a peer lacks, sorted by `(lamport, client)`. Because Lamport order
extends causal order, the receiver can integrate that list in one pass.

### Editor integration

`apply` returns `TextChange`s in visible-character offsets. Changes are sequential, and adjacent
ones are merged (a typing run becomes one insert, a backspace run one delete). The binding
dispatches them to CodeMirror as `sequential` transaction specs.

Cursors use **relative positions**: the id of the character to the left of the cursor. A remote
cursor therefore stays attached to "after the word _fox_" even while other text moves around it,
and still resolves after that character is deleted, because the tombstone remains.

### Performance

Lookups by visible index are O(n) in the document length. A cached hint for the most recently
inserted item makes the common case O(1): typing, and replaying typed text during sync, both
insert each character after the previous one. Without the hint, replaying 20,000 ops took about
1 s; with it, about 15 ms. Results from `npm run bench` on a laptop:

| Benchmark                                                                 | Mean  |
| ------------------------------------------------------------------------- | ----- |
| Type 5,000 characters sequentially                                        | 24 ms |
| 5,000 inserts at random positions                                         | 17 ms |
| Paste 100,000 characters                                                  | 50 ms |
| Apply 20,000 remote ops (causal order)                                    | 15 ms |
| Apply 20,000 remote ops one at a time, reverse order (all buffered first) | 30 ms |
| Load a 20,000-character snapshot                                          | 10 ms |
| Merge two replicas with 2,000 concurrent edits each                       | 56 ms |

## Sync protocol

JSON over WebSocket. The server validates every client message with zod.

```mermaid
sequenceDiagram
  participant C as Client (replica, sv_c)
  participant S as Server room (replica, sv_s)
  C->>S: hello {docId, clientId, sv_c}
  S->>C: sync {ops the client lacks (or a snapshot), sv_s}
  Note over C: integrate; outbox = doc.opsSince(sv_s)
  C->>S: ops {what the server lacks, e.g. offline edits}
  S->>S: persist, then apply
  S-->>C: ack {sv}
  loop while online
    C->>S: ops (local edits, batched every 30 ms)
    S-->>Others: ops (local peers + Redis)
    S->>C: ack {sv}
    C->>S: awareness {name, color, anchor, head}
  end
```

**The outbox is derived, not stored.** The client keeps the last state vector the server
acknowledged (`ackedSv`). Anything the server lacks is `doc.opsSince(ackedSv)`. This one
mechanism covers several failure cases:

- edits made offline,
- frames lost when a socket died mid-flight,
- a server that crashed before it persisted,
- edits from a previous session restored from IndexedDB, which are uploaded under their original
  client ids.

A client with an empty state vector receives a compact snapshot (a client-id table plus
array-encoded items) instead of the full op history.

**Durability invariant.** On the server, everything in a room's in-memory replica is already in
Postgres. Client ops are persisted _before_ they are applied. Ops arriving over Redis or read from
Postgres were persisted by whoever wrote them. So a state vector in `sync` or `ack` never claims
more than storage holds. If the write fails, the server applies nothing, closes the socket, and
the client's reconnect handshake resends the same ops (tested with a failing store).

## Server

### Rooms

Each server instance holds one **room** per open document: a replica, the local sockets, and
presence entries. Writes to a room go through a serial queue:

1. Persist with `INSERT ... ON CONFLICT DO NOTHING`. Ids are primary keys, so retries are harmless.
2. Apply to the replica.
3. Broadcast to local peers and publish to Redis.
4. Send `ack` to the sender.

### Scaling out with Redis, and why Redis may lose messages

Instances share Postgres and a Redis pub/sub channel per document (`doc:<id>`). Redis pub/sub is
at-most-once, so correctness never depends on it:

- **Subscribe before load.** A room subscribes to its channel first, buffers messages, _then_
  reads Postgres, then applies the buffer. Reading first would lose any op persisted and published
  between the read and the subscribe.
- **Resync on reconnect.** When the Redis subscriber reconnects, every room re-reads what it is
  missing from Postgres. The query joins the op log against the room's state vector
  (`jsonb_each_text`), so only missing ops are transferred.
- **Anti-entropy.** Every room with clients also re-reads Postgres periodically (30 s by default).
  This covers the case where _another_ instance's publish failed. Tests drop every bus message and
  check that clients still converge.
- **Scoped unsubscribe.** `subscribe` returns a handle that removes only that subscription. A room
  being evicted cannot remove the handler of a new room for the same document that is already
  loading.

### Snapshots and compaction

The op log is folded into a per-document snapshot after 500 new ops, and when a room is unloaded.
Compaction is safe under concurrency:

- `pg_try_advisory_xact_lock(hashtext('compact:' || doc_id))` lets one compactor run at a time
  across all instances. Others skip instead of waiting.
- The new snapshot is built **from storage** (previous snapshot plus every logged op), never from
  a server's memory. It is therefore always a superset of the previous snapshot, whichever server
  writes it.
- Only ops covered by the new snapshot's state vector are deleted. Suppose another server commits
  an op after the compactor read the log. Either that op's `seq` is beyond the state vector (kept),
  or it duplicates a row already folded, in which case its insert was a no-op.
- Readers load snapshot and log in one `REPEATABLE READ` transaction. A compaction committing
  between the two queries cannot cause them to read the old snapshot and also miss the ops it
  just deleted.
- `appendOps` skips ops the snapshot already covers, so a client resending old ops after
  compaction does not regrow the log.

### Presence

Presence (name, colour, selection as relative positions) is ephemeral. It is relayed through rooms
and Redis and never stored. Clients re-announce every 15 s, and every room expires entries not
refreshed within 35 s. If an instance crashes, other instances drop its users' cursors without
being told. A reconnecting client may briefly have two sockets. Each presence entry records the
socket that owns it, so the old socket closing late does not erase the new one.

### Hardening

- zod validation of every frame, with a 2 MB frame limit and at most 4,000 ops per message
  (clients split large pastes).
- A per-connection token bucket.
- An `Origin` allow-list on WebSocket upgrades. CORS does not protect WebSockets, so without this
  any site could open sockets from a visitor's browser.
- Ping/pong heartbeats to reap dead TCP connections.
- Graceful shutdown that flushes and compacts every room.
- Advisory-locked migrations, so several instances can start at once.

## Client

- **`SyncClient`** (`packages/client`) is framework-agnostic. It drives the handshake, batches
  keystrokes (30 ms), tracks `ackedSv` and the pending count, relays presence, and reconnects with
  **exponential backoff with full jitter** (0.5 s up to 10 s). Jitter stops every client from
  reconnecting in the same instant after a server restart. The browser's `online` and visibility
  events trigger an immediate reconnect.
- **Editor binding.** Local CodeMirror transactions are replayed onto the CRDT synchronously, so
  editor text and CRDT text are always identical between events. Remote changes are dispatched
  with `addToHistory: false`. **Undo therefore reverts only your own edits**, with CodeMirror
  mapping its history through other people's changes (tested end to end). As a safety net, the
  editor resets itself if it ever differs from the CRDT.
- **Offline storage.** Each document's replica and `ackedSv` are saved to IndexedDB (debounced,
  and on `pagehide`). Every tab session gets a fresh client id, so two tabs never reuse a sequence
  number, and restored ops keep their original ids. When a save finds a record written by another
  tab, it **merges the two replicas** in the same transaction instead of overwriting. Closing
  either tab never loses the other's unsynced edits.

## Testing strategy

| Layer          | What is tested                                                                                                                                                                                            | How                                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| CRDT           | Convergence under arbitrary reordering, loss and duplication. Intent preservation against a string model. Reported `TextChange`s reproduce the text. Snapshot round-trips.                                | fast-check model-based tests (about 740 cases per run; `FC_RUNS_MULTIPLIER=20` for nightly-style stress) plus targeted unit tests |
| Protocol       | Accepts real CRDT ops, rejects malformed or oversized messages                                                                                                                                            | vitest                                                                                                                            |
| Server         | Multi-instance convergence, offline merge, late joiners, presence, lossy bus with anti-entropy, bus reconnect, server crash and client migration, restart durability, failed writes not acked, compaction | in-process clusters driving the real `SyncClient` over real WebSockets                                                            |
| Infrastructure | Postgres idempotency, compaction racing concurrent writes, Redis fan-out, a killed Redis subscriber                                                                                                       | the same harness against docker compose services (skipped when unavailable)                                                       |
| End to end     | Two people typing at once, live cursors, offline merge, edits surviving a closed tab, two server instances, undo scope                                                                                    | Playwright with separate browser contexts. Each assertion also checks that the editor text equals the CRDT text.                  |

## Limitations and next steps

- **Tombstones are never collected.** Safe collection needs causal stability (every replica that
  might still refer to an item has seen its deletion), which is hard with offline clients. A
  practical middle ground is to collect tombstones older than the longest offline period you
  support.
- **O(n) index lookups.** The hint covers typing, but random-access edits in very large documents
  would benefit from a balanced tree or skip list of runs with visible-length counts, as in Yjs or
  diamond-types.
- **One item per character.** Storing runs of consecutive characters would cut memory and snapshot
  size substantially.
- **Backward typing can interleave.** This is an RGA property. YATA (Yjs) or Fugue avoid it by also
  recording a right origin.
- **No authentication.** Anyone with a document link can edit. The next steps would be accounts,
  per-document roles checked on `hello`, and rate-limited document creation.
- **JSON wire format.** A binary encoding with varints and run-length client ids would make sync
  messages several times smaller.
