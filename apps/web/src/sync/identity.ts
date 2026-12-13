/** Anonymous identity: a display name and colour, remembered per browser. */
export interface Identity {
  name: string;
  color: string;
}

const KEY = 'collab:identity';

/** Distinct, readable colours for cursors and avatars. */
export const PALETTE = [
  '#e11d48',
  '#db2777',
  '#9333ea',
  '#4f46e5',
  '#2563eb',
  '#0891b2',
  '#0d9488',
  '#16a34a',
  '#ca8a04',
  '#ea580c',
  '#dc2626',
  '#7c3aed',
];

const ANIMALS = [
  'Otter',
  'Falcon',
  'Lynx',
  'Heron',
  'Panda',
  'Koala',
  'Gecko',
  'Marten',
  'Ibis',
  'Bison',
  'Puffin',
  'Narwhal',
  'Quokka',
  'Tapir',
  'Wombat',
  'Yak',
];
const ADJECTIVES = ['Swift', 'Quiet', 'Bright', 'Clever', 'Brave', 'Calm', 'Keen', 'Witty'];

const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]!;

export function loadIdentity(): Identity {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Identity>;
      if (typeof parsed.name === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.color ?? '')) {
        return { name: parsed.name, color: parsed.color! };
      }
    }
  } catch {
    // fall through to a fresh identity
  }
  const identity = { name: `${pick(ADJECTIVES)} ${pick(ANIMALS)}`, color: pick(PALETTE) };
  saveIdentity(identity);
  return identity;
}

export function saveIdentity(identity: Identity): void {
  localStorage.setItem(KEY, JSON.stringify(identity));
}
