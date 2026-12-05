import type { CSSProperties, KeyboardEvent, MouseEvent } from 'react';
import { formatTime } from '@/utils/format';
import CoverArt from '@/features/playback/ui/CoverArt';

// Keyboard seek step (matches the 5s granularity users expect from a media bar).
const SEEK_STEP_SECONDS = 5;

// mm:ss for aria-valuetext. The visible clock uses formatTime() (m:ss), but a
// screen reader reads the value text verbatim, so it gets the conventional
// mm:ss form instead of "1:05".
function formatAriaTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface PlayerBarTrack {
  title: string;
  artist: string;
  [key: string]: unknown;
}

export interface PlayerBarProps {
  currentTrack: PlayerBarTrack | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (time: number) => void;
  volume: number;
  onVolumeChange: (volume: number) => void;
  playMode: string;
  onPlayModeChange: (mode: string) => void;
  eqEnabled: boolean;
  onOpenEq: () => void;
}

export default function PlayerBar({
  currentTrack, isPlaying, currentTime, duration,
  onTogglePlay, onNext, onPrev, onSeek, volume, onVolumeChange,
  playMode, onPlayModeChange, eqEnabled, onOpenEq,
}: PlayerBarProps) {
  // The slider contract needs a finite 0..max range even before metadata loads
  // (duration starts at 0 / can arrive as NaN), and aria-valuenow must stay
  // inside it or assistive tech announces an invalid value.
  const seekableDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const seekPosition = Math.min(
    Math.max(Number.isFinite(currentTime) ? currentTime : 0, 0),
    seekableDuration,
  );
  const progress = seekableDuration > 0 ? (seekPosition / seekableDuration) * 100 : 0;

  const seekTo = (time: number): void => {
    onSeek(Math.min(Math.max(time, 0), seekableDuration));
  };

  const handleProgressClick = (e: MouseEvent<HTMLDivElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return; // hidden/zero-width track: no meaningful ratio
    const ratio = (e.clientX - rect.left) / rect.width;
    seekTo(Math.min(Math.max(ratio, 0), 1) * seekableDuration);
  };

  const handleProgressKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    let next: number;
    switch (e.key) {
      case 'ArrowLeft': next = seekPosition - SEEK_STEP_SECONDS; break;
      case 'ArrowRight': next = seekPosition + SEEK_STEP_SECONDS; break;
      case 'Home': next = 0; break;
      case 'End': next = seekableDuration; break;
      default: return; // leave every other key (tab, space, media keys) alone
    }
    e.preventDefault();
    seekTo(next);
  };

  return (
    <footer className={`player-bar ${currentTrack ? 'player-bar--active' : ''}`}>
      {/* Progress bar thin line at top of player. It is a real slider: the 3px
          line stays the visual, while the track is focusable/seekable by
          keyboard and gets an enlarged (invisible) pointer target in CSS. */}
      <div
        className="player-progress-track"
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={seekableDuration}
        aria-valuenow={seekPosition}
        aria-valuetext={`${formatAriaTime(seekPosition)} / ${formatAriaTime(seekableDuration)}`}
        onClick={handleProgressClick}
        onKeyDown={handleProgressKeyDown}
      >
        <div className="player-progress-fill" style={{ width: `${progress}%` }} />
        <div className="player-progress-thumb" style={{ left: `${progress}%` }} />
      </div>

      <div className="player-inner">
        {/* Track info */}
        <div className="player-track-info">
          {currentTrack ? (
            <>
              <div className="player-cover">
                <CoverArt track={currentTrack} variant="bar" onFetchCover={undefined} fetchingCover={undefined} coverFailReason={undefined} />
              </div>
              <div className="player-meta">
                <span className="player-title">{currentTrack.title}</span>
                <span className="player-artist">{currentTrack.artist}</span>
              </div>
            </>
          ) : (
            <div className="player-meta">
              <span className="player-title player-title--empty">No track selected</span>
              <span className="player-artist">Select a track from your library</span>
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="player-controls">
          <button className="ctrl-btn" onClick={onPrev} title="Previous">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="19,20 9,12 19,4 19,20"/>
              <rect x="4" y="4" width="3" height="16"/>
            </svg>
          </button>
          <button className="ctrl-btn ctrl-btn--play" onClick={onTogglePlay} title={isPlaying ? 'Pause' : 'Play'}>
            {isPlaying ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <rect x="5" y="3" width="5" height="18" rx="1"/>
                <rect x="14" y="3" width="5" height="18" rx="1"/>
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="6,3 20,12 6,21"/>
              </svg>
            )}
          </button>
          <button className="ctrl-btn" onClick={onNext} title="Next">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="5,4 15,12 5,20 5,4"/>
              <rect x="17" y="4" width="3" height="16"/>
            </svg>
          </button>
        </div>

        {/* Time & Volume */}
        <div className="player-extras">
          <button
            className={`eq-btn ${eqEnabled ? 'eq-btn--active' : ''}`}
            onClick={onOpenEq}
            title="Equalizer"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <line x1="4" y1="6" x2="4" y2="18"/>
              <line x1="10" y1="4" x2="10" y2="20"/>
              <line x1="16" y1="8" x2="16" y2="16"/>
              <line x1="21" y1="10" x2="21" y2="14"/>
            </svg>
          </button>
          <div className="play-mode-btns">
            <button
              className={`play-mode-btn ${playMode === 'sequential' ? 'play-mode-btn--active' : ''}`}
              onClick={() => onPlayModeChange('sequential')}
              title="List Loop"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="1 4 1 10 7 10"/>
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
              </svg>
            </button>
            <button
              className={`play-mode-btn ${playMode === 'repeat-one' ? 'play-mode-btn--active' : ''}`}
              onClick={() => onPlayModeChange('repeat-one')}
              title="Repeat One"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="1 4 1 10 7 10"/>
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
                <path d="M13 15v-4l-1.5 1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
            <button
              className={`play-mode-btn ${playMode === 'shuffle' ? 'play-mode-btn--active' : ''}`}
              onClick={() => onPlayModeChange('shuffle')}
              title="Shuffle"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="16 3 21 3 21 8"/>
                <line x1="4" y1="20" x2="21" y2="3"/>
                <polyline points="21 16 21 21 16 21"/>
                <line x1="15" y1="15" x2="21" y2="21"/>
                <line x1="4" y1="4" x2="9" y2="9"/>
              </svg>
            </button>
          </div>
          <span className="player-time mono">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>
          <div className="volume-control">
            <svg className="volume-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
              {volume > 0 && <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>}
              {volume > 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>}
            </svg>
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={volume}
              onChange={(e) => onVolumeChange(parseFloat(e.target.value))}
              className="volume-slider"
              // Drives the filled portion of the track (see range.css): without
              // it the slider gives no read of the current level.
              style={{ '--fp-range-fill': `${Math.round(volume * 100)}%` } as CSSProperties}
            />
          </div>
        </div>
      </div>
    </footer>
  );
}
