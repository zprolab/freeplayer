import type { Track } from '@next/contract/models';
import { useCover } from '@next/features/cover/useCover';
import type { CoverLoader } from '@next/features/cover/loader';
import type { PlayerState } from '@next/domain/player/state';
import { formatTime } from '@next/shared/format';
import type { PlaybackRuntime } from './runtime';

interface PlayerBarProps {
  state: PlayerState;
  currentTrack: Track | null;
  runtime: PlaybackRuntime;
  loader: CoverLoader;
  onOpenNowPlaying: () => void;
}

export function PlayerBar({ state, currentTrack, runtime, loader, onOpenNowPlaying }: PlayerBarProps) {
  const coverUrl = useCover(loader, currentTrack?.cover_path);
  const isPlaying = state.status === 'playing';
  const progressMax = state.duration > 0 ? state.duration : currentTrack?.duration ?? 0;
  const progressValue = Math.min(state.position, progressMax);

  return (
    <div className="player-bar player" role="region" aria-label="播放器">
      <button
        type="button"
        className="player-bar__track"
        onClick={onOpenNowPlaying}
        disabled={currentTrack === null}
        title="打开正在播放"
      >
        <span className="player-bar__cover" aria-hidden="true">
          {coverUrl !== null ? <img src={coverUrl} alt="" /> : '♪'}
        </span>
        <span className="player-bar__meta">
          <strong className="ellipsis">{currentTrack?.title ?? '未在播放'}</strong>
          <span className="muted small ellipsis">{currentTrack?.artist ?? '选择一首歌开始'}</span>
        </span>
      </button>

      <div className="player-bar__center">
        <div className="player-bar__controls">
          <button type="button" className="icon-button" onClick={() => runtime.previous()} aria-label="上一首">
            ⏮
          </button>
          <button
            type="button"
            className="icon-button icon-button--primary"
            onClick={() => runtime.toggle()}
            disabled={currentTrack === null}
            aria-label={isPlaying ? '暂停' : '播放'}
          >
            {isPlaying ? '❚❚' : '▶'}
          </button>
          <button type="button" className="icon-button" onClick={() => runtime.next()} aria-label="下一首">
            ⏭
          </button>
        </div>
        <div className="player-bar__progress">
          <span className="progress__time">{formatTime(progressValue)}</span>
          <label className="progress">
            <span className="sr-only">播放进度</span>
            <input
              type="range"
              min={0}
              max={progressMax > 0 ? progressMax : 1}
              step={0.1}
              value={progressValue}
              disabled={currentTrack === null || progressMax <= 0}
              aria-valuetext={`${formatTime(progressValue)} / ${formatTime(progressMax)}`}
              onChange={(event) => runtime.seek(Number(event.target.value))}
            />
          </label>
          <span className="progress__time">{formatTime(progressMax)}</span>
        </div>
      </div>

      <div className="player-bar__right">
        <span className="status-pill">{state.status}</span>
        <div className="volume">
          <button
            type="button"
            className="icon-button icon-button--small"
            onClick={() => runtime.setMuted(!state.muted)}
            aria-label={state.muted ? '取消静音' : '静音'}
          >
            {state.muted || state.volume === 0 ? '🔇' : '🔊'}
          </button>
          <label className="volume__slider">
            <span className="sr-only">音量</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={state.volume}
              onChange={(event) => runtime.setVolume(Number(event.target.value))}
            />
          </label>
        </div>
      </div>

      {state.error !== null && (
        <p className="banner banner--error" role="alert">
          {state.error.code}: {state.error.message}
        </p>
      )}
    </div>
  );
}
