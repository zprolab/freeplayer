// Phase-2 composition root: bootstrap the typed bridge, own the app runtime and
// the current view, and render the shell. Views stay presentational; playback
// facts come from the player store through useSyncExternalStore.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { BridgeClient } from '@next/bridge';
import type { Track } from '@next/contract/models';
import { CoverLoader } from '@next/features/cover/loader';
import { loadBootstrap, type BootstrapData } from './bootstrap';
import { PlaybackRuntime } from './runtime';
import { Shell } from './Shell';
import type { ViewId } from './views';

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

  const loaderRef = useRef<CoverLoader | null>(null);
  if (loaderRef.current === null) {
    loaderRef.current = new CoverLoader((coverPath) => client.invoke('getCover', coverPath));
  }
  const loader = loaderRef.current;

  const player = useSyncExternalStore(runtime.subscribe, runtime.getState, runtime.getState);
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [view, setView] = useState<ViewId>('library');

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

  if (load.kind === 'loading') {
    return (
      <div className="boot-screen">
        <span className="boot-screen__mark">FP</span>
        <p className="muted">正在连接 core…</p>
      </div>
    );
  }

  if (load.kind === 'error') {
    return (
      <div className="boot-screen">
        <h1>无法启动</h1>
        <pre className="panel panel--error">{load.message}</pre>
      </div>
    );
  }

  const data = load.data;
  const currentTrack: Track | null =
    player.track === null ? null : data.tracks.find((track) => track.id === player.track?.id) ?? null;

  return (
    <Shell
      view={view}
      onSelect={setView}
      data={data}
      player={player}
      currentTrack={currentTrack}
      runtime={runtime}
      loader={loader}
    />
  );
}
