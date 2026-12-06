// Global keyboard shortcuts: Space toggles playback, V cycles the visualizer
// (Shift+V steps through the modes). The overlay/dialog guard and the
// focus-target guard live here so they cannot drift apart; extracted verbatim
// from App.tsx.
import { useEffect } from 'react';
import type { Dispatch } from 'react';
import { isOverlayOpen } from '@/ui/overlay-stack';
import type { PlayerAction } from '@/shell/PlayerProvider';

export interface UseGlobalShortcutsInput {
  dispatch: Dispatch<PlayerAction>;
  togglePlayPause: () => void;
  /** Current visualizer mode, the base for the V / Shift+V cycle. */
  visualizerMode: string;
  /** The shell owns dialogs (import/playlist) and the EQ sheet. */
  dialogOpen: boolean;
}

export function useGlobalShortcuts({
  dispatch, togglePlayPause, visualizerMode, dialogOpen,
}: UseGlobalShortcutsInput): void {
  useEffect(() => {
    const MODES = ['waveform', 'spectrogram', 'off'];
    const onKey = (e: KeyboardEvent) => {
      // A dialog owns the keyboard while it is open. Focus usually sits inside
      // it (the Modal traps it), but the shortcut listener is on window, so
      // Space/V would otherwise toggle playback BEHIND the dialog.
      if (dialogOpen || isOverlayOpen()) return;
      // Don't hijack keys aimed at a control: Space on a focused SELECT opens
      // the dropdown (and used to also toggle playback), on a BUTTON it
      // activates the button. Editable content is excluded too.
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON'
          || target.isContentEditable) return;
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if (e.key === 'v' || e.key === 'V') {
        const prev = visualizerMode;
        if (e.shiftKey) {
          const idx = MODES.indexOf(prev);
          dispatch({ type: 'SET', payload: { visualizerMode: MODES[(idx + 1) % MODES.length] } });
        } else {
          dispatch({ type: 'SET', payload: { visualizerMode: prev === 'off' ? 'waveform' : 'off' } });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dispatch, togglePlayPause, visualizerMode, dialogOpen]);
}
