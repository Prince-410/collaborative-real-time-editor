import { z } from 'zod';
import type { ClientId, Op, RelPos, RgaSnapshot, StateVector } from '@collab/crdt';

// -------------------------------------------------------------------------------------------------
// Limits and timing shared by both sides
// -------------------------------------------------------------------------------------------------

/** Clients split larger op batches (e.g. a big paste) into several messages. */
export const MAX_OPS_PER_MESSAGE = 4_000;
/** WebSocket frame limit enforced by the server. */
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
/** Clients re-announce their presence this often... */
export const AWARENESS_HEARTBEAT_MS = 15_000;
/** ...and peers forget a client that has been silent for this long. */
export const AWARENESS_TIMEOUT_MS = 35_000;

// -------------------------------------------------------------------------------------------------
// Schemas (the server validates everything it receives from clients)
// -------------------------------------------------------------------------------------------------

const idString = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'must be URL-safe');

export const opIdSchema = z.object({
  client: idString,
  seq: z.number().int().positive(),
});

const lamport = z.number().int().positive();

export const insertOpSchema = z.object({
  kind: z.literal('ins'),
  id: opIdSchema,
  lamport,
  origin: opIdSchema.nullable(),
  ch: z.string().length(1),
});

export const deleteOpSchema = z.object({
  kind: z.literal('del'),
  id: opIdSchema,
  lamport,
  target: opIdSchema,
});

export const opSchema = z.discriminatedUnion('kind', [insertOpSchema, deleteOpSchema]);

export const stateVectorSchema = z.record(idString, z.number().int().nonnegative());

export const awarenessStateSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  anchor: opIdSchema.nullable(),
  head: opIdSchema.nullable(),
});

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), docId: idString, clientId: idString, sv: stateVectorSchema }),
  z.object({ t: z.literal('ops'), ops: z.array(opSchema).min(1).max(MAX_OPS_PER_MESSAGE) }),
  z.object({ t: z.literal('awareness'), state: awarenessStateSchema.nullable() }),
]);

// -------------------------------------------------------------------------------------------------
// Types
// -------------------------------------------------------------------------------------------------

export interface AwarenessState {
  name: string;
  color: string;
  anchor: RelPos;
  head: RelPos;
}

export type ClientMessage =
  /** First message on every connection. `sv` is what the client already has. */
  | { t: 'hello'; docId: string; clientId: ClientId; sv: StateVector }
  | { t: 'ops'; ops: Op[] }
  /** Cursor/selection and identity; null when the user leaves. */
  | { t: 'awareness'; state: AwarenessState | null };

export type ServerMessage =
  /**
   * Reply to `hello`: everything the client is missing, either as ops or (for a client that has
   * nothing yet) as a compact snapshot, plus the server's state vector so the client can send
   * back whatever the server is missing.
   */
  | { t: 'sync'; ops: Op[]; snapshot: RgaSnapshot | null; sv: StateVector }
  /** Ops from other clients. */
  | { t: 'ops'; ops: Op[] }
  /** The server has durably stored everything covered by `sv`. */
  | { t: 'ack'; sv: StateVector }
  /** Presence of other clients. `state: null` means the client left. */
  | { t: 'awareness'; peers: { clientId: ClientId; state: AwarenessState | null }[] }
  | { t: 'error'; code: ErrorCode; message: string };

export type ErrorCode = 'bad_request' | 'not_found' | 'rate_limited' | 'internal';

// Compile-time check that the zod schemas stay in sync with the hand-written types.
type Assert<T extends true> = T;
type Equivalent<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type _checks = [
  Assert<Equivalent<z.infer<typeof opSchema>, Op>>,
  Assert<Equivalent<z.infer<typeof awarenessStateSchema>, AwarenessState>>,
  Assert<Equivalent<z.infer<typeof clientMessageSchema>, ClientMessage>>,
];

export type ParseResult = { ok: true; message: ClientMessage } | { ok: false; error: string };

/** Parse and validate a raw client frame. Never throws. */
export function parseClientMessage(raw: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  const result = clientMessageSchema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    return { ok: false, error: `${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}` };
  }
  return { ok: true, message: result.data };
}

/** Split ops into wire-sized batches. */
export function chunkOps(ops: readonly Op[], size = MAX_OPS_PER_MESSAGE): Op[][] {
  const out: Op[][] = [];
  for (let i = 0; i < ops.length; i += size) out.push(ops.slice(i, i + size));
  return out;
}
