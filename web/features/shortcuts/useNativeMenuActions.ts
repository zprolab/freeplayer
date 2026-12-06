// macOS menu-bar bridge: the native menu runs JS in the page
// (`try { window.__freeplayerMenuAction('view-stats') }`, AppDelegate.swift),
// so the window slot is the actual native -> renderer channel, not an internal
// relay. It has to stay a global. Extracted verbatim from App.tsx.

import { useEffect } from 'react';
import type { Dispatch } from 'react';
import { getBackbone } from '@/app/instance';
import { VIEWS, type PlayerAction } from '@/shell/PlayerProvider';

declare global {
  interface Window {
    /** Native menu-bar actions are evaluated into the page as JS. */
    __freeplayerMenuAction?: (action: string) => void;
  }
}

export interface UseNativeMenuActionsInput {
  dispatch: Dispatch<PlayerAction>;
  togglePlayPause: () => void;
  handleNext: () => void;
  handlePrev: () => void;
}

export function useNativeMenuActions({
  dispatch, togglePlayPause, handleNext, handlePrev,
}: UseNativeMenuActionsInput): void {
  useEffect(() => {
    const actionRef: Record<string, (() => void) | undefined> = {
      playpause: togglePlayPause,
      next: handleNext,
      prev: handlePrev,
      import: () => dispatch({ type: 'SET', payload: { importModalOpen: true } }),
      'view-library': () => dispatch({ type: 'SET', payload: { view: VIEWS.LIBRARY } }),
      'view-now-playing': () => dispatch({ type: 'SET', payload: { view: VIEWS.NOW_PLAYING } }),
      'view-stats': () => dispatch({ type: 'SET', payload: { view: VIEWS.STATS } }),
      'view-plugins': () => dispatch({ type: 'SET', payload: { view: VIEWS.PLUGINS } }),
      'view-settings': () => dispatch({ type: 'SET', payload: { view: VIEWS.SETTINGS } }),
      'open-eq': () => { void getBackbone().client.invoke('openEq'); },
    };
    window.__freeplayerMenuAction = (action: string) => {
      actionRef[action]?.();
    };
    return () => { delete window.__freeplayerMenuAction; };
  }, [togglePlayPause, handleNext, handlePrev, dispatch]);
}
