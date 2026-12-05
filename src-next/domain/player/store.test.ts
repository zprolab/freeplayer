import { describe, expect, it, vi } from 'vitest';

import { playerReducer } from '@next/domain/player/machine';
import { createStore } from '@next/domain/player/store';
import { initialPlayerState, type TrackRef } from '@next/domain/player/state';

const track: TrackRef = { id: 1, title: 'Song', artist: 'A', album: 'B', duration: 10, file_path: '/x' };

describe('store', () => {
  it('notifies subscribers once per effective dispatch', () => {
    const store = createStore(playerReducer, initialPlayerState);
    const listener = vi.fn();
    store.subscribe(listener);

    store.dispatch({ type: 'play/requested', track });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe('loading');

    // A no-op transition (reducer returns the same object) must not notify.
    store.dispatch({ type: 'resume/requested' });
    expect(listener).toHaveBeenCalledTimes(1);

    store.dispatch({ type: 'playback/reset' });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getState().track).toBeNull();
  });

  it('unsubscribes cleanly', () => {
    const store = createStore(playerReducer, initialPlayerState);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.dispatch({ type: 'play/requested', track });
    expect(listener).not.toHaveBeenCalled();
  });

  it('passes previous state to listeners and tolerates unsubscribe during notify', () => {
    const store = createStore(playerReducer, initialPlayerState);
    const seen: string[] = [];
    const first = () => {
      seen.push('first');
      unsubscribeFirst();
    };
    const unsubscribeFirst = store.subscribe(first);
    store.subscribe(() => seen.push('second'));
    store.dispatch({ type: 'play/requested', track });
    expect(seen).toEqual(['first', 'second']);
  });
});
