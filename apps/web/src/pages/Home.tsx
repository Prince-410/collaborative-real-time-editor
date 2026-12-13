import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { httpBase } from '../config';
import { deleteStoredDoc } from '../sync/offlineStore';
import { type RecentDoc, forgetDoc, loadRecentDocs } from '../sync/recentDocs';

function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

/** Accept a full share link or a bare document id. */
function parseDocRef(input: string): string | null {
  const trimmed = input.trim();
  const fromUrl = /\/d\/([A-Za-z0-9_-]{1,64})/.exec(trimmed);
  if (fromUrl) return fromUrl[1]!;
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : null;
}

export function Home() {
  const navigate = useNavigate();
  const [recent, setRecent] = useState<RecentDoc[]>(loadRecentDocs);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinRef, setJoinRef] = useState('');

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch(`${httpBase}/api/docs`, { method: 'POST' });
      if (!res.ok) throw new Error(`server responded ${res.status}`);
      const { id } = (await res.json()) as { id: string };
      navigate(`/d/${id}`);
    } catch (err) {
      setError(`Could not create a document. Is the server running? (${String(err)})`);
      setCreating(false);
    }
  };

  const join = (e: React.FormEvent) => {
    e.preventDefault();
    const id = parseDocRef(joinRef);
    if (id) navigate(`/d/${id}`);
    else setError('That does not look like a document link.');
  };

  const remove = (id: string) => {
    forgetDoc(id);
    void deleteStoredDoc(id);
    setRecent(loadRecentDocs());
  };

  return (
    <div className="home">
      <header className="home-hero">
        <div className="logo" aria-hidden="true">
          <img src="/favicon.svg" alt="" width={44} height={44} />
        </div>
        <h1>Collab</h1>
        <p className="tagline">
          A real-time collaborative Markdown editor. Live cursors, offline editing and automatic
          merging, on top of a sequence CRDT written from scratch.
        </p>
        <div className="home-actions">
          <button
            type="button"
            className="button button-primary button-large"
            onClick={() => void create()}
            disabled={creating}
            data-testid="new-doc"
          >
            {creating ? 'Creating...' : 'New document'}
          </button>
          <form className="join" onSubmit={join}>
            <input
              placeholder="Paste a document link"
              value={joinRef}
              onChange={(e) => setJoinRef(e.target.value)}
              aria-label="Document link or id"
            />
            <button type="submit" className="button">
              Open
            </button>
          </form>
        </div>
        {error && <p className="error">{error}</p>}
      </header>

      {recent.length > 0 && (
        <section className="recent">
          <h2>Recent documents</h2>
          <ul>
            {recent.map((doc) => (
              <li key={doc.id}>
                <Link to={`/d/${doc.id}`}>
                  <span className="recent-title">{doc.title}</span>
                  <span className="recent-meta">{timeAgo(doc.openedAt)}</span>
                </Link>
                <button
                  type="button"
                  className="button button-ghost"
                  onClick={() => remove(doc.id)}
                  aria-label={`Forget ${doc.title}`}
                  title="Remove from this list and delete the offline copy"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="features">
        <div>
          <h3>Conflict-free merging</h3>
          <p>
            Every character has a unique id and remembers what it was typed after (RGA), so
            concurrent edits merge identically everywhere, in any order.
          </p>
        </div>
        <div>
          <h3>Offline first</h3>
          <p>
            Your replica lives in IndexedDB. Edit with no connection; on reconnect, state vectors
            work out exactly which edits each side is missing.
          </p>
        </div>
        <div>
          <h3>Scales out</h3>
          <p>
            Stateless WebSocket servers fan out through Redis and persist to Postgres, with op-log
            compaction and anti-entropy for lost messages.
          </p>
        </div>
      </section>
    </div>
  );
}
