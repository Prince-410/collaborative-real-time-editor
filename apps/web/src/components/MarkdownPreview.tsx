import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useMemo } from 'react';
import { useDocText } from '../sync/hooks';
import type { CollabSession } from '../sync/session';

/** Rendered Markdown. Collaborators can type anything, so the HTML is always sanitised. */
export function MarkdownPreview({ session }: { session: CollabSession }) {
  const text = useDocText(session, 200);
  const html = useMemo(
    () => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true })),
    [text],
  );
  return (
    <article
      className="preview markdown-body"
      aria-label="Markdown preview"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
