// Renders the ErrorBus entries. Deliberately a plain banner list (not a toast
// cooldown): a failed load must stay visible until dismissed, and its `kind`
// tells the user whether retrying is reasonable.
import { useSyncExternalStore } from 'react';
import { errorBus, type ErrorEntry } from '@/platform/error-bus';

const KIND_LABEL: Record<ErrorEntry['error']['kind'], string> = {
  timeout: 'Timed out',
  closed: 'App bridge unavailable',
  denied: 'Permission denied',
  badShape: 'Unexpected reply',
  native: 'Operation failed',
};

export default function ErrorSurface() {
  const entries = useSyncExternalStore(
    (listener) => errorBus.subscribe(listener),
    () => errorBus.snapshot,
  );
  if (entries.length === 0) return null;
  return (
    <div className="error-surface" role="status" aria-live="polite">
      {entries.map((entry) => (
        <div key={entry.id} className="error-banner error-surface__entry">
          <div className="error-banner-text">
            <strong>{KIND_LABEL[entry.error.kind]}</strong>
            {' — '}
            {entry.context}
            {entry.error.message ? `: ${entry.error.message}` : ''}
          </div>
          <button
            type="button"
            className="error-banner-dismiss"
            aria-label="Dismiss error"
            onClick={() => errorBus.dismiss(entry.id)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
