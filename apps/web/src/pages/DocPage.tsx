import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { MarkdownPreview } from '../components/MarkdownPreview';
import { PresenceBar } from '../components/PresenceBar';
import { ShareButton } from '../components/ShareButton';
import { StatusBadge } from '../components/StatusBadge';
import { serverOverride } from '../config';
import { Editor } from '../editor/Editor';
import { useCollabSession, useDocText, useSyncState } from '../sync/hooks';
import { type Identity, loadIdentity, saveIdentity } from '../sync/identity';
import { deleteStoredDoc } from '../sync/offlineStore';
import { forgetDoc, rememberDoc, titleOf } from '../sync/recentDocs';
import type { CollabSession } from '../sync/session';

export function DocPage() {
  const { docId = '' } = useParams();
  const session = useCollabSession(docId);
  if (!session) return <div className="loading">Opening document...</div>;
  return <OpenDocument key={session.docId} session={session} />;
}

function OpenDocument({ session }: { session: CollabSession }) {
  const sync = useSyncState(session);
  const text = useDocText(session, 500);
  const title = titleOf(text);
  const [identity, setIdentity] = useState<Identity>(loadIdentity);
  const [preview, setPreview] = useState(() => localStorage.getItem('collab:preview') === '1');

  useEffect(() => {
    document.title = `${title} · Collab`;
    if (sync.status !== 'not_found') rememberDoc(session.docId, title);
  }, [title, session.docId, sync.status]);

  useEffect(() => {
    if (sync.status === 'not_found') {
      forgetDoc(session.docId);
      void deleteStoredDoc(session.docId);
    }
  }, [sync.status, session.docId]);

  const changeIdentity = (next: Identity) => {
    saveIdentity(next);
    setIdentity(next);
  };

  const togglePreview = () => {
    setPreview((p) => {
      localStorage.setItem('collab:preview', p ? '0' : '1');
      return !p;
    });
  };

  if (sync.status === 'not_found') {
    return (
      <div className="not-found">
        <h1>Document not found</h1>
        <p>This link does not point to an existing document. It may have been mistyped.</p>
        <Link className="button button-primary" to="/">
          Back to documents
        </Link>
      </div>
    );
  }

  return (
    <div className="doc">
      <header className="doc-header">
        <Link to="/" className="back" aria-label="All documents" title="All documents">
          <img src="/favicon.svg" alt="" width={28} height={28} />
        </Link>
        <div className="doc-title">
          <h1 data-testid="doc-title">{title}</h1>
          {serverOverride && <span className="server-tag">server {serverOverride}</span>}
        </div>
        <div className="spacer" />
        <PresenceBar self={identity} peers={sync.peers} onChangeIdentity={changeIdentity} />
        <StatusBadge
          status={sync.status}
          pending={sync.pending}
          simulatedOffline={sync.simulatedOffline}
          onToggleOffline={() => session.client.setSimulatedOffline(!sync.simulatedOffline)}
        />
        <button
          type="button"
          className={`button ${preview ? 'button-active' : ''}`}
          onClick={togglePreview}
          aria-pressed={preview}
        >
          Preview
        </button>
        <ShareButton />
      </header>
      <main className={`doc-main ${preview ? 'doc-main-split' : ''}`}>
        <Editor session={session} identity={identity} />
        {preview && <MarkdownPreview session={session} />}
      </main>
    </div>
  );
}
