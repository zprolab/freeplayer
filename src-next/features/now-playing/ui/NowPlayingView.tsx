import type { Track } from '@next/contract/models';
import type { PlayerState } from '@next/domain/player/state';
import { useCover } from '@next/features/cover/useCover';
import type { CoverLoader } from '@next/features/cover/loader';
import { formatTime } from '@next/shared/format';
import type { PlaybackRuntime } from '@next/app/runtime';

interface NowPlayingViewProps {
  currentTrack: Track | null;
  player: PlayerState;
  runtime: PlaybackRuntime;
  loader: CoverLoader;
}

function metaRows(track: Track): Array<{ label: string; value: string }> {
  return [
    { label: '专辑', value: track.album },
    { label: '年份', value: track.year === null ? '—' : String(track.year) },
    { label: '格式', value: track.file_format ?? '—' },
    { label: '码率', value: track.bitrate === null ? '—' : `${track.bitrate} kbps` },
    { label: '采样率', value: track.sample_rate === null ? '—' : `${(track.sample_rate / 1000).toFixed(1)} kHz` },
    { label: '时长', value: formatTime(track.duration) },
  ];
}

export function NowPlayingView({ currentTrack, player, runtime, loader }: NowPlayingViewProps) {
  const coverUrl = useCover(loader, currentTrack?.cover_path);
  const isPlaying = player.status === 'playing';

  return (
    <section className="now-playing-view" aria-label="正在播放">
      <div className="now-playing-view__art">
        {coverUrl !== null ? (
          <img src={coverUrl} alt={currentTrack === null ? '' : `${currentTrack.title} 封面`} />
        ) : (
          <div className="now-playing-view__placeholder" aria-hidden="true">
            {currentTrack === null ? '♪' : currentTrack.title.slice(0, 1).toUpperCase()}
          </div>
        )}
      </div>

      <div className="now-playing-view__info">
        <p className="muted small">正在播放</p>
        <h2 className="now-playing-view__title">{currentTrack?.title ?? '未在播放'}</h2>
        <p className="now-playing-view__artist muted">{currentTrack?.artist ?? '选择一首歌开始'}</p>

        <div className="now-playing-view__controls">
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

        {currentTrack !== null && (
          <dl className="meta-grid">
            {metaRows(currentTrack).map((row) => (
              <div key={row.label}>
                <dt className="muted small">{row.label}</dt>
                <dd className="ellipsis">{row.value}</dd>
              </div>
            ))}
          </dl>
        )}

        <p className="muted small">
          歌词、封面抓取与波形可视化在 Phase 3；这里先展示真实曲目信息与当前播放状态（{player.status}）。
        </p>
      </div>
    </section>
  );
}
