// Playback controller: the seam between the engine (imperative audio) and the
// player store (pure state), plus native push channels (media keys, tray) and
// Now Playing reporting.
//
// Rules:
// - the UI only dispatches intents through this controller; it never touches
//   the audio element;
// - every engine event that changes visible state is translated to a store
//   event, and the store's trackId guard drops late events from old tracks;
// - a failed start is reported to the store while keeping the attempted track
//   (the engine holds that track too, so UI and audio never disagree).

import type { BridgeEventHandlers } from '@web/bridge';
import type { MediaAction, Track } from '@web/contract/models';

import type { PlayerEvent } from '../player/machine';
import type { PlayerState, PlaybackErrorCode, TrackRef } from '../player/state';
import type { Store } from '../player/store';
import type { AudioTrack, PlaybackEngine, PlaybackEvent, PlaybackFailure } from './engine';

export interface PlaybackControllerOptions {
  engine: PlaybackEngine;
  store: Store<PlayerState, PlayerEvent>;
  /** Reports play/pause to the native now-playing UI. */
  reportPlaybackState?: (isPlaying: boolean) => Promise<unknown> | void;
  /** Queue navigation, owned by the caller (the queue is a separate concern). */
  onNext?: () => void;
  onPrevious?: () => void;
  /** Subscribes to native push channels; returns the detach function. */
  subscribePush?: (handlers: BridgeEventHandlers) => () => void;
  /** Diagnostics sink for output-lost/recovered events. */
  onOutputIssue?: (kind: 'lost' | 'recovered', reason: string) => void;
}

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

function toAudioTrack(track: Track): AudioTrack {
  return {
    id: track.id,
    title: track.title,
    file_path: track.file_path,
    duration: track.duration,
    loudness_lufs: track.loudness_lufs,
    loudness_peak: track.loudness_peak,
    replaygain_gain: track.replaygain_gain,
  };
}

function errorCodeFor(failure: PlaybackFailure): PlaybackErrorCode {
  if (failure.code === 'MEDIA_ERR_SRC_NOT_SUPPORTED' || failure.code === 'MEDIA_ERR_DECODE') {
    return 'MEDIA_MISSING';
  }
  return failure.code === 'PLAY_REJECTED' ? 'PLAYBACK_FAILED' : 'UNKNOWN';
}

export class PlaybackController {
  private readonly engine: PlaybackEngine;
  private readonly store: Store<PlayerState, PlayerEvent>;
  private readonly reportPlaybackState: PlaybackControllerOptions['reportPlaybackState'];
  private readonly onNext: (() => void) | undefined;
  private readonly onPrevious: (() => void) | undefined;
  private readonly onOutputIssue: PlaybackControllerOptions['onOutputIssue'];
  private readonly unsubscribeEngine: () => void;
  private readonly unsubscribePush: () => void;
  private lastReportedPlaying: boolean | null = null;
  private disposed = false;

  constructor(options: PlaybackControllerOptions) {
    this.engine = options.engine;
    this.store = options.store;
    this.reportPlaybackState = options.reportPlaybackState;
    this.onNext = options.onNext;
    this.onPrevious = options.onPrevious;
    this.onOutputIssue = options.onOutputIssue;

    this.unsubscribeEngine = this.engine.subscribe((event) => this.handleEngineEvent(event));
    const subscribePush = options.subscribePush;
    this.unsubscribePush =
      subscribePush === undefined
        ? () => {}
        : subscribePush({
            onMediaKey: (action) => this.handleAction(action),
            onPlaybackControl: (event) => this.handleAction(event.action),
          });
  }

  /** Start a track. Resolves after the element accepted play(); failures are
   *  reported to the store (status=error) and rethrown so callers can react. */
  async play(track: Track): Promise<void> {
    this.store.dispatch({ type: 'play/requested', track: toTrackRef(track) });
    try {
      await this.engine.play(toAudioTrack(track));
    } catch (error) {
      this.store.dispatch({
        type: 'media/failed',
        trackId: track.id,
        message: error instanceof Error ? error.message : String(error),
        code: 'PLAYBACK_FAILED',
      });
      throw error;
    }
  }

  toggle(): void {
    if (this.engine.paused) this.engine.resume();
    else this.engine.pause();
  }

  pause(): void {
    this.engine.pause();
  }

  resume(): void {
    this.engine.resume();
  }

  seek(position: number): void {
    const state = this.store.getState();
    this.engine.seek(position);
    if (state.track !== null) {
      this.store.dispatch({ type: 'media/progress', trackId: state.track.id, position, duration: state.duration });
    }
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
    this.store.dispatch({ type: 'volume/changed', volume });
  }

  /** Dismiss the current failure without changing the loaded track. */
  clearError(): void {
    this.store.dispatch({ type: 'error/cleared' });
  }

  setMuted(muted: boolean): void {
    this.engine.setMuted(muted);
    this.store.dispatch({ type: 'muted/changed', muted });
  }

  /** End the open play session (used on quit/switch-to-background). */
  async closeSession(): Promise<void> {
    await this.engine.closeSessionOnUnmount();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEngine();
    this.unsubscribePush();
  }

  private handleAction(action: MediaAction | undefined): void {
    switch (action) {
      case 'playpause':
        this.toggle();
        break;
      case 'next':
        this.onNext?.();
        break;
      case 'previous':
        this.onPrevious?.();
        break;
      default:
        break;
    }
  }

  private handleEngineEvent(event: PlaybackEvent): void {
    switch (event.type) {
      case 'playing': {
        const state = this.store.getState();
        if (event.value) {
          const trackId = this.engine.trackId;
          if (trackId !== null) {
            this.store.dispatch({
              type: 'media/started',
              trackId,
              duration: this.engine.duration || state.duration,
            });
          }
          void this.report(true);
        } else {
          if (state.track !== null) {
            this.store.dispatch({ type: 'media/paused', trackId: state.track.id });
          }
          void this.report(false);
        }
        break;
      }
      case 'time': {
        const trackId = this.engine.trackId;
        if (trackId !== null) {
          this.store.dispatch({
            type: 'media/progress',
            trackId,
            position: event.position,
            duration: event.duration,
          });
        }
        break;
      }
      case 'ended': {
        const state = this.store.getState();
        if (state.track !== null) this.store.dispatch({ type: 'media/ended', trackId: state.track.id });
        void this.report(false);
        break;
      }
      case 'failed': {
        const trackId = event.failure.trackId ?? this.store.getState().track?.id ?? -1;
        this.store.dispatch({
          type: 'media/failed',
          trackId,
          message: event.failure.message || event.failure.code,
          code: errorCodeFor(event.failure),
        });
        void this.report(false);
        break;
      }
      case 'outputLost':
        this.onOutputIssue?.('lost', event.reason);
        break;
      case 'outputRecovered':
        this.onOutputIssue?.('recovered', event.reason);
        break;
      case 'duration':
      case 'element':
        break;
      default: {
        const exhaustive: never = event;
        void exhaustive;
        break;
      }
    }
  }

  private async report(isPlaying: boolean): Promise<void> {
    if (this.lastReportedPlaying === isPlaying) return;
    this.lastReportedPlaying = isPlaying;
    if (this.reportPlaybackState === undefined) return;
    try {
      await this.reportPlaybackState(isPlaying);
    } catch (error) {
      console.error('[playback] failed to report playback state', error);
    }
  }
}
