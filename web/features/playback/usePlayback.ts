import { useCallback, useEffect, useRef } from 'react';
import type { Track } from '@/contract/models';
import type { TrackRef } from '@/domain/player/state';
import { usePlayer } from '@/shell/PlayerProvider';
import { getBackbone } from '@/app/instance';
import { settings } from '@/platform/settings';
import { diagnostics } from '@/platform/diagnostics';
import { reportError } from '@/platform/error-bus';
import { SETTING_KEYS as KEYS } from '@/domain/settings/model';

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

  // Play mode and the queue are owned by TransportStore (Backbone.transport):
  // `state.playMode/queue` are its snapshot, so handlers read them directly and
  // never mirror them back with a dispatch. The queue store is only seeded when
  // a caller (tests, reset) hands the hook a different list than it holds.
  const ensureQueue = (): void => {
    const stored = queueStore.snapshot.tracks;
    const same = stored.length === state.queue.length
      && stored.every((track, index) => track === state.queue[index]);
    if (!same) queueStore.setTracks(state.queue, state.queueIndex);
  };

  // The queue store can be replaced from outside playback (reset, playlist
  // switches). Adopt that list when it is not the one the store already holds;
  // the hook's own writes dispatch the same array elements, so this is a no-op
  // after play/next/prev and never resets the index mid-play.
  useEffect(() => {
    const stored = queueStore.snapshot.tracks;
    const same = stored.length === state.queue.length
      && stored.every((track, index) => track === state.queue[index]);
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

  const playTrack = useCallback(async (track: TrackRef | null | undefined): Promise<void> => {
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
        try {
          await controller.play(track as Track);
        } catch (err: unknown) {
          // The controller already recorded the failure in the player store;
          // PlayerProvider derives the error banner from it. Reporting again
          // would double the visible surface for one failed play.
          // no-report: the transport error banner owns this failure.
          console.error('Playback failed:', err);
        }
      });
    sessionTransitionRef.current = transition;
    try {
      await transition;
    } catch (err) {
      reportError(err, 'Start playback');
      console.error('Playback transition failed:', err);
    }
  }, [controller]);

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
      playTrack(track);
      return;
    }
    controller.resume();
  }, [engine, controller, state.tracks, state.currentTrack, state.playMode, playTrack]);

  const handleNext = useCallback(() => {
    const { queue: uiQueue, playMode, currentTrack } = state;
    if (!uiQueue.length) return;
    ensureQueue();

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
    playTrack(move.track);
  }, [state, engine, playTrack]);

  const handlePrev = useCallback(() => {
    const { queue: uiQueue } = state;
    if (!uiQueue.length) return;
    ensureQueue();

    const move = queueStore.previous(engine.currentTime);
    if (move.kind === 'none') return;
    if (move.kind === 'restart') {
      engine.seek(0);
      return;
    }
    playTrack(move.track);
  }, [state, engine, playTrack]);

  const handleSeek = useCallback((time: number): void => {
    controller.seek(time);
  }, [controller]);

  const handleVolumeChange = useCallback((vol: number): void => {
    // Reject junk input before it reaches the engine gain node or the DB
    // (NaN would persist String(NaN) and poison the graph gain).
    if (!Number.isFinite(vol)) return;
    const v = Math.min(Math.max(vol, 0), 1);
    controller.setVolume(v);
    dispatch({ type: 'SET_VOLUME', payload: v });
    settings.set(KEYS.volume, String(v))
      .catch(() => {});
  }, [controller, dispatch]);

  const playTrackFromList = useCallback(async (track: Track, trackList: Track[]): Promise<void> => {
    queueStore.setMode(state.playMode);
    queueStore.setTracks(trackList);
    queueStore.selectById(track.id);

    await playTrack(track);
  }, [state.playMode, playTrack]);

  // Latest playback handlers behind a ref so the event subscription below
  // registers once — the handlers are rebuilt on every state change and
  // depending on them directly would re-subscribe every second during playback.
  const playHandlersRef = useRef({ togglePlayPause, handleNext, handlePrev });
  playHandlersRef.current = { togglePlayPause, handleNext, handlePrev };

  // Native media keys are registered by the backbone's PlaybackController; the
  // UI supplies navigation until the backbone stores own the library/queue.
  useEffect(() => {
    backbone.setTransportHandlers({
      next: () => playHandlersRef.current.handleNext(),
      previous: () => playHandlersRef.current.handlePrev(),
    });
    return () => backbone.setTransportHandlers(null);
  }, [backbone]);

  // The engine replaces the <audio> element when it rebuilds a dead output
  // path; transport state itself now comes from Backbone.player (PlayerProvider
  // subscribes), so only the element identity is mirrored here.
  useEffect(() => {
    engine.bind();
    const unsubscribeEngine = engine.subscribe((event) => {
      switch (event.type) {
        case 'ended':
          playHandlersRef.current.handleNext();
          break;
        case 'failed':
          console.error('Audio error:', event.failure.code, event.failure.message || '', 'src:', event.failure.src);
          diagnostics.log('playback', 'error', `Audio error: ${JSON.stringify(event.failure)}`);
          break;
        case 'element':
          audioRef.current = event.element;
          dispatch({ type: 'SET_AUDIO_ELEMENT', payload: event.element });
          break;
        case 'outputRecovered':
          diagnostics.log('playback', 'warn',
            `Audio output recovered (${event.reason || 'unknown'})`);
          break;
        case 'outputLost':
          diagnostics.log('playback', 'error',
            `Audio output lost after repeated recovery attempts (${event.reason || 'unknown'})`);
          break;
        default:
          break;
      }
    });
    return unsubscribeEngine;
  }, [engine, dispatch, audioRef]);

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
        } catch {
          // no-report: best-effort session close during teardown.
        }
        try {
          await engine.closeSessionOnUnmount();
        } catch (err) {
          // no-report: shutdown path; nothing can render after unmount.
          console.error('Failed to end play session on unmount:', err);
        }
      })();
      engine.unbind();
    };
  }, [engine]);

  // The native shells cannot resume a Web Audio context for us (it lives in the
  // page), so they call this global after an audio-session interruption ends, a
  // wake from sleep or an output-route change. requestRecovery() resumes and,
  // only if the context stays dead, rebuilds the pipeline.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.__freeplayerAudioRecovery = (reason: string, force: boolean) => {
      engine.requestRecovery(reason || 'native', { force: force === true });
    };
    return () => {
      delete window.__freeplayerAudioRecovery;
    };
  }, [engine]);


  const clearPlaybackError = useCallback(() => {
    controller.clearError();
  }, [controller]);

  return {
    clearPlaybackError,
    playTrack,
    togglePlayPause,
    handleNext,
    handlePrev,
    handleSeek,
    handleVolumeChange,
    playTrackFromList,
  };
}
