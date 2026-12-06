import { describe, expect, it } from 'vitest';
import { initialSessionState, sessionReducer } from '@web/domain/session/store';

describe('session store', () => {
  it('owns UI state only (transport facts are not here)', () => {
    for (const key of ['queue', 'queueIndex', 'shuffledQueue', 'playMode', 'currentTrack', 'isPlaying']) {
      expect(initialSessionState).not.toHaveProperty(key);
    }
    expect(initialSessionState.view).toBe('library');
    expect(initialSessionState.sidebarCollapsed).toBe(false);
  });

  it('SET merges partial UI state and ignores non-object payloads', () => {
    const next = sessionReducer(initialSessionState, { type: 'SET', payload: { searchQuery: 'miles' } });
    expect(next.searchQuery).toBe('miles');
    expect(sessionReducer(initialSessionState, { type: 'SET', payload: 'nope' })).toBe(initialSessionState);
  });

  it('SET_VOLUME accepts numbers only', () => {
    expect(sessionReducer(initialSessionState, { type: 'SET_VOLUME', payload: 0.4 }).volume).toBe(0.4);
    expect(sessionReducer(initialSessionState, { type: 'SET_VOLUME', payload: 'loud' })).toBe(initialSessionState);
  });
});
