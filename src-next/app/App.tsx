// Phase-0 shell: proves the typed bridge, guards, player machine and styles
// work against a real core (devhost) before any feature UI is built.

import { useEffect, useMemo, useReducer, useState } from 'react';

import { BridgeClient } from '@next/bridge';
import type { Track } from '@next/contract/models';
import { playerReducer } from '@next/domain/player/machine';
import { progressRatio } from '@next/domain/player/selectors';
import { initialPlayerState, type TrackRef } from '@next/domain/player/state';
import { formatCount, formatTime } from '@next/shared/format';
import { loadBootstrap, type BootstrapData } from './bootstrap';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: BootstrapData }
  | { kind: 'error'; message: string };

function toTrackRef(track: Track): TrackRef {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    file_path: track.file_path,
    cover_path: track.cover_path,
  };
}

export function App() {
  const client = useMemo(() => new BridgeClient(), []);
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [player, dispatch] = useReducer(playerReducer, initialPlayerState);

  useEffect(() => {
    let cancelled = false;
    if (!client.available) {
      setLoad({
        kind: 'error',
        message: 'bridge 未注入：请用 devhost 打开，或在 FreePlayer 壳内运行（pnpm devhost）。',
      });
      return () => {
        cancelled = true;
      };
    }
    loadBootstrap(client).then(
      (data) => {
        if (!cancelled) setLoad({ kind: 'ready', data });
      },
      (error: unknown) => {
        if (!cancelled) {
          setLoad({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client]);

  const data = load.kind === 'ready' ? load.data : null;
  const firstTrack = data?.tracks[0];
  const current = player.track;

  return (
    <div className="shell">
      <header className="shell__header">
        <div>
          <h1>FreePlayer · clean-room web</h1>
          <p className="muted">src-next/ · Phase 0 骨架（旧 src/ 未改动）</p>
        </div>
        <div className={`badge ${load.kind === 'error' ? 'badge--error' : ''}`}>
          {load.kind === 'loading' ? '连接 core…' : load.kind === 'ready' ? 'bridge ready' : 'bridge error'}
        </div>
      </header>

      {load.kind === 'error' && <pre className="panel panel--error">{load.message}</pre>}

      {data !== null && (
        <>
          <section className="panel stats">
            <div>
              <span className="label">platform</span>
              <strong>{data.platform}</strong>
            </div>
            <div>
              <span className="label">setup</span>
              <strong>{data.setup.setup ? '已完成' : '未完成'}</strong>
            </div>
            <div>
              <span className="label">library</span>
              <strong className="ellipsis">{data.setup.libraryDir ?? '—'}</strong>
            </div>
            <div>
              <span className="label">tracks</span>
              <strong>{formatCount(data.tracks.length, 'track')}</strong>
            </div>
            <div>
              <span className="label">playlists</span>
              <strong>{formatCount(data.playlists.length, 'playlist')}</strong>
            </div>
          </section>

          <div className="columns">
            <section className="panel">
              <h2>曲库（前 20 首）</h2>
              {data.tracks.length === 0 ? (
                <p className="muted">库是空的。用真实库启动 devhost，或先导入。</p>
              ) : (
                <ul className="track-list">
                  {data.tracks.slice(0, 20).map((track) => (
                    <li key={track.id} className={current?.id === track.id ? 'track-list__item is-current' : 'track-list__item'}>
                      <button
                        type="button"
                        className="track-list__play"
                        onClick={() => dispatch({ type: 'play/requested', track: toTrackRef(track) })}
                      >
                        ▶
                      </button>
                      <span className="track-list__title">{track.title}</span>
                      <span className="muted">{track.artist}</span>
                      <span className="track-list__time">{formatTime(track.duration)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="panel">
              <h2>player machine</h2>
              <dl className="state">
                <div>
                  <dt>status</dt>
                  <dd>{player.status}</dd>
                </div>
                <div>
                  <dt>track</dt>
                  <dd className="ellipsis">{current ? `${current.title} — ${current.artist}` : '—'}</dd>
                </div>
                <div>
                  <dt>position</dt>
                  <dd>
                    {formatTime(player.position)} / {formatTime(player.duration)}
                  </dd>
                </div>
                <div>
                  <dt>error</dt>
                  <dd>{player.error ? `${player.error.code}: ${player.error.message}` : '—'}</dd>
                </div>
              </dl>
              <div className="ratio" aria-hidden="true">
                <div className="ratio__fill" style={{ width: `${progressRatio(player) * 100}%` }} />
              </div>
              <div className="controls">
                <button
                  type="button"
                  disabled={firstTrack === undefined}
                  onClick={() => firstTrack && dispatch({ type: 'play/requested', track: toTrackRef(firstTrack) })}
                >
                  play/requested
                </button>
                <button
                  type="button"
                  disabled={current === null}
                  onClick={() => current && dispatch({ type: 'media/started', trackId: current.id, duration: current.duration })}
                >
                  media/started
                </button>
                <button
                  type="button"
                  disabled={current === null}
                  onClick={() => current && dispatch({ type: 'media/failed', trackId: current.id, message: 'simulated decode error' })}
                >
                  media/failed
                </button>
                <button type="button" onClick={() => dispatch({ type: 'pause/requested' })}>
                  pause
                </button>
                <button type="button" onClick={() => dispatch({ type: 'playback/reset' })}>
                  reset
                </button>
              </div>
              <p className="muted small">
                这里暂时只驱动状态机，不连音频；Phase 2 会把 engine 接进来。注意 media/failed 之后 track 仍保持一致。
              </p>
            </section>
          </div>
        </>
      )}

      <footer className="shell__footer muted small">
        新树：contract / bridge / domain / app；旧的 src/ 仍在，构建互不影响（pnpm build:next → dist-next/）。
      </footer>
    </div>
  );
}
