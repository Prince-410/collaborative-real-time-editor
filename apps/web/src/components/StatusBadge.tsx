import type { SyncStatus } from '@collab/client';

const LABELS: Record<SyncStatus, string> = {
  connecting: 'Connecting',
  syncing: 'Syncing',
  online: 'Saved',
  offline: 'Offline',
  not_found: 'Not found',
};

interface Props {
  status: SyncStatus;
  pending: number;
  simulatedOffline: boolean;
  onToggleOffline: () => void;
}

export function StatusBadge({ status, pending, simulatedOffline, onToggleOffline }: Props) {
  const label =
    status === 'online' && pending > 0
      ? 'Saving'
      : status === 'offline' && simulatedOffline
        ? 'Offline (simulated)'
        : LABELS[status];
  const detail =
    pending > 0
      ? `${pending} edit${pending === 1 ? '' : 's'} not yet on the server`
      : 'All edits saved to the server';
  return (
    <div className="status">
      <span
        className={`status-badge status-${status}`}
        data-testid="status"
        data-status={status}
        data-pending={pending}
        title={detail}
        role="status"
      >
        <span className="status-dot" aria-hidden="true" />
        {label}
        {pending > 0 && <span className="status-pending">{pending}</span>}
      </span>
      <button
        type="button"
        className="button button-ghost"
        onClick={onToggleOffline}
        data-testid="toggle-offline"
        title="Disconnect this tab to try offline editing and merging"
      >
        {simulatedOffline ? 'Go online' : 'Go offline'}
      </button>
    </div>
  );
}
