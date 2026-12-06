import { useRef, useState } from 'react';
import {
  IconMusicNote, IconPlayCircle, IconPuzzle, IconGear,
  IconImport, IconList, IconPlus, IconEdit, IconTrash,
} from '@/ui/navigation/icons';
import logoUrl from '@assets/logo.svg';
import { useBlockingOverlay, useOverlayGuard } from '@/ui/overlay-stack';
import { Button } from '@/ui/components/index';

export interface SidebarPlaylist {
  id: number;
  name: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  playlist: SidebarPlaylist;
}

export interface SidebarProps {
  currentView: string;
  onNavigate: (view: string) => void;
  trackCount: number;
  onImport: () => void;
  playlists: SidebarPlaylist[];
  activePlaylistId: number | null;
  onSelectPlaylist: (id: number | null) => void;
  onCreatePlaylist: () => void;
  onRenamePlaylist: (playlist: SidebarPlaylist) => void;
  onEditPlaylist: (playlist: SidebarPlaylist) => void;
  onDeletePlaylist: (id: number) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

export default function Sidebar({
  currentView, onNavigate, trackCount, onImport,
  playlists, activePlaylistId, onSelectPlaylist,
  onCreatePlaylist, onRenamePlaylist, onEditPlaylist, onDeletePlaylist,
  collapsed, onToggleCollapse,
}: SidebarProps) {
  const [playlistContextMenu, setPlaylistContextMenu] = useState<ContextMenuState | null>(null);
  useBlockingOverlay(playlistContextMenu !== null, () => setPlaylistContextMenu(null));
  const [deleteTarget, setDeleteTarget] = useState<SidebarPlaylist | null>(null);
  const deleteDialogRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(deleteTarget !== null, () => setDeleteTarget(null), deleteDialogRef);

  const navItems = [
    {
      id: 'library',
      label: 'Library',
      icon: <IconMusicNote />,
    },
    {
      id: 'now-playing',
      label: 'Now Playing',
      icon: <IconPlayCircle />,
    },
    {
      id: 'stats',
      label: 'Statistics',
      icon: (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <line x1="18" y1="20" x2="18" y2="10"/>
          <line x1="12" y1="20" x2="12" y2="4"/>
          <line x1="6" y1="20" x2="6" y2="14"/>
        </svg>
      ),
    },
    {
      id: 'plugins',
      label: 'Plugins',
      icon: <IconPuzzle />,
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: <IconGear />,
    },
  ];

  return (
    <>
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-logo">
          <img className="sidebar-logo-img" src={logoUrl} width={22} height={22} alt="" />
          <span className="sidebar-title">FreePlayer</span>
        </div>
      </div>

      <nav className="sidebar-nav">
        {navItems.map((item) => (
          <button
            key={item.id}
            className={`nav-item ${currentView === item.id ? 'nav-item--active' : ''}`}
            onClick={() => onNavigate(item.id)}
            title={item.label}
          >
            <span className="nav-icon">{item.icon}</span>
            <span className="nav-label">{item.label}</span>
            {item.id === 'library' && trackCount > 0 && (
              <span className="nav-badge">{trackCount}</span>
            )}
          </button>
        ))}
      </nav>

      <div className="sidebar-playlists">
        <div className="sidebar-playlists-header">
          <span className="sidebar-playlists-label">Playlists</span>
          <button
            className="sidebar-playlists-add"
            onClick={onCreatePlaylist}
            title="New Playlist"
          >
            <IconPlus size={14} />
          </button>
        </div>

        <div className="sidebar-playlists-list">
          <button
            className={`nav-item ${activePlaylistId === null ? 'nav-item--active' : ''}`}
            onClick={() => onSelectPlaylist(null)}
            title="All Tracks"
          >
            <span className="nav-icon"><IconList /></span>
            <span className="nav-label">All Tracks</span>
            {trackCount > 0 && <span className="nav-badge">{trackCount}</span>}
          </button>

          {playlists && playlists.map((pl) => (
            <button
              key={pl.id}
              className={`nav-item ${activePlaylistId === pl.id ? 'nav-item--active' : ''}`}
              onClick={() => onSelectPlaylist(pl.id)}
              title={pl.name}
              onContextMenu={(e) => {
                e.preventDefault();
                setPlaylistContextMenu({ x: e.clientX, y: e.clientY, playlist: pl });
              }}
            >
              <span className="nav-icon"><IconMusicNote /></span>
              <span className="nav-label">{pl.name}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="sidebar-footer">
        <button className="nav-item" onClick={onImport} title="Import Music">
          <span className="nav-icon"><IconImport /></span>
          <span className="nav-label">Import Music</span>
        </button>
        <button
          className="sidebar-toggle"
          onClick={onToggleCollapse}
          title={collapsed ? 'Expand Sidebar' : 'Collapse Sidebar'}
          aria-label="Toggle sidebar"
          aria-expanded={!collapsed}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points={collapsed ? '4 3 9 8 4 13' : '9 3 4 8 9 13'} />
          </svg>
        </button>
      </div>
    </aside>

      {playlistContextMenu && (
        <>
          <div className="overlay" onClick={() => setPlaylistContextMenu(null)} />
          <div
            className="context-menu"
            style={{ left: playlistContextMenu.x, top: playlistContextMenu.y }}
          >
            <button className="context-menu-item" onClick={() => {
              onRenamePlaylist(playlistContextMenu.playlist);
              setPlaylistContextMenu(null);
            }}>
              <IconEdit size={14} />
              Rename
            </button>
            <button className="context-menu-item" onClick={() => {
              onEditPlaylist(playlistContextMenu.playlist);
              setPlaylistContextMenu(null);
            }}>
              <IconList size={14} />
              Edit Tracks
            </button>
            <button className="context-menu-item" onClick={() => {
              setDeleteTarget(playlistContextMenu.playlist);
              setPlaylistContextMenu(null);
            }}>
              <IconTrash size={14} />
              Delete
            </button>
          </div>
        </>
      )}

      {deleteTarget !== null && (
        <div className="confirm-overlay" onClick={() => setDeleteTarget(null)}>
          <div ref={deleteDialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">Delete “{deleteTarget.name}”?</h3>
            <p className="confirm-message">
              This removes the playlist and its track links. Your music files are not deleted.
            </p>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={() => setDeleteTarget(null)}>Cancel</Button>
              <Button
                variant="primary"
                onClick={() => {
                  onDeletePlaylist(deleteTarget.id);
                  setDeleteTarget(null);
                }}
              >
                Delete Playlist
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
