import type { Op, TextChange } from '@collab/crdt';
import {
  Annotation,
  EditorState,
  type Extension,
  type StateEffect,
  Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { CollabSession } from '../sync/session';

/** Marks transactions that apply remote changes, so they are not echoed back as local edits. */
export const remoteChange = Annotation.define<boolean>();

/**
 * Two-way binding between CodeMirror and the RGA replica.
 *
 * Local: every user transaction is replayed onto the CRDT as deletes/inserts (left to right,
 * tracking how earlier changes shifted later positions), and the resulting ops are queued for
 * sync. Remote: see `applyRemoteChanges`.
 *
 * Both directions run synchronously, so the editor text and `doc.toString()` are always equal
 * between events.
 */
export function crdtBinding(session: CollabSession): Extension {
  return [
    // Only "\n" is a line break, so editor offsets and CRDT offsets agree even if someone
    // pastes text containing "\r".
    EditorState.lineSeparator.of('\n'),
    EditorView.updateListener.of((update) => {
      for (const tr of update.transactions) {
        if (!tr.docChanged || tr.annotation(remoteChange)) continue;
        const ops: Op[] = [];
        let shift = 0;
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          const pos = fromA + shift;
          if (toA > fromA) ops.push(...session.doc.delete(pos, toA - fromA));
          const text = inserted.toString();
          if (text.length > 0) ops.push(...session.doc.insert(pos, text));
          shift += text.length - (toA - fromA);
        });
        session.pushLocalOps(ops);
      }
    }),
  ];
}

/**
 * Apply changes produced by integrating remote ops. They are sequential (each relative to the
 * text after the previous one), which maps onto CodeMirror's `sequential` transaction specs.
 * Remote changes skip the undo history, so undo only reverts the user's own edits (CodeMirror
 * still maps the history through them).
 */
export function applyRemoteChanges(
  view: EditorView,
  changes: TextChange[],
  effects: StateEffect<unknown>[] = [],
): void {
  if (changes.length === 0) return;
  const specs: TransactionSpec[] = changes.map((c, i) => ({
    changes: { from: c.from, to: c.to, insert: c.insert },
    sequential: i > 0,
  }));
  specs[0] = {
    ...specs[0],
    annotations: [remoteChange.of(true), Transaction.addToHistory.of(false)],
  };
  specs[specs.length - 1] = { ...specs[specs.length - 1], effects };
  view.dispatch(...specs);
}

/** Replace the whole editor text (used to recover if the editor ever disagrees with the CRDT). */
export function resetEditorText(view: EditorView, text: string): void {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    annotations: [remoteChange.of(true), Transaction.addToHistory.of(false)],
  });
}
