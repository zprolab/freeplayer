// Equalizer + EQ-sheet state for the shell: loads the persisted curve once,
// applies live curve changes and opens the platform-appropriate EQ surface
// (iOS renders a sheet, everything else opens the native EQ window). Extracted
// verbatim from App.tsx.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { audioEngine } from '@/features/playback/audio';
import { parseEqState } from '@/contract/guards';
import * as client from '@/core/client';
import type { EqState } from '@web/contract/models';
import type { PlayerAction } from '@/shell/PlayerProvider';

/** Equalizer state from the bridge, tolerating a malformed payload. */
function eqStateOrNull(value: unknown): EqState | null {
  try {
    return parseEqState(value);
  } catch {
    return null;
  }
}

export interface EqualizerControls {
  /** The iOS in-page EQ sheet (the native EQ window is separate). */
  eqPanelOpen: boolean;
  setEqPanelOpen: Dispatch<SetStateAction<boolean>>;
  /** Open the surface for this platform: sheet on iOS, native window elsewhere. */
  openEq: () => void;
}

export function useEqualizer(dispatch: Dispatch<PlayerAction>): EqualizerControls {
  const [eqPanelOpen, setEqPanelOpen] = useState<boolean>(false);

  // Equalizer: init from DB once, apply live curve changes
  const eqHandlerRef = useRef<(eqState: EqState | null) => void>(() => {});
  eqHandlerRef.current = (eqState) => {
    if (!eqState) return;
    audioEngine.applyEq(eqState.gains, eqState.enabled);
    dispatch({ type: 'SET', payload: { eqEnabled: eqState.enabled } });
  };

  useEffect(() => {
    client.equalizer.getState().then((raw) => {
      const eqState = eqStateOrNull(raw);
      if (eqState) {
        audioEngine.applyEq(eqState.gains, eqState.enabled);
        dispatch({ type: 'SET', payload: { eqEnabled: eqState.enabled } });
      }
      }).catch((err: unknown) => console.warn('Failed to load EQ state:', err));
    // dispatch comes from useReducer, so its identity is stable and listing it
    // cannot retrigger the effect.
  }, [dispatch]);

  useEffect(() => {
    return client.equalizer.onChange((raw) => eqHandlerRef.current(eqStateOrNull(raw)));
  }, []);

  const openEq = useCallback(() => {
    // iOS is a single-window app: the EQ renders in a sheet instead of a native
    // window (openEq is a no-op there).
    client.shell.platform()
      .then((p) => (p === 'ios' ? setEqPanelOpen(true) : client.equalizer.open()))
      .catch(() => client.equalizer.open());
  }, []);

  return { eqPanelOpen, setEqPanelOpen, openEq };
}
