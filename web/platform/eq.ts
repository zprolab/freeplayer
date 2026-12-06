// Equalizer port for the standalone EQ window (it has no Backbone container).
// The window uses the same platform client/hub as the main window, so only
// platform code touches `window.freeplayer`.
import type { EqState } from '@web/contract/models';
import { platformClient } from './client';

export const eq = {
  getState: (): Promise<EqState | null> => platformClient.invoke('getEqState'),
  set: (state: EqState): Promise<unknown> =>
    platformClient.invoke('setEq', { gains: state.gains, enabled: state.enabled, preset: state.preset }),
  subscribe: (callback: (state: EqState | null) => void): (() => void) =>
    platformClient.subscribe({ onEqChange: callback }),
};
