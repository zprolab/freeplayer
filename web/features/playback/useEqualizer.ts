// Equalizer + EQ-sheet state for the shell: loads the persisted curve once,
// applies live curve changes and opens the platform-appropriate EQ surface
// (iOS renders a sheet, everything else opens the native EQ window). Extracted
// verbatim from App.tsx.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { audioEngine } from '@/features/playback/audio';
import { getBackbone } from '@/app/instance';
import type { EqState } from '@web/contract/models';
import type { PlayerAction } from '@/shell/PlayerProvider';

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
    // Backbone owns the native push channel and the persisted EQ state; the
    // hook only mirrors that store into the audio graph and the UI flag.
    const eqStore = getBackbone().eq;
    eqHandlerRef.current(eqStore.snapshot);
    return eqStore.subscribe(() => eqHandlerRef.current(eqStore.snapshot));
    // dispatch comes from useReducer, so its identity is stable.
  }, [dispatch]);

  const openEq = useCallback(() => {
    // iOS is a single-window app: the EQ renders in a sheet instead of a native
    // window (openEq is a no-op there).
    getBackbone().client.invoke('getPlatform')
      .then((p) => {
        if (p === 'ios') setEqPanelOpen(true);
        else void getBackbone().client.invoke('openEq');
      })
      .catch(() => {
        void getBackbone().client.invoke('openEq');
      });
  }, []);

  return { eqPanelOpen, setEqPanelOpen, openEq };
}
