import type { ClientId, RgaDoc } from '@collab/crdt';
import type { AwarenessState } from '@collab/protocol';
import { type Extension, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import type { CollabSession } from '../sync/session';

export interface RemoteCursor {
  clientId: ClientId;
  name: string;
  color: string;
  anchor: number;
  head: number;
}

/** Replace the set of remote cursors (positions already resolved against the current text). */
export const setRemoteCursors = StateEffect.define<RemoteCursor[]>();

/**
 * Resolve peers' CRDT-relative positions to offsets in the current text. Relative positions
 * survive concurrent edits: a cursor stays next to the character it was next to, wherever that
 * character has moved.
 */
export function resolveCursors(
  doc: RgaDoc,
  peers: ReadonlyMap<ClientId, AwarenessState>,
): RemoteCursor[] {
  const cursors: RemoteCursor[] = [];
  for (const [clientId, state] of peers) {
    const head = doc.absPos(state.head);
    if (head === null) continue; // refers to text we have not received yet
    const anchor = doc.absPos(state.anchor) ?? head;
    cursors.push({ clientId, name: state.name, color: state.color, anchor, head });
  }
  return cursors;
}

class CaretWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly color: string,
  ) {
    super();
  }

  override eq(other: CaretWidget): boolean {
    return other.name === this.name && other.color === this.color;
  }

  toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = 'cm-remote-caret';
    caret.style.borderLeftColor = this.color;
    caret.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'cm-remote-caret-label';
    label.textContent = this.name;
    label.style.backgroundColor = this.color;
    label.dataset.testid = 'remote-cursor-label';
    caret.appendChild(label);
    return caret;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(cursors: RemoteCursor[], length: number): DecorationSet {
  const ranges = [];
  for (const c of cursors) {
    const anchor = Math.min(Math.max(c.anchor, 0), length);
    const head = Math.min(Math.max(c.head, 0), length);
    if (anchor !== head) {
      ranges.push(
        Decoration.mark({
          class: 'cm-remote-selection',
          attributes: { style: `background-color: ${c.color}33` },
        }).range(Math.min(anchor, head), Math.max(anchor, head)),
      );
    }
    ranges.push(
      Decoration.widget({ widget: new CaretWidget(c.name, c.color), side: 1 }).range(head),
    );
  }
  return Decoration.set(ranges, true);
}

const remoteCursorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    // Between presence updates, keep cursors attached to the text as it changes.
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setRemoteCursors)) next = buildDecorations(effect.value, tr.state.doc.length);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * Report our own selection as CRDT-relative positions (throttled), so peers can place our
 * cursor correctly even if their text differs from ours for a moment.
 */
function presenceReporter(
  session: CollabSession,
  identity: () => { name: string; color: string },
): Extension {
  return ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;

      constructor(private readonly view: EditorView) {
        this.send();
      }

      update(update: ViewUpdate) {
        if (update.selectionSet || update.docChanged || update.focusChanged) {
          this.timer ??= setTimeout(() => this.send(), 50);
        }
      }

      send() {
        this.timer = null;
        const { anchor, head } = this.view.state.selection.main;
        session.client.setPresence({
          ...identity(),
          anchor: session.doc.relPos(anchor),
          head: session.doc.relPos(head),
        });
      }

      destroy() {
        if (this.timer) clearTimeout(this.timer);
      }
    },
  );
}

export function remoteCursors(
  session: CollabSession,
  identity: () => { name: string; color: string },
): Extension {
  return [remoteCursorField, presenceReporter(session, identity)];
}
