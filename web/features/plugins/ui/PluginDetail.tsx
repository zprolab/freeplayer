// Detail panel for one plugin: the Settings / Permissions / Audit Log tabs. The
// page keeps the open plugin + active tab; the settings values/backfill state
// are forwarded to the Settings tab unchanged.

import type { Dispatch, SetStateAction } from 'react';
import PluginSettingsTab from './PluginSettingsTab';
import { permDesc } from './pluginPageHelpers';
import type {
  BackfillKind, BackfillProgress, PluginRecord, PluginRegistry, PluginSettingsValues,
} from './pluginPageTypes';

export interface PluginDetailProps {
  plugin: PluginRecord;
  tab: string;
  onTabChange: (tab: string) => void;
  plugins: PluginRecord[];
  registry: PluginRegistry;
  settingsValues: PluginSettingsValues;
  onSettingsValuesChange: Dispatch<SetStateAction<PluginSettingsValues>>;
  diagnosticsPath: string;
  autoFetch: Record<string, boolean>;
  onAutoFetchChange: (pluginId: string, value: boolean) => void;
  backfillProgress: BackfillProgress | null;
  onBackfill: (plugin: PluginRecord, kind: BackfillKind, force?: boolean) => void;
  onRefetchRequest: (plugin: PluginRecord, kind: BackfillKind) => void;
  onGrantChange: (plugin: PluginRecord, perm: string, on: boolean) => void;
}

export default function PluginDetail({
  plugin: p,
  tab,
  onTabChange,
  plugins,
  registry,
  settingsValues,
  onSettingsValuesChange,
  diagnosticsPath,
  autoFetch,
  onAutoFetchChange,
  backfillProgress,
  onBackfill,
  onRefetchRequest,
  onGrantChange,
}: PluginDetailProps) {
  return (
    <div className="plugin-detail">
      <div className="plugin-detail-tabs">
        <button className={`plugin-detail-tab${tab === 'settings' ? ' plugin-detail-tab--active' : ''}`} onClick={() => onTabChange('settings')}>Settings</button>
        <button className={`plugin-detail-tab${tab === 'permissions' ? ' plugin-detail-tab--active' : ''}`} onClick={() => onTabChange('permissions')}>Permissions</button>
        <button className={`plugin-detail-tab${tab === 'audit' ? ' plugin-detail-tab--active' : ''}`} onClick={() => onTabChange('audit')}>Audit Log</button>
      </div>
      {tab === 'settings' && (
        <PluginSettingsTab
          plugin={p}
          plugins={plugins}
          settingsValues={settingsValues}
          onSettingsValuesChange={onSettingsValuesChange}
          diagnosticsPath={diagnosticsPath}
          autoFetch={autoFetch}
          onAutoFetchChange={onAutoFetchChange}
          backfillProgress={backfillProgress}
          onBackfill={onBackfill}
          onRefetchRequest={onRefetchRequest}
        />
      )}
      {tab === 'permissions' && (
        <div className="plugin-detail-body perm-list">
          {(p.manifest.permissions || []).map((perm) => (
            <label key={perm} className="perm-item">
              <input type="checkbox" checked={p.perms.granted.includes(perm)} onChange={(e) => onGrantChange(p, perm, e.target.checked)} />
              <span className="perm-name">{perm}</span>
              <span className="perm-desc">{permDesc(perm)}</span>
            </label>
          ))}
        </div>
      )}
      {tab === 'audit' && (
        <div className="plugin-detail-body">
          <div className="audit-log">
            {registry.getAuditLog(p.id).length === 0 && <p className="plugin-empty">No operations recorded yet.</p>}
            {registry.getAuditLog(p.id).map((e, i) => (
              <div key={i} className={`audit-line${e.ok ? ' audit-line--ok' : ' audit-line--err'}`}>
                <span className="audit-time">{new Date(e.at).toLocaleTimeString()}</span> {e.op} {e.detail}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
