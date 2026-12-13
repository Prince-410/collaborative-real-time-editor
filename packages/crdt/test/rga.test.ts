import { describe, expect, it } from 'vitest';
import { RgaDoc, type Op } from '../src';
import { applyChanges, syncAll, syncOneWay, wire } from './helpers';

describe('RgaDoc local editing', () => {
  it('inserts and deletes like a string', () => {
    const doc = new RgaDoc('a');
    doc.insert(0, 'hello world');
    doc.delete(5, 6);
    doc.insert(5, ', there');
    doc.insert(0, '>> ');
    expect(doc.toString()).toBe('>> hello, there');
    expect(doc.length).toBe(15);
  });

  it('assigns contiguous sequence numbers and increasing lamport clocks', () => {
    const doc = new RgaDoc('a');
    const ops = [...doc.insert(0, 'abc'), ...doc.delete(1, 1)];
    expect(ops.map((o) => o.id.seq)).toEqual([1, 2, 3, 4]);
    expect(ops.map((o) => o.lamport)).toEqual([1, 2, 3, 4]);
    expect(doc.stateVector()).toEqual({ a: 4 });
  });

  it('rejects out-of-range edits', () => {
    const doc = new RgaDoc('a');
    doc.insert(0, 'abc');
    expect(() => doc.insert(4, 'x')).toThrow(RangeError);
    expect(() => doc.delete(2, 2)).toThrow(RangeError);
    expect(() => doc.insert(-1, 'x')).toThrow(RangeError);
  });

  it('handles surrogate pairs as two code units, matching editor offsets', () => {
    const doc = new RgaDoc('a');
    doc.insert(0, 'a😀b');
    expect(doc.length).toBe(4);
    expect(doc.toString()).toBe('a😀b');
  });
});

describe('RgaDoc concurrent editing', () => {
  it('orders concurrent inserts at the same position identically on both replicas', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, 'ac'));
    const opsA = a.insert(1, 'X');
    const opsB = b.insert(1, 'Y');
    a.apply(opsB);
    b.apply(opsA);
    expect(a.toString()).toBe(b.toString());
    expect(['aXYc', 'aYXc']).toContain(a.toString());
  });

  it('never interleaves two runs typed forward at the same position', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, '[]'));
    const opsA: Op[] = [];
    const opsB: Op[] = [];
    'hello'.split('').forEach((ch, i) => opsA.push(...a.insert(1 + i, ch)));
    'world'.split('').forEach((ch, i) => opsB.push(...b.insert(1 + i, ch)));
    a.apply(opsB);
    b.apply(opsA);
    expect(a.toString()).toBe(b.toString());
    expect(['[helloworld]', '[worldhello]']).toContain(a.toString());
  });

  it('keeps an insert whose origin was concurrently deleted', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, 'abc'));
    const del = a.delete(1, 1); // a deletes 'b'
    const ins = b.insert(2, 'X'); // b types after 'b'
    a.apply(ins);
    b.apply(del);
    expect(a.toString()).toBe('aXc');
    expect(b.toString()).toBe('aXc');
  });

  it('treats concurrent deletes of the same character as one deletion', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, 'abc'));
    const da = a.delete(1, 1);
    const db = b.delete(1, 1);
    const changesA = a.apply(db);
    b.apply(da);
    expect(changesA).toEqual([]);
    expect(a.toString()).toBe('ac');
    expect(b.toString()).toBe('ac');
    expect(a.stateVector()).toEqual(b.stateVector());
  });

  it('is idempotent: re-applying ops changes nothing', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    const ops = a.insert(0, 'abc');
    b.apply(ops);
    expect(b.apply(wire(ops))).toEqual([]);
    expect(b.toString()).toBe('abc');
  });

  it('buffers ops whose dependencies have not arrived yet', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    const ops = a.insert(0, 'abc');
    expect(b.apply([ops[2]!, ops[1]!])).toEqual([]);
    expect(b.pendingCount).toBe(2);
    expect(
      b
        .pendingOps()
        .map((o) => o.id.seq)
        .sort(),
    ).toEqual([2, 3]);
    expect(b.toString()).toBe('');
    const changes = b.apply([ops[0]!]);
    expect(b.toString()).toBe('abc');
    expect(b.pendingCount).toBe(0);
    expect(changes).toEqual([{ from: 0, to: 0, insert: 'abc' }]);
  });

  it('buffers a delete that arrives before the character it deletes', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    const c = new RgaDoc('c');
    const ins = a.insert(0, 'x');
    b.apply(ins);
    const del = b.delete(0, 1);
    c.apply(del);
    expect(c.pendingCount).toBe(1);
    c.apply(ins);
    expect(c.toString()).toBe('');
    expect(c.pendingCount).toBe(0);
  });
});

describe('RgaDoc text changes', () => {
  it('reports remote changes that reproduce the document when applied to the old text', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    let mirror = '';
    a.insert(0, 'The quick fox');
    mirror = applyChanges(mirror, syncOneWay(a, b));
    a.insert(10, 'brown ');
    a.delete(0, 4);
    a.insert(a.length, ' jumps');
    mirror = applyChanges(mirror, syncOneWay(a, b));
    expect(mirror).toBe(b.toString());
    expect(b.toString()).toBe('quick brown fox jumps');
  });

  it('coalesces typing and delete runs into single changes', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    expect(b.apply(a.insert(0, 'abcdef'))).toEqual([{ from: 0, to: 0, insert: 'abcdef' }]);
    expect(b.apply(a.delete(1, 3))).toEqual([{ from: 1, to: 4, insert: '' }]);
    // Backspacing produces deletes from right to left.
    const back = [...a.delete(2, 1), ...a.delete(1, 1)];
    expect(b.apply(back)).toEqual([{ from: 1, to: 3, insert: '' }]);
    expect(b.toString()).toBe('a');
  });
});

describe('RgaDoc state vectors and sync', () => {
  it('opsSince returns exactly the missing ops, in a causally applicable order', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, 'abc'));
    a.insert(3, 'def');
    a.delete(0, 1);
    const missing = a.opsSince(b.stateVector());
    expect(missing).toHaveLength(4);
    expect(a.countOpsSince(b.stateVector())).toBe(4);
    b.apply(missing);
    expect(b.pendingCount).toBe(0);
    expect(b.toString()).toBe('bcdef');
  });

  it('merges offline edits from three replicas', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => new RgaDoc(id)) as [RgaDoc, RgaDoc, RgaDoc];
    a.insert(0, 'shared base text');
    syncAll([a, b, c]);
    a.insert(0, 'A:');
    b.delete(7, 5);
    c.insert(c.length, ' (c)');
    syncAll([a, b, c]);
    expect(a.toString()).toBe('A:shared text (c)');
    expect(b.toString()).toBe(a.toString());
    expect(c.toString()).toBe(a.toString());
  });
});

describe('RgaDoc relative positions', () => {
  it('keeps a cursor attached to its character across remote edits', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    b.apply(a.insert(0, 'hello world'));
    const cursor = b.relPos(6); // before "world"
    b.apply(a.insert(0, '>>> '));
    expect(b.absPos(cursor)).toBe(10);
    b.apply(a.delete(4, 3)); // delete "hel"
    expect(b.absPos(cursor)).toBe(7);
  });

  it('resolves a position whose character was deleted to where the character used to be', () => {
    const a = new RgaDoc('a');
    a.insert(0, 'abcdef');
    const pos = a.relPos(3); // after "c"
    a.delete(1, 3); // delete "bcd"
    expect(a.toString()).toBe('aef');
    expect(a.absPos(pos)).toBe(1);
  });

  it('handles the document start and unknown characters', () => {
    const a = new RgaDoc('a');
    a.insert(0, 'abc');
    expect(a.relPos(0)).toBeNull();
    expect(a.absPos(null)).toBe(0);
    expect(a.absPos({ client: 'zzz', seq: 1 })).toBeNull();
    expect(a.relPos(99)).toEqual({ client: 'a', seq: 3 });
  });
});

describe('RgaDoc serialisation', () => {
  it('round-trips through JSON, including tombstones and pending ops', () => {
    const a = new RgaDoc('a');
    const b = new RgaDoc('b');
    a.insert(0, 'hello world');
    a.delete(0, 6);
    b.apply(a.opsSince());
    const later = a.insert(5, '!');
    const evenLater = a.insert(6, '?');
    b.apply(evenLater); // buffered: depends on `later`

    const restored = RgaDoc.fromJSON(JSON.parse(JSON.stringify(b.toJSON())), 'b2');
    expect(restored.toString()).toBe(b.toString());
    expect(restored.stateVector()).toEqual(b.stateVector());
    expect(restored.pendingCount).toBe(1);
    expect(restored.opsSince()).toEqual(b.opsSince());

    restored.apply(later);
    expect(restored.toString()).toBe('world!?');

    // The restored replica continues with its own id and a lamport clock past everything seen.
    const [op] = restored.insert(0, 'x');
    expect(op!.id).toEqual({ client: 'b2', seq: 1 });
    expect(op!.lamport).toBeGreaterThan(Math.max(...a.opsSince().map((o) => o.lamport)));
  });
});
