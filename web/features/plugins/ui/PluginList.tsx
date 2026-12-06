// The plugin list view: NEW banner, one card per plugin (registry order) and
// the footer actions. Presentational — the page owns the state, the data
// loading and the handlers this forwards to, so the page keeps composing the
// same pieces it always did.

import { Button } from '@/ui/components/index';
import * as client from '@/core/client';
import PluginCard from './PluginCard';
import PluginNewNotice from './PluginNewNotice';
import type { PluginRecord } from './pluginPageTypes';

export interface PluginListProps {
  sorted: PluginRecord[];
  noticePlugins: PluginRecord[];
  isNew: (plugin: PluginRecord) => boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onOpen: (id: string) => void;
  onToggle: (plugin: PluginRecord, enabled: boolean) => void;
  onDismissNotices: () => void;
}

export default function PluginList({
  sorted, noticePlugins, isNew, refreshing, onRefresh, onOpen, onToggle, onDismissNotices,
}: PluginListProps) {
  return (
    <div className="plugins-content">
      {noticePlugins.length > 0 && (
        <PluginNewNotice plugins={noticePlugins} onView={onOpen} onDismiss={onDismissNotices} />
      )}
      {sorted.map((p) => (
        <PluginCard
          key={p.id}
          plugin={p}
          isNew={isNew(p)}
          onOpen={() => onOpen(p.id)}
          onToggle={(v) => onToggle(p, v)}
        />
      ))}
      <div className="plugins-footer">
        <Button variant="secondary" onClick={onRefresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
        <Button variant="secondary" onClick={() => client.plugins.openDirectory()}>Open Plugins Folder</Button>
        <span className="plugins-dir-path">~/Library/Application Support/FreePlayer/plugins/</span>
      </div>
    </div>
  );
}
