import type { PlayerState } from './state';

export function isActive(state: PlayerState): boolean {
  return state.status === 'loading' || state.status === 'playing' || state.status === 'paused';
}

export function canPause(state: PlayerState): boolean {
  return state.status === 'playing';
}

export function canResume(state: PlayerState): boolean {
  return state.status === 'paused';
}

export function progressRatio(state: PlayerState): number {
  if (state.duration <= 0) return 0;
  return Math.min(1, Math.max(0, state.position / state.duration));
}
