export interface RecentDoc {
  id: string;
  title: string;
  openedAt: number;
}

const KEY = 'collab:recent';
const MAX = 12;

export function loadRecentDocs(): RecentDoc[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '[]') as RecentDoc[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function rememberDoc(id: string, title: string): void {
  const rest = loadRecentDocs().filter((d) => d.id !== id);
  const next = [{ id, title, openedAt: Date.now() }, ...rest].slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(next));
}

export function forgetDoc(id: string): void {
  localStorage.setItem(KEY, JSON.stringify(loadRecentDocs().filter((d) => d.id !== id)));
}

/** A document's title is its first non-empty line, minus Markdown heading marks. */
export function titleOf(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? '';
  const title = line.replace(/^#+\s*/, '').trim();
  return title.length > 60 ? `${title.slice(0, 57)}...` : title || 'Untitled';
}
