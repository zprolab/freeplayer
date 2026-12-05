import type { SetupState } from '@next/contract/models';
import { formatCount } from '@next/shared/format';
import { VIEWS, type ViewId } from './views';

interface SidebarProps {
  view: ViewId;
  onSelect: (view: ViewId) => void;
  platform: string;
  setup: SetupState;
  trackCount: number;
  playlistCount: number;
}

export function Sidebar({ view, onSelect, platform, setup, trackCount, playlistCount }: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand__mark" aria-hidden="true">
          FP
        </span>
        <div className="brand__text">
          <strong>FreePlayer</strong>
          <span className="muted small">clean-room · Phase 2</span>
        </div>
      </div>

      <nav className="nav" aria-label="主导航">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={view === item.id ? 'nav__item is-active' : 'nav__item'}
            aria-current={view === item.id ? 'page' : undefined}
            data-view={item.id}
            onClick={() => onSelect(item.id)}
          >
            <span className="nav__icon" aria-hidden="true">
              {item.icon}
            </span>
            {item.label}
          </button>
        ))}
      </nav>

      <div className="sidebar__footer">
        <span className={setup.setup ? 'badge' : 'badge badge--warn'}>{setup.setup ? platform : '未初始化'}</span>
        <span className="muted small ellipsis" title={setup.libraryDir ?? ''}>
          {setup.libraryDir ?? '尚未选择音乐库'}
        </span>
        <span className="muted small">
          {formatCount(trackCount, 'track')} · {formatCount(playlistCount, 'playlist')}
        </span>
      </div>
    </aside>
  );
}
