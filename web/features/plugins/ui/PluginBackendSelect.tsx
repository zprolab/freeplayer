// One of the three provider selects in the plugin detail panel (lyrics / cover
// / metadata backend). The option list is the enabled plugins that provide the
// capability; the page's stored value (or its legacy default) is selected.

import type { PluginRecord } from './pluginPageTypes';

export interface PluginBackendSelectProps {
  label: string;
  hint: string;
  value: string;
  fallback: string;
  provides: 'lyrics' | 'cover' | 'metadata';
  plugins: PluginRecord[];
  onChange: (value: string) => void;
}

export default function PluginBackendSelect({
  label, hint, value, fallback, provides, plugins, onChange,
}: PluginBackendSelectProps) {
  const current = value || fallback;
  return (
    <div className="playback-row">
      <div className="playback-label-group">
        <span className="playback-label">{label}</span>
        <span className="playback-hint">{hint}</span>
      </div>
      <select className="plugin-select" value={current} onChange={(e) => onChange(e.target.value)}>
        {plugins.filter((x) => x.manifest.provides?.[provides] && (x.perms.enabled || x.status === 'active')).map((x) => (
          <option key={x.id} value={x.id}>{x.manifest.name}{x.id === current ? ' (current)' : ''}</option>
        ))}
      </select>
    </div>
  );
}
