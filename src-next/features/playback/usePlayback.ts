import { useCallback, useEffect, useRef } from 'react';
import { usePlayer } from '@/shell/PlayerProvider';
import { computeNextIndex, computePrevIndex, buildShuffleOrder } from '@/features/playback/queue';
import { getPlaybackEngine } from '@/features/playback/engine';
import * as client from '@/core/client';
import { KEYS } from '@/core/settings';

// React adapter over PlaybackEngine.
//
// The hook keeps only what is genuinely UI-layer: translating React state
// (queue, play mode) into engine calls, and dispatching engine events back into
// the player reducer. The audio element, the Web Audio graph, the media events
// and all session/listening accounting live in src/player/playbackEngine.js and
// no longer depend on React — see that file for the reasoning.
export function usePlayback() {
  const { state, dispatch, audioRef } = usePlayer();
  const engine = getPlaybackEngine();

  // The player provider owns the <audio> element; hand it to the engine once.
  // In production both are process-lifetime singletons. A recovery after an
  // audio interruption replaces the element (see engine._rebuildPipeline), and
  // that event writes the replacement back into this ref — never overwrite the
  // engine's live element with a stale ref value.
  if (audioRef.current) engine.audio = audioRef.current;
  engine.bridge = typeof window !== 'undefined' ? window.freeplayer : engine.bridge;

  // Serialises session transitions: every playTrack queues behind the one
  // before it, so rapid calls each end the session the previous one left.
  const sessionTransitionRef = useRef(Promise.resolve());

  const playTrack = useCallback(async (track: any): Promise<void> => {
    const transition = sessionTransitionRef.current
      .catch(() => {})
      .then(async () => {
        // Queue index is the caller's job (handleNext/handlePrev/
        // playTrackFromList already dispatch it) — doing it here from a stale
        // closure would overwrite the index the caller just set.
        if (!track) return;
        // Publish the track BEFORE attempting to start it. PlaybackEngine.play()
        // adopts the new track (its _track/_trackId fields are assigned) before
        // it points the <audio> element at the file and awaits play(), so from
        // here on the engine holds this track. Publishing up front keeps the
        // player bar and library row aligned with what the engine actually has,
        // including when the start rejects: the old code dispatched only on
        // success, so a failed play left currentTrack showing the previous track
        // forever while the engine had already moved on. SET_CURRENT_TRACK also
        // clears a stale playback error from an earlier failure; the catch below
        // republishes the new one.
        dispatch({ type: 'SET_CURRENT_TRACK', payload: track });
        try {
          await engine.play(track);
        } catch (err: any) {
          console.error('Playback failed:', err);
          // The engine could not start this track at all (rejected play, missing
          // media). Surface it instead of leaving the transport UI in a fake
          // "playing" state; currentTrack already points at the attempted track,
          // which is the one the engine holds.
          dispatch({
            type: 'SET_PLAYBACK_ERROR',
            payload: {
              name: 'PLAYBACK_FAILED',
              message: String(err?.message || err),
              src: '',
              trackId: track?.id ?? null,
              trackTitle: track?.title ?? null,
            },
          });
          dispatch({ type: 'SET_IS_PLAYING', payload: false });
        }
      });
    sessionTransitionRef.current = transition;
    try {
      await transition;
    } catch (err) {
      console.error('Playback transition failed:', err);
    }
  }, [engine, dispatch]);

  const togglePlayPause = useCallback(() => {
    if (!engine.audio) return;
    if (!engine.paused) {
      engine.pause();
      return;
    }
    if (!engine.audio?.src) {
      // Nothing is loaded yet. `resume()` on an element with no src rejects
      // with PLAY_REJECTED, so the old code showed an error banner instead of
      // starting music. Seed the queue as well, or Next/Prev bail out and the
      // newly playing track cannot be advanced.
      const track = state.currentTrack || state.tracks[0];
      if (!track) return;
      const queue = state.tracks.length > 0 ? state.tracks : [track];
      dispatch({ type: 'SET_QUEUE', payload: queue });
      const idx = queue.findIndex((t: any) => t.id === track.id);
      dispatch({ type: 'SET_QUEUE_INDEX', payload: idx < 0 ? 0 : idx });
      if (state.playMode === 'shuffle') {
        dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: buildShuffleOrder(queue, track.id) });
      }
      playTrack(track);
      return;
    }
    engine.resume();
  }, [engine, state.tracks, state.currentTrack, state.playMode, dispatch, playTrack]);

  const handleNext = useCallback(() => {
    const { queue, queueIndex, playMode, shuffledQueue, currentTrack } = state;
    if (!queue.length) return;

    if (playMode === 'repeat-one') {
      // Replays through the engine so the loop is reported as one play per
      // loop instead of a single session that never ends.
      if (currentTrack) playTrack(currentTrack);
      else engine.seek(0);
      return;
    }

    const { nextIdx } = computeNextIndex({ queue, queueIndex, playMode, shuffledQueue });
    if (nextIdx < 0) return; // queue no longer contains the target — skip
    const nextTrack = queue[nextIdx];
    if (!nextTrack) return; // index/queue out of sync — never play undefined
    dispatch({ type: 'SET_QUEUE_INDEX', payload: nextIdx });
    playTrack(nextTrack);
  }, [state, dispatch, engine, playTrack]);

  const handlePrev = useCallback(() => {
    const { queue, queueIndex, playMode, shuffledQueue } = state;
    if (!queue.length) return;

    const { prevIdx } = computePrevIndex({
      queue, queueIndex, currentTime: engine.currentTime, playMode, shuffledQueue,
    });
    if (prevIdx === queueIndex) {
      engine.seek(0);
      return;
    }
    if (prevIdx < 0) return;
    const prevTrack = queue[prevIdx];
    if (!prevTrack) return;
    dispatch({ type: 'SET_QUEUE_INDEX', payload: prevIdx });
    playTrack(prevTrack);
  }, [state, dispatch, engine, playTrack]);

  const handleSeek = useCallback((time: number): void => {
    engine.seek(time);
    dispatch({ type: 'SET', payload: { currentTime: time } });
  }, [engine, dispatch]);

  const handleVolumeChange = useCallback((vol: number): void => {
    // Reject junk input before it reaches the engine gain node or the DB
    // (NaN would persist String(NaN) and poison the graph gain).
    if (!Number.isFinite(vol)) return;
    const v = Math.min(Math.max(vol, 0), 1);
    engine.setVolume(v);
    dispatch({ type: 'SET_VOLUME', payload: v });
    client.settings.set(KEYS.volume, String(v))
      .catch(() => {});
  }, [engine, dispatch]);

  const playTrackFromList = useCallback(async (track: any, trackList: any[]): Promise<void> => {
    dispatch({ type: 'SET_QUEUE', payload: trackList });
    const idx = trackList.findIndex((t: any) => t.id === track.id);
    dispatch({ type: 'SET_QUEUE_INDEX', payload: idx });

    if (state.playMode === 'shuffle') {
      // Seed the order with the clicked track first and everything else once
      // behind it — see buildShuffleOrder.
      dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: buildShuffleOrder(trackList, track.id) });
    }

    await playTrack(track);
  }, [dispatch, state.playMode, playTrack]);

  // Latest playback handlers behind a ref so the event subscription below
  // registers once — the handlers are rebuilt on every state change and
  // depending on them directly would re-subscribe every second during playback.
  const playHandlersRef = useRef({ togglePlayPause, handleNext, handlePrev });
  playHandlersRef.current = { togglePlayPause, handleNext, handlePrev };

  // Engine → reducer bridge.
  useEffect(() => {
    engine.bind();
    const unsubscribe = engine.subscribe((type, payload) => {
      switch (type) {
        case 'timeupdate':
          dispatch({ type: 'SET', payload: { currentTime: payload } });
          break;
        case 'durationchange':
          dispatch({ type: 'SET', payload: { duration: payload } });
          break;
        case 'playing':
          dispatch({ type: 'SET_IS_PLAYING', payload: payload });
          break;
        case 'ended':
          playHandlersRef.current.handleNext();
          break;
        case 'error':
          console.error('Audio error:', payload.name, payload.message || '', 'src:', payload.src);
          client.diagnostics.log('playback', 'error', `Audio error: ${JSON.stringify(payload)}`);
          // Decode failures / missing files used to stop at the console: the
          // reducer stayed in "playing" and the progress bar kept moving. Now
          // the error reaches the UI and playback state stops.
          dispatch({
            type: 'SET_PLAYBACK_ERROR',
            payload: {
              name: payload.name || 'PLAYBACK_ERROR',
              message: payload.message || '',
              src: payload.src || '',
              trackId: payload.trackId ?? null,
              trackTitle: payload.trackTitle ?? null,
            },
          });
          dispatch({ type: 'SET_IS_PLAYING', payload: false });
          break;
        case 'mediastate':
          client.diagnostics.log('playback', 'info', `Media event ${payload.type}: ${JSON.stringify(payload)}`);
          break;
        case 'audioelement':
          // The engine replaced the element while recovering the output path.
          // Both the ref and the reducer carry it: the visualiser receives it as
          // a prop and must stop observing the dead element.
          audioRef.current = payload;
          dispatch({ type: 'SET_AUDIO_ELEMENT', payload });
          break;
        case 'outputRecovered':
          client.diagnostics.log('playback', 'warn',
            `Audio output recovered (${payload?.reason || 'unknown'})`);
          break;
        case 'outputLost':
          client.diagnostics.log('playback', 'error',
            `Audio output lost after repeated recovery attempts (${payload?.reason || 'unknown'})`);
          break;
        default:
          break;
      }
    });
    return unsubscribe;
  }, [engine, dispatch]);

  // Volume is applied by the engine (element volume + graph gain node).
  useEffect(() => {
    engine.setVolume(state.volume);
  }, [state.volume, engine]);

  // Unmount: report the open session, then let go of the listeners. The engine
  // itself survives a remount (StrictMode/HMR), so playback is not interrupted
  // and the audio graph is not torn down.
  useEffect(() => {
    return () => {
      (async () => {
        try {
          await sessionTransitionRef.current;
        } catch {}
        try {
          await engine.closeSessionOnUnmount();
        } catch (err) {
          console.error('Failed to end play session on unmount:', err);
        }
      })();
      engine.unbind();
    };
  }, [engine]);

  // Push playback state to the main process for the tray menu. The native side
  // only reads isPlaying, so re-sending on track change carries no information.
  useEffect(() => {
      // The client rejects when there is no bridge; this is fire-and-forget.
      client.playback.sendState(state.isPlaying).catch(() => {});
  }, [state.isPlaying]);

  // The native shells cannot resume a Web Audio context for us (it lives in the
  // page), so they call this global after an audio-session interruption ends, a
  // wake from sleep or an output-route change. requestRecovery() resumes and,
  // only if the context stays dead, rebuilds the pipeline.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    (window as any).__freeplayerAudioRecovery = (reason: string, force: boolean) => {
      engine.requestRecovery(reason || 'native', { force: force === true });
    };
    return () => {
      if ((window as any).__freeplayerAudioRecovery) delete (window as any).__freeplayerAudioRecovery;
    };
  }, [engine]);

  // System media keys — one global handler, dispatching through the ref so the
  // latest handlers are used. Unmount re-registers a no-op rather than leaving a
  // stale handler dispatching into unmounted state.
  useEffect(() => {
    const handler = (action: string): void => {
      const h = playHandlersRef.current;
      switch (action) {
        case 'playpause': h.togglePlayPause(); break;
        case 'next': h.handleNext(); break;
        case 'previous': h.handlePrev(); break;
      }
    };
    client.playback.onMediaKey(handler);
    return () => {
      client.playback.onMediaKey(() => {});
    };
  }, []);

  return {
    playTrack,
    togglePlayPause,
    handleNext,
    handlePrev,
    handleSeek,
    handleVolumeChange,
    playTrackFromList,
  };
}
