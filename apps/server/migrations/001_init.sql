-- Documents are identified by a random URL-safe id; anyone with the id can edit.
CREATE TABLE documents (
  id          text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Append-only CRDT op log. (doc_id, client_id, seq) is the op's identity, so re-delivered ops are
-- ignored with ON CONFLICT DO NOTHING (idempotent writes).
CREATE TABLE doc_ops (
  doc_id     text    NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  client_id  text    NOT NULL,
  seq        integer NOT NULL,
  lamport    integer NOT NULL,
  op         jsonb   NOT NULL,
  PRIMARY KEY (doc_id, client_id, seq)
);

-- One compacted snapshot per document: the RGA state (including tombstones) and the state vector
-- it covers. Ops covered by `sv` are deleted from doc_ops when the snapshot is written.
CREATE TABLE doc_snapshots (
  doc_id      text PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  state       jsonb       NOT NULL,
  sv          jsonb       NOT NULL,
  op_count    integer     NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
