import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RgaDoc, type Op } from '../src';
import { applyChanges, mulberry32, shuffle, syncAll, wire } from './helpers';

/**
 * Model-based convergence test.
 *
 * Several replicas edit concurrently. Between edits, random replicas send each other random
 * subsets of their ops: shuffled, sometimes duplicated, sometimes dropped (so dependencies
 * often arrive late). Invariants checked throughout:
 *  - a local edit behaves exactly like the same edit on a plain string (intention preservation);
 *  - the TextChanges a replica reports reproduce its document (what the editor binding relies on);
 * and at the end, after a full sync, every replica holds the same text, has no buffered ops, and
 * agrees with a fresh replica that receives the union of all ops in a random order.
 */

type Action =
  | { type: 'insert'; replica: number; at: number; text: string }
  | { type: 'delete'; replica: number; at: number; len: number }
  | { type: 'deliver'; from: number; to: number; seed: number; keep: number; dup: boolean };

const REPLICAS = 3;

/** Scale run counts for stress testing, e.g. FC_RUNS_MULTIPLIER=20 npm test. */
const MULTIPLIER = Number(process.env.FC_RUNS_MULTIPLIER ?? 1);
const runs = (n: number) => n * MULTIPLIER;
const timeout = 15_000 * MULTIPLIER;

const replicaArb = fc.integer({ min: 0, max: REPLICAS - 1 });
const fraction = fc.double({ min: 0, max: 1, noNaN: true });

/** Map a fraction in [0, 1] to an integer in [0, n). */
const pick = (frac: number, n: number) => Math.min(n - 1, Math.floor(frac * n));

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant('insert' as const),
      replica: replicaArb,
      at: fraction,
      text: fc.string({
        unit: fc.constantFrom('a', 'b', 'c', ' ', '\n', '😀'),
        minLength: 1,
        maxLength: 6,
      }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant('delete' as const),
      replica: replicaArb,
      at: fraction,
      len: fc.integer({ min: 1, max: 5 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant('deliver' as const),
      from: replicaArb,
      to: replicaArb,
      seed: fc.integer(),
      keep: fraction,
      dup: fc.boolean(),
    }),
  },
);

function run(actions: Action[], finalSeed: number) {
  const docs = Array.from({ length: REPLICAS }, (_, i) => new RgaDoc(`r${i}`));
  const mirrors = docs.map(() => '');
  const allOps: Op[] = [];

  for (const action of actions) {
    if (action.type === 'insert') {
      const doc = docs[action.replica]!;
      const at = pick(action.at, doc.length + 1);
      const before = doc.toString();
      allOps.push(...doc.insert(at, action.text));
      expect(doc.toString()).toBe(before.slice(0, at) + action.text + before.slice(at));
      mirrors[action.replica] = doc.toString();
    } else if (action.type === 'delete') {
      const doc = docs[action.replica]!;
      if (doc.length === 0) continue;
      const at = pick(action.at, doc.length);
      const len = Math.min(action.len, doc.length - at);
      const before = doc.toString();
      allOps.push(...doc.delete(at, len));
      expect(doc.toString()).toBe(before.slice(0, at) + before.slice(at + len));
      mirrors[action.replica] = doc.toString();
    } else {
      if (action.from === action.to) continue;
      const rand = mulberry32(action.seed);
      // Send everything the sender has, regardless of what the receiver has: exercises dedupe.
      let ops = docs[action.from]!.opsSince({}).filter(() => rand() < action.keep);
      if (action.dup) ops = ops.concat(ops.filter(() => rand() < 0.5));
      ops = shuffle(ops, rand);
      const to = action.to;
      mirrors[to] = applyChanges(mirrors[to]!, docs[to]!.apply(wire(ops)));
      expect(mirrors[to]).toBe(docs[to]!.toString());
    }
  }

  // Full sync, still tracking mirrors.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < REPLICAS; i++) {
      for (let j = 0; j < REPLICAS; j++) {
        if (i === j) continue;
        const ops = docs[i]!.opsSince(docs[j]!.stateVector());
        mirrors[j] = applyChanges(mirrors[j]!, docs[j]!.apply(wire(ops)));
      }
    }
  }

  const expected = docs[0]!.toString();
  for (let i = 0; i < REPLICAS; i++) {
    expect(docs[i]!.toString()).toBe(expected);
    expect(mirrors[i]).toBe(expected);
    expect(docs[i]!.pendingCount).toBe(0);
    expect(docs[i]!.stateVector()).toEqual(docs[0]!.stateVector());
  }

  // A fresh replica receiving every op ever made, one at a time in a random order.
  const fresh = new RgaDoc('fresh');
  for (const op of shuffle(allOps, mulberry32(finalSeed))) fresh.apply([op]);
  expect(fresh.toString()).toBe(expected);
  expect(fresh.pendingCount).toBe(0);

  // Snapshots preserve everything.
  const restored = RgaDoc.fromJSON(JSON.parse(JSON.stringify(docs[1]!.toJSON())), 'restored');
  expect(restored.toString()).toBe(expected);
  expect(restored.opsSince()).toEqual(docs[1]!.opsSince());
}

describe('RGA convergence (property-based)', () => {
  it(
    'all replicas converge under arbitrary delivery order, loss and duplication',
    () => {
      fc.assert(
        fc.property(fc.array(actionArb, { maxLength: 60 }), fc.integer(), (actions, seed) => {
          run(actions, seed);
        }),
        { numRuns: runs(400) },
      );
    },
    timeout,
  );

  it(
    'converges for long editing sessions',
    () => {
      fc.assert(
        fc.property(
          fc.array(actionArb, { minLength: 150, maxLength: 300 }),
          fc.integer(),
          (a, s) => {
            run(a, s);
          },
        ),
        { numRuns: runs(40) },
      );
    },
    timeout,
  );

  it(
    'opsSince(sv) after a partial sync is always enough to catch up',
    () => {
      fc.assert(
        fc.property(fc.array(actionArb, { maxLength: 40 }), (actions) => {
          const docs = Array.from({ length: REPLICAS }, (_, i) => new RgaDoc(`r${i}`));
          for (const action of actions) {
            if (action.type === 'insert') {
              const d = docs[action.replica]!;
              d.insert(pick(action.at, d.length + 1), action.text);
            } else if (action.type === 'deliver' && action.from !== action.to) {
              const from = docs[action.from]!;
              const to = docs[action.to]!;
              to.apply(from.opsSince(to.stateVector()));
              expect(to.pendingCount).toBe(0);
            }
          }
          syncAll(docs);
          const text = docs[0]!.toString();
          for (const d of docs) expect(d.toString()).toBe(text);
        }),
        { numRuns: runs(300) },
      );
    },
    timeout,
  );
});
