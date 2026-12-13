import type { ClientId } from '@collab/crdt';
import type { AwarenessState } from '@collab/protocol';
import { useState } from 'react';
import { type Identity, PALETTE } from '../sync/identity';

interface Props {
  self: Identity;
  peers: ReadonlyMap<ClientId, AwarenessState>;
  onChangeIdentity: (identity: Identity) => void;
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}

export function PresenceBar({ self, peers, onChangeIdentity }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(self.name);
  const others = [...peers.entries()];

  const commit = () => {
    const name = draft.trim().slice(0, 40);
    if (name) onChangeIdentity({ ...self, name });
    setEditing(false);
  };

  return (
    <div className="presence" data-testid="presence">
      <ul className="avatars" aria-label="People in this document">
        {others.map(([clientId, p]) => (
          <li
            key={clientId}
            className="avatar"
            style={{ background: p.color }}
            title={p.name}
            data-testid="peer"
          >
            {initials(p.name)}
          </li>
        ))}
        <li>
          <button
            type="button"
            className="avatar avatar-self"
            style={{ background: self.color }}
            title={`You (${self.name}). Click to rename.`}
            onClick={() => {
              setDraft(self.name);
              setEditing((v) => !v);
            }}
          >
            {initials(self.name)}
          </button>
        </li>
      </ul>
      {editing && (
        <div className="identity-popover" role="dialog" aria-label="Your name and colour">
          <label>
            Your name
            <input
              autoFocus
              value={draft}
              maxLength={40}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') setEditing(false);
              }}
            />
          </label>
          <div className="swatches">
            {PALETTE.map((color) => (
              <button
                key={color}
                type="button"
                className={`swatch ${color === self.color ? 'swatch-active' : ''}`}
                style={{ background: color }}
                aria-label={`Use colour ${color}`}
                onClick={() => onChangeIdentity({ ...self, color })}
              />
            ))}
          </div>
          <button type="button" className="button" onClick={commit}>
            Done
          </button>
        </div>
      )}
      <span className="presence-count">
        {others.length === 0 ? 'Only you' : `${others.length + 1} here`}
      </span>
    </div>
  );
}
