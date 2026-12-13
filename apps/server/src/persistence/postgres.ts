import type { Op, RgaSnapshot, StateVector } from '@collab/crdt';
import type { Pool, PoolClient } from 'pg';
import {
  type CompactionResult,
  type Persistence,
  type StoredState,
  foldIntoSnapshot,
  svHasMore,
} from './types';

/** Selects log ops that a state vector (passed as jsonb) does not cover. */
const OPS_NOT_COVERED = `
  SELECT o.op FROM doc_ops o
  LEFT JOIN jsonb_each_text($2::jsonb) AS known(client_id, seq) ON known.client_id = o.client_id
  WHERE o.doc_id = $1 AND o.seq > COALESCE(known.seq::int, 0)
  ORDER BY o.lamport, o.client_id, o.seq`;

export class PostgresPersistence implements Persistence {
  constructor(private readonly pool: Pool) {}

  async createDocument(id: string): Promise<void> {
    await this.pool.query('INSERT INTO documents (id) VALUES ($1)', [id]);
  }

  async documentExists(id: string): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM documents WHERE id = $1', [id]);
    return res.rowCount === 1;
  }

  async loadSince(docId: string, sv: StateVector): Promise<StoredState> {
    // REPEATABLE READ gives both queries the same view, so a compaction committing in between
    // cannot make us read the old snapshot *and* miss the ops it just folded away.
    return this.transaction('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async (client) => {
      const snap = await client.query<{ sv: StateVector }>(
        'SELECT sv FROM doc_snapshots WHERE doc_id = $1',
        [docId],
      );
      let snapshot: RgaSnapshot | null = null;
      if (snap.rows[0] && svHasMore(snap.rows[0].sv, sv)) {
        const full = await client.query<{ state: RgaSnapshot }>(
          'SELECT state FROM doc_snapshots WHERE doc_id = $1',
          [docId],
        );
        snapshot = full.rows[0]?.state ?? null;
      }
      const ops = await client.query<{ op: Op }>(OPS_NOT_COVERED, [docId, JSON.stringify(sv)]);
      return { snapshot, ops: ops.rows.map((r) => r.op) };
    });
  }

  async appendOps(docId: string, ops: readonly Op[]): Promise<number> {
    if (ops.length === 0) return 0;
    const res = await this.pool.query(
      `INSERT INTO doc_ops (doc_id, client_id, seq, lamport, op)
       SELECT $1, o->'id'->>'client', (o->'id'->>'seq')::int, (o->>'lamport')::int, o
       FROM jsonb_array_elements($2::jsonb) AS o
       -- skip ops that were already folded into the snapshot (re-sent after compaction)
       WHERE NOT EXISTS (
         SELECT 1 FROM doc_snapshots s
         WHERE s.doc_id = $1
           AND COALESCE((s.sv->>(o->'id'->>'client'))::int, 0) >= (o->'id'->>'seq')::int)
       ON CONFLICT DO NOTHING`,
      [docId, JSON.stringify(ops)],
    );
    return res.rowCount ?? 0;
  }

  async compact(docId: string): Promise<CompactionResult | null> {
    return this.transaction('BEGIN', async (client) => {
      // One compactor per document across all servers; others skip rather than wait.
      const lock = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('compact:' || $1)) AS locked`,
        [docId],
      );
      if (!lock.rows[0]?.locked) return null;

      const snap = await client.query<{ state: RgaSnapshot; op_count: number }>(
        'SELECT state, op_count FROM doc_snapshots WHERE doc_id = $1',
        [docId],
      );
      const ops = await client.query<{ op: Op }>(OPS_NOT_COVERED, [docId, '{}']);
      if (ops.rows.length === 0) return { foldedOps: 0, totalOps: snap.rows[0]?.op_count ?? 0 };

      // The new snapshot is built from storage, never from a server's memory, so it is always a
      // superset of the previous snapshot no matter which server writes it.
      const doc = foldIntoSnapshot({
        snapshot: snap.rows[0]?.state ?? null,
        ops: ops.rows.map((r) => r.op),
      });
      const sv = doc.stateVector();
      const totalOps = Object.values(sv).reduce((a, b) => a + b, 0);
      await client.query(
        `INSERT INTO doc_snapshots (doc_id, state, sv, op_count, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (doc_id) DO UPDATE
           SET state = EXCLUDED.state, sv = EXCLUDED.sv,
               op_count = EXCLUDED.op_count, updated_at = now()`,
        [docId, JSON.stringify(doc.toJSON()), JSON.stringify(sv), totalOps],
      );
      // Only ops covered by the snapshot's state vector are deleted. An op committed by another
      // server after our SELECT either has a seq beyond `sv` (kept) or is a duplicate of a row we
      // already folded (its INSERT was a no-op), so nothing unfolded is ever lost.
      const del = await client.query(
        `DELETE FROM doc_ops o USING jsonb_each_text($2::jsonb) AS s(client_id, seq)
         WHERE o.doc_id = $1 AND o.client_id = s.client_id AND o.seq <= s.seq::int`,
        [docId, JSON.stringify(sv)],
      );
      return { foldedOps: del.rowCount ?? 0, totalOps };
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async transaction<T>(begin: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(begin);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
