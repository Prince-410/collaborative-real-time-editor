import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  placeholder,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useEffect, useRef } from 'react';
import type { Identity } from '../sync/identity';
import type { CollabSession } from '../sync/session';
import { applyRemoteChanges, crdtBinding, resetEditorText } from './crdtBinding';
import { remoteCursors, resolveCursors, setRemoteCursors } from './remoteCursors';

const markdownStyle = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.6em', fontWeight: '700' },
  { tag: tags.heading2, fontSize: '1.35em', fontWeight: '700' },
  { tag: tags.heading3, fontSize: '1.15em', fontWeight: '700' },
  { tag: [tags.heading4, tags.heading5, tags.heading6], fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--muted)' },
  { tag: tags.monospace, fontFamily: 'var(--mono)', color: 'var(--code)' },
  { tag: tags.quote, color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [tags.processingInstruction, tags.meta], color: 'var(--faint)' },
  { tag: tags.list, color: 'var(--accent)' },
]);

interface Props {
  session: CollabSession;
  identity: Identity;
}

export function Editor({ session, identity }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const identityRef = useRef(identity);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc: session.doc.toString(),
        extensions: [
          history(),
          drawSelection(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          markdown(),
          syntaxHighlighting(markdownStyle),
          placeholder('Start typing. Markdown is supported, and everyone with the link can edit.'),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.contentAttributes.of({ 'aria-label': 'Document text', spellcheck: 'true' }),
          crdtBinding(session),
          remoteCursors(session, () => identityRef.current),
        ],
      }),
    });
    viewRef.current = view;

    const cursorsEffect = () =>
      setRemoteCursors.of(resolveCursors(session.doc, session.client.presentPeers));

    const offRemote = session.client.on('remoteChanges', (changes) => {
      applyRemoteChanges(view, changes, [cursorsEffect()]);
      // Safety net: the editor must always mirror the CRDT. If it ever does not (a bug), heal
      // by resetting the text rather than letting the two drift apart silently.
      const expected = session.doc.toString();
      if (view.state.doc.length !== expected.length || view.state.doc.toString() !== expected) {
        console.error('editor diverged from CRDT; resetting editor text');
        resetEditorText(view, expected);
      }
    });
    const offPeers = session.client.on('peers', () => view.dispatch({ effects: cursorsEffect() }));
    view.dispatch({ effects: cursorsEffect() });

    // Development-only hook for end-to-end tests: compare what the editor shows with the CRDT.
    if (import.meta.env.DEV) {
      window.__collab = {
        editorText: () => view.state.doc.toString(),
        crdtText: () => session.doc.toString(),
        status: () => session.client.status,
        pending: () => session.client.pendingCount,
      };
    }

    return () => {
      offRemote();
      offPeers();
      view.destroy();
      viewRef.current = null;
      if (import.meta.env.DEV) delete window.__collab;
    };
  }, [session]);

  // Re-announce presence when the user renames themselves or changes colour.
  useEffect(() => {
    identityRef.current = identity;
    const view = viewRef.current;
    if (!view) return;
    const { anchor, head } = view.state.selection.main;
    session.client.setPresence({
      ...identity,
      anchor: session.doc.relPos(anchor),
      head: session.doc.relPos(head),
    });
  }, [identity, session]);

  return <div className="editor" data-testid="editor" ref={hostRef} />;
}
