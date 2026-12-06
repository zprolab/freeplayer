import { useCallback, useEffect, useRef } from 'react';
import { usePlayer } from '@/shell/PlayerProvider';
import { getBackbone } from '@/app/instance';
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
  const backbone = getBackbone();
  const { engine, controller } = backbone;
  const queueStore = backbone.queue;

  // The reducer's playMode is UI state; the queue store is the navigation
  // authority, so keep it in sync (entering shuffle seeds the order there).
  useEffect(() => {
    queueStore.setMode(state.playMode);
  }, [queueStore, state.playMode]);

  // Handlers run from native callbacks (media keys, tray) that can fire before
  // React has committed a state update, so they adopt the reducer's queue
  // explicitly instead of relying on an effect having run.
  const syncQueueFromState = (): void => {
    queueStore.setMode(state.playMode);
    const stored = queueStore.snapshot.tracks;
    const same = stored.length === state.queue.length
      && stored.every((track: any, index: number) => track === state.queue[index]);
    if (!same) queueStore.setTracks(state.queue, state.queueIndex);
  };

  // The reducer can replace the queue from outside playback (reset, playlist
  // switches). Adopt that list when it is not the one the store already holds;
  // the hook's own writes dispatch the same array elements, so this is a no-op
  // after play/next/prev and never resets the index mid-play.
  useEffect(() => {
    const stored = queueStore.snapshot.tracks;
    const same = stored.length === state.queue.length
      && stored.every((track: any, index: number) => track === state.queue[index]);
    if (!same) queueStore.setTracks(state.queue, state.queueIndex);
  }, [queueStore, state.queue, state.queueIndex]);

  // The player provider owns the <audio> element; hand it to the engine once.
  // In production both are process-lifetime singletons. A recovery after an
  // audio interruption replaces the element (see engine._rebuildPipeline), and
  // that event writes the replacement back into this ref — never overwrite the
  // engine's live element with a stale ref value.
  if (audioRef.current) engine.audio = audioRef.current;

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
          await controller.play(track as Parameters<typeof controller.play>[0]);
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
  }, [controller, dispatch]);

  const togglePlayPause = useCallback(() => {
    if (!engine.audio) return;
    if (!engine.paused) {
      controller.pause();
      return;
    }
    if (!engine.audio?.src) {
      // Nothing is loaded yet. `resume()` on an element with no src rejects
      // with PLAY_REJECTED, so the old code showed an error banner instead of
      // starting music. Seed the queue as well, or Next/Prev bail out and the
      // newly playing track cannot be advanced.
      const track = state.currentTrack || state.tracks[0];
      if (!track) return;
      const seed = state.tracks.length > 0 ? state.tracks : [track];
      queueStore.setMode(state.playMode);
      queueStore.setTracks(seed);
      queueStore.selectById(track.id);
      dispatch({ type: 'SET_QUEUE', payload: seed });
      dispatch({ type: 'SET_QUEUE_INDEX', payload: queueStore.snapshot.index });
      dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: queueStore.snapshot.shuffled });
      playTrack(track);
      return;
    }
    controller.resume();
  }, [engine, controller, state.tracks, state.currentTrack, state.playMode, dispatch, playTrack]);

  const handleNext = useCallback(() => {
    const { queue: uiQueue, playMode, currentTrack } = state;
    if (!uiQueue.length) return;
    syncQueueFromState();

    if (playMode === 'repeat-one') {
      // Replays through the engine so the loop is reported as one play per
      // loop instead of a single session that never ends.
      if (currentTrack) playTrack(currentTrack);
      else engine.seek(0);
      return;
    }

    const move = queueStore.advance();
    if (move.kind === 'none') return;
    if (move.kind === 'restart') {
      playTrack(state.currentTrack);
      return;
    }
    dispatch({ type: 'SET_QUEUE_INDEX', payload: move.index });
    dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: queueStore.snapshot.shuffled });
    playTrack(move.track);
  }, [state, dispatch, engine, playTrack]);

  const handlePrev = useCallback(() => {
    const { queue: uiQueue } = state;
    if (!uiQueue.length) return;
    syncQueueFromState();

    const move = queueStore.previous(engine.currentTime);
    if (move.kind === 'none') return;
    if (move.kind === 'restart') {
      engine.seek(0);
      return;
    }
    dispatch({ type: 'SET_QUEUE_INDEX', payload: move.index });
    dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: queueStore.snapshot.shuffled });
    playTrack(move.track);
  }, [state, dispatch, engine, playTrack]);

  const handleSeek = useCallback((time: number): void => {
    controller.seek(time);
    dispatch({ type: 'SET', payload: { currentTime: time } });
  }, [controller, dispatch]);

  const handleVolumeChange = useCallback((vol: number): void => {
    // Reject junk input before it reaches the engine gain node or the DB
    // (NaN would persist String(NaN) and poison the graph gain).
    if (!Number.isFinite(vol)) return;
    const v = Math.min(Math.max(vol, 0), 1);
    controller.setVolume(v);
    dispatch({ type: 'SET_VOLUME', payload: v });
    client.settings.set(KEYS.volume, String(v))
      .catch(() => {});
  }, [controller, dispatch]);

  const playTrackFromList = useCallback(async (track: any, trackList: any[]): Promise<void> => {
    queueStore.setMode(state.playMode);
    queueStore.setTracks(trackList);
    queueStore.selectById(track.id);
    dispatch({ type: 'SET_QUEUE', payload: trackList });
    dispatch({ type: 'SET_QUEUE_INDEX', payload: queueStore.snapshot.index });
    dispatch({ type: 'SET_SHUFFLED_QUEUE', payload: queueStore.snapshot.shuffled });

    await playTrack(track);
  }, [dispatch, state.playMode, playTrack]);

  // Latest playback handlers behind a ref so the event subscription below
  // registers once — the handlers are rebuilt on every state change and
  // depending on them directly would re-subscribe every second during playback.
  const playHandlersRef = useRef({ togglePlayPause, handleNext, handlePrev });
  playHandlersRef.current = { togglePlayPause, handleNext, handlePrev };

  // Transport state → reducer bridge. The Backbone player store is the
  // authority (PlaybackController translates engine events into it); the
  // reducer is the mirror the legacy UI still reads. Engine events that are not
  // transport state keep direct handlers.
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    engine.bind();
    const unsubscribeEngine = engine.subscribe((event) => {
      switch (event.type) {
        case 'ended':
          playHandlersRef.current.handleNext();
          break;
        case 'failed':
          console.error('Audio error:', event.failure.code, event.failure.message || '', 'src:', event.failure.src);
          client.diagnostics.log('playback', 'error', `Audio error: ${JSON.stringify(event.failure)}`);
          break;
        case 'element':
          // The engine replaced the element while recovering the output path.
          // Both the ref and the reducer carry it: the visualiser receives it as
          // a prop and must stop observing the dead element.
          audioRef.current = event.element;
          dispatch({ type: 'SET_AUDIO_ELEMENT', payload: event.element });
          break;
        case 'outputRecovered':
          client.diagnostics.log('playback', 'warn',
            `Audio output recovered (${event.reason || 'unknown'})`);
          break;
        case 'outputLost':
          client.diagnostics.log('playback', 'error',
            `Audio output lost after repeated recovery attempts (${event.reason || 'unknown'})`);
          break;
        default:
          break;
      }
    });

    const unsubscribePlayer = backbone.player.subscribe((player) => {
      dispatch({ type: 'SET_IS_PLAYING', payload: player.status === 'playing' });
      dispatch({ type: 'SET', payload: { currentTime: player.position, duration: player.duration } });
      if (player.track !== null) {
        // The store keeps a TrackRef (small); the UI shows the full row.
        const full = stateRef.current.tracks.find((track: { id: number }) => track.id === player.track?.id) ?? player.track;
        dispatch({ type: 'SET_CURRENT_TRACK', payload: full });
      }
      if (player.error !== null) {
        dispatch({
          type: 'SET_PLAYBACK_ERROR',
          payload: {
            name: player.error.code,
            message: player.error.message,
            src: '',
            trackId: player.error.trackId,
            trackTitle: player.track?.title ?? null,
          },
        });
      } else {
        dispatch({ type: 'SET_PLAYBACK_ERROR', payload: null });
      }
    });

    return () => {
      unsubscribeEngine();
      unsubscribePlayer();
    };
  }, [backbone, engine, dispatch, audioRef]);

  // Volume is applied by the engine (element volume + graph gain node).
  useEffect(() => {
    controller.setVolume(state.volume);
  }, [state.volume, controller]);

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
