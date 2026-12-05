import type { Track } from '@next/contract/models';
import type { PlayerState } from '@next/domain/player/state';
import type { CoverLoader } from '@next/features/cover/loader';
import { LibraryView } from '@next/features/library/ui/LibraryView';
import { NowPlayingView } from '@next/features/now-playing/ui/NowPlayingView';
import { SettingsView } from '@next/features/settings/ui/SettingsView';
import type { BootstrapData } from './bootstrap';
import { PlayerBar } from './PlayerBar';
import type { PlaybackRuntime } from './runtime';
import { Sidebar } from './Sidebar';
import type { ViewId } from './views';

interface ShellProps {
  view: ViewId;
  onSelect: (view: ViewId) => void;
  data: BootstrapData;
  player: PlayerState;
  currentTrack: Track | null;
  runtime: PlaybackRuntime;
  loader: CoverLoader;
}

export function Shell({ view, onSelect, data, player, currentTrack, runtime, loader }: ShellProps) {
  return (
    <div className="app-shell">
      <Sidebar
        view={view}
        onSelect={onSelect}
        platform={data.platform}
        setup={data.setup}
        trackCount={data.tracks.length}
        playlistCount={data.playlists.length}
      />
      <main className="app-main">
        {view === 'library' && <LibraryView tracks={data.tracks} player={player} runtime={runtime} />}
        {view === 'now-playing' && (
          <NowPlayingView currentTrack={currentTrack} player={player} runtime={runtime} loader={loader} />
        )}
        {view === 'settings' && (
          <SettingsView runtime={runtime} platform={data.platform} setup={data.setup} tracks={data.tracks} />
        )}
      </main>
      <PlayerBar
        state={player}
        currentTrack={currentTrack}
        runtime={runtime}
        loader={loader}
        onOpenNowPlaying={() => onSelect('now-playing')}
      />
    </div>
  );
}
