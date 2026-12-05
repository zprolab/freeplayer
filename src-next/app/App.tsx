// Phase-1 shell: a real player (queue, seek, volume, media keys, auto-advance)
// running on the typed bridge + engine, against the actual core when served by
// devhost or a native host.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { BridgeClient } from '@next/bridge';
import type { Track } from '@next/contract/models';
import { formatCount, formatTime } from '@next/shared/format';
import { loadBootstrap, type BootstrapData } from './bootstrap';
import { PlaybackRuntime } from './runtime';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: BootstrapData }
  | { kind: 'error'; message: string };

export function App() {
  const clientRef = useRef<BridgeClient | null>(null);
  if (clientRef.current === null) clientRef.current = new BridgeClient();
  const client = clientRef.current;

  const runtimeRef = useRef<PlaybackRuntime | null>(null);
  if (runtimeRef.current === null) runtimeRef.current = new PlaybackRuntime(client);
  const runtime = runtimeRef.current;

  const player = useSyncExternalStore(runtime.subscribe, runtime.getState, runtime.getState);
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    const onUnload = (): void => runtime.dispose();
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [runtime]);

  useEffect(() => {
    let cancelled = false;
    if (!client.available) {
      setLoad({
        kind: 'error',
        message: 'bridge 未注入：请用 devhost 打开，或在 FreePlayer 壳内运行。',
      });
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const data = await loadBootstrap(client);
        if (cancelled) return;
        runtime.setQueue(data.tracks);
        await runtime.applyPersistedSettings();
        if (!cancelled) setLoad({ kind: 'ready', data });
      } catch (error: unknown) {
        if (!cancelled) {
          setLoad({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, runtime]);

  const data = load.kind === 'ready' ? load.data : null;
  const currentTrack: Track | null =
    data !== null && player.track !== null
      ? data.tracks.find((track) => track.id === player.track?.id) ?? null
      : null;
  const isPlaying = player.status === 'playing';
  const isBusy = player.status === 'loading';
  const progressMax = player.duration > 0 ? player.duration : currentTrack?.duration ?? 0;
  const progressValue = Math.min(player.position, progressMax);

  return (
    <div className="shell">
      <header className="shell__header">
        <div>
          <h1>FreePlayer</h1>
          <p className="muted">clean-room web · src-next · Phase 1</p>
        </div>
        <div className={`badge ${load.kind === 'error' ? 'badge--error' : ''}`}>
          {load.kind === 'loading'
            ? '连接 core…'
            : load.kind === 'error'
              ? 'bridge error'
              : `${data?.platform ?? 'shell'}${data?.setup.setup === false ? ' · 未初始化' : ''}`}
        </div>
      </header>

      {load.kind === 'error' && <pre className="panel panel--error">{load.message}</pre>}

      {data !== null && (
        <div className="columns">
          <section className="panel library">
            <div className="panel__title">
              <h2>曲库</h2>
              <span className="muted small">{formatCount(data.tracks.length, 'track')}</span>
            </div>
            {data.tracks.length === 0 ? (
              <p className="muted">库是空的。用带真实库的 devhost 启动，或先导入音乐。</p>
            ) : (
              <ul className="track-list">
                {data.tracks.slice(0, 50).map((track) => {
                  const active = player.track?.id === track.id;
                  return (
                    <li key={track.id} className={active ? 'track-list__item is-current' : 'track-list__item'}>
                      <button
                        type="button"
                        className="track-list__play"
                        aria-label={active && isPlaying ? `暂停 ${track.title}` : `播放 ${track.title}`}
                        onClick={() => (active ? runtime.toggle() : runtime.playTrack(track))}
                      >
                        {active && isPlaying ? '❚❚' : '▶'}
                      </button>
                      <span className="track-list__title">{track.title}</span>
                      <span className="muted ellipsis">{track.artist}</span>
                      <span className="track-list__time">{formatTime(track.duration)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="panel player" aria-label="播放器">
            <div className="now-playing">
              <div className="now-playing__cover" aria-hidden="true">
                {currentTrack === null ? '♪' : currentTrack.title.slice(0, 1).toUpperCase()}
              </div>
              <div className="now-playing__meta">
                <strong className="ellipsis">{currentTrack?.title ?? '未在播放'}</strong>
                <span className="muted ellipsis">{currentTrack?.artist ?? '选择一首歌开始'}</span>
              </div>
              <span className="status-pill">{player.status}</span>
            </div>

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
            <div className="progress__labels muted small">
              <span>{formatTime(progressValue)}</span>
              <span>{formatTime(progressMax)}</span>
            </div>

            <div className="controls">
              <button type="button" onClick={() => runtime.previous()} aria-label="上一首">
                ⏮
              </button>
              <button
                type="button"
                className="controls__primary"
                onClick={() => runtime.toggle()}
                disabled={currentTrack === null || (player.status === 'error' && !isBusy)}
                aria-label={isPlaying ? '暂停' : '播放'}
              >
                {isPlaying ? '❚❚' : '▶'}
              </button>
              <button type="button" onClick={() => runtime.next()} aria-label="下一首">
                ⏭
              </button>
            </div>

            <div className="volume">
              <button
                type="button"
                className="volume__mute"
                onClick={() => runtime.setMuted(!player.muted)}
                aria-label={player.muted ? '取消静音' : '静音'}
              >
                {player.muted || player.volume === 0 ? '🔇' : '🔊'}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={player.volume}
                aria-label="音量"
                onChange={(event) => runtime.setVolume(Number(event.target.value))}
              />
            </div>

            {player.error !== null && (
              <p className="banner banner--error" role="alert">
                {player.error.code}: {player.error.message}
              </p>
            )}
            <p className="muted small">
              媒体键/托盘控制已接入；seek、音量会持久化。封面/歌词/插件在 Phase 2–3。
            </p>
          </section>
        </div>
      )}

      <footer className="shell__footer muted small">
        旧 <code>src/</code> 未改动；<code>pnpm build:next</code> → <code>dist-next/</code>。
      </footer>
    </div>
  );
}
