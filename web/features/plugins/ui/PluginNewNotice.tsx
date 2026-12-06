// "N new plugins found" banner. The page derives the unseen list and owns the
// persisted seen-state; this piece only renders the banner and forwards View /
// Dismiss.

import { Button } from '@/ui/components/index';
import type { PluginRecord } from './pluginPageTypes';

export interface PluginNewNoticeProps {
  plugins: PluginRecord[];
  onView: (id: string) => void;
  onDismiss: () => void;
}

export default function PluginNewNotice({ plugins, onView, onDismiss }: PluginNewNoticeProps) {
  return (
    <div className="plugins-notice">
      <span>{plugins.length} new plugin{plugins.length > 1 ? 's' : ''} found</span>
      <Button variant="secondary" onClick={() => onView(plugins[0]!.id)}>View</Button>
      <button
        className="plugins-notice-dismiss"
        onClick={onDismiss}
        aria-label="Dismiss new-plugin notices"
        title="Mark all as seen"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
