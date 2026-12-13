import type { Op, RgaDoc, TextChange } from '../src';

/** Apply sequential TextChanges to a plain string, the same way the editor binding does. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  for (const c of changes) {
    if (c.from < 0 || c.to < c.from || c.to > text.length) {
      throw new Error(`invalid change ${JSON.stringify(c)} for text of length ${text.length}`);
    }
    text = text.slice(0, c.from) + c.insert + text.slice(c.to);
  }
  return text;
}

/** Send everything `from` has that `to` lacks. Returns the changes `to` observed. */
export function syncOneWay(from: RgaDoc, to: RgaDoc): TextChange[] {
  return to.apply(from.opsSince(to.stateVector()));
}

export function syncAll(docs: RgaDoc[]): void {
  for (let round = 0; round < 2; round++) {
    for (const a of docs) for (const b of docs) if (a !== b) syncOneWay(a, b);
  }
}

/** Deterministic PRNG so that fast-check can shrink failing cases reproducibly. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Round-trip ops through JSON, as they would travel over the wire. */
export function wire(ops: readonly Op[]): Op[] {
  return JSON.parse(JSON.stringify(ops)) as Op[];
}
