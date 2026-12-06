// One plugin row in the list: avatar, name/badges, id/author/version meta,
// description and the enable toggle. Purely presentational — the page owns the
// open/toggle actions and the NEW derivation.

import { ToggleSwitch } from '@/ui/components/index';
import { renderableIcon } from './pluginPageHelpers';
import type { PluginRecord } from './pluginPageTypes';

export interface PluginCardProps {
  plugin: PluginRecord;
  isNew: boolean;
  onOpen: () => void;
  onToggle: (enabled: boolean) => void;
}

export default function PluginCard({ plugin: p, isNew, onOpen, onToggle }: PluginCardProps) {
  return (
    <div className={`plugin-card${isNew ? ' plugin-card--new' : ''}`} onClick={onOpen}>
      <div className="plugin-card-avatar">
        {(() => {
          const { svg, img } = renderableIcon(p.manifest.icon);
          if (svg) return <span className="plugin-card-icon" dangerouslySetInnerHTML={{ __html: svg }} />;
          if (img) return <img className="plugin-card-icon" src={img} alt="" />;
          return (p.manifest.provides?.lyrics ? '♪' : p.manifest.provides?.cover ? '◫' : '▦');
        })()}
      </div>
      <div className="plugin-card-body">
        <div className="plugin-card-name">
          {p.manifest.name}
          {isNew ? <span className="plugin-badge plugin-badge--new">NEW</span>
            : p.status === 'incompatible' ? <span className="plugin-badge plugin-badge--incompat">INCOMPATIBLE</span>
            : p.status === 'error' ? <span className="plugin-badge plugin-badge--error">ERROR</span>
            : (p.perms.enabled || p.status === 'active') ? <span className="plugin-badge plugin-badge--on">ENABLED</span>
            : <span className="plugin-badge">OFF</span>}
        </div>
        <div className="plugin-card-meta">{p.id} · {p.manifest.author || 'unknown'} · v{p.manifest.version} · {p.builtin ? 'built-in' : 'user'}</div>
        <div className="plugin-card-desc">{p.manifest.description}{p.lastError ? ` — ${p.lastError}` : ''}</div>
      </div>
      <div className="plugin-card-actions" onClick={(e) => e.stopPropagation()}>
        <ToggleSwitch checked={p.perms.enabled || p.status === 'active'} disabled={p.status === 'incompatible' || p.status === 'error'} onChange={onToggle} label={p.manifest.name} />
      </div>
    </div>
  );
}
