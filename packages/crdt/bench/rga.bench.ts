/**
 * Rough performance envelope for the RGA. Run with `npm run bench`.
 * Index lookups are O(n) in document length (see docs/design.md); these numbers make that visible.
 */
import { Bench } from 'tinybench';
import { RgaDoc } from '../src';

function typedDoc(chars: number, clientId = 'a'): RgaDoc {
  const doc = new RgaDoc(clientId);
  for (let i = 0; i < chars; i++) doc.insert(i, 'x');
  return doc;
}

const source = typedDoc(20_000);
const ops = source.opsSince({});
const reversed = [...ops].reverse();
const snapshot = JSON.stringify(source.toJSON());

const bench = new Bench({ time: 1_000, iterations: 5 });

bench
  .add('type 5,000 chars sequentially', () => {
    typedDoc(5_000);
  })
  .add('5,000 inserts at random positions', () => {
    const doc = new RgaDoc('a');
    for (let i = 0; i < 5_000; i++) doc.insert(Math.floor(Math.random() * (doc.length + 1)), 'x');
  })
  .add('paste 100,000 chars at once', () => {
    new RgaDoc('a').insert(0, 'x'.repeat(100_000));
  })
  .add('apply 20,000 remote ops (causal order)', () => {
    new RgaDoc('b').apply(ops);
  })
  .add('apply 20,000 remote ops one by one, reversed', () => {
    const doc = new RgaDoc('b');
    for (const op of reversed) doc.apply([op]);
  })
  .add('load a 20,000 char snapshot', () => {
    RgaDoc.fromJSON(JSON.parse(snapshot), 'b');
  })
  .add('merge 2 replicas x 2,000 concurrent edits', () => {
    const a = typedDoc(2_000, 'a');
    const b = new RgaDoc('b');
    b.apply(a.opsSince({}));
    for (let i = 0; i < 2_000; i++) {
      a.insert(Math.floor(Math.random() * (a.length + 1)), 'a');
      b.insert(Math.floor(Math.random() * (b.length + 1)), 'b');
    }
    a.apply(b.opsSince(a.stateVector()));
    b.apply(a.opsSince(b.stateVector()));
  });

await bench.run();
console.table(
  bench.tasks.map((t) => {
    const r = t.result as { latency?: { mean?: number } } | undefined;
    const mean = r?.latency?.mean;
    return { task: t.name, 'mean (ms)': mean === undefined ? 'n/a' : mean.toFixed(2) };
  }),
);
