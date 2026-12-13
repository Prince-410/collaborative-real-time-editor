/** Identifier of one replica (one browser tab session, or a server-side tool). */
export type ClientId = string;

/**
 * Globally unique id of an operation. `seq` is contiguous per client (1, 2, 3, ...), which lets a
 * replica summarise everything it has seen as a state vector.
 */
export interface OpId {
  client: ClientId;
  seq: number;
}

/** For every client: the highest contiguous `seq` this replica has integrated. */
export type StateVector = Record<ClientId, number>;

export function idKey(id: OpId): string {
  return `${id.seq}@${id.client}`;
}

export function sameId(a: OpId | null, b: OpId | null): boolean {
  if (a === null || b === null) return a === b;
  return a.seq === b.seq && a.client === b.client;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Total order on (lamport, client). Lamport timestamps respect causality, and the client id breaks
 * ties between concurrent operations deterministically on every replica.
 */
export function compareTimestamps(
  aLamport: number,
  aClient: ClientId,
  bLamport: number,
  bClient: ClientId,
): number {
  return aLamport - bLamport || compareStrings(aClient, bClient);
}

/** True if `sv` has already integrated the op `id`. */
export function svCovers(sv: StateVector, id: OpId): boolean {
  return id.seq <= (sv[id.client] ?? 0);
}

/** Pointwise maximum of two state vectors. */
export function mergeStateVectors(a: StateVector, b: StateVector): StateVector {
  const out: StateVector = { ...a };
  for (const [client, seq] of Object.entries(b)) {
    if (seq > (out[client] ?? 0)) out[client] = seq;
  }
  return out;
}
