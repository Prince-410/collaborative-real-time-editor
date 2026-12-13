import { RgaDoc } from '@collab/crdt';
import { describe, expect, it } from 'vitest';
import { MAX_OPS_PER_MESSAGE, chunkOps, parseClientMessage } from '../src';

describe('parseClientMessage', () => {
  it('accepts real ops produced by the CRDT', () => {
    const doc = new RgaDoc('client_1');
    const ops = [...doc.insert(0, 'hi'), ...doc.delete(0, 1)];
    const result = parseClientMessage(JSON.stringify({ t: 'ops', ops }));
    expect(result).toEqual({ ok: true, message: { t: 'ops', ops } });
  });

  it('accepts hello and awareness messages', () => {
    expect(
      parseClientMessage(
        JSON.stringify({ t: 'hello', docId: 'abc', clientId: 'x1', sv: { x1: 3 } }),
      ).ok,
    ).toBe(true);
    const state = { name: 'Ada', color: '#ff0080', anchor: null, head: { client: 'x1', seq: 2 } };
    expect(parseClientMessage(JSON.stringify({ t: 'awareness', state })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ t: 'awareness', state: null })).ok).toBe(true);
  });

  it.each([
    ['not json', '{'],
    ['unknown type', JSON.stringify({ t: 'nope' })],
    [
      'multi-char insert',
      JSON.stringify({
        t: 'ops',
        ops: [{ kind: 'ins', id: { client: 'a', seq: 1 }, lamport: 1, origin: null, ch: 'ab' }],
      }),
    ],
    [
      'zero seq',
      JSON.stringify({
        t: 'ops',
        ops: [
          { kind: 'del', id: { client: 'a', seq: 0 }, lamport: 1, target: { client: 'a', seq: 1 } },
        ],
      }),
    ],
    ['bad client id', JSON.stringify({ t: 'hello', docId: 'abc', clientId: 'a b', sv: {} })],
    ['empty ops', JSON.stringify({ t: 'ops', ops: [] })],
    [
      'bad color',
      JSON.stringify({
        t: 'awareness',
        state: { name: 'x', color: 'red', anchor: null, head: null },
      }),
    ],
  ])('rejects %s', (_name, raw) => {
    expect(parseClientMessage(raw).ok).toBe(false);
  });

  it('rejects oversized batches', () => {
    const doc = new RgaDoc('a');
    const ops = doc.insert(0, 'x'.repeat(MAX_OPS_PER_MESSAGE + 1));
    expect(parseClientMessage(JSON.stringify({ t: 'ops', ops })).ok).toBe(false);
    for (const chunk of chunkOps(ops)) {
      expect(parseClientMessage(JSON.stringify({ t: 'ops', ops: chunk })).ok).toBe(true);
    }
  });
});
