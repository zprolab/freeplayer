// Library platform port for non-React consumers (the sort/fetch helper). UI
// screens read the Backbone LibraryStore; this port is for the few host
// commands that are not state (dialog, setup, import scan).
import { platformClient } from './client';
import type { SetupState } from '@web/contract/models';

export const library = {
  tracks: (params?: { search?: string; sortBy?: string; sortDir?: string }): Promise<unknown> =>
    platformClient.invokeRaw('getTracks', params),
  track: (id: number): Promise<unknown> => platformClient.invokeRaw('getTrack', id),
  count: (): Promise<unknown> => platformClient.invoke('getTrackCount'),
  isSetup: (): Promise<SetupState> => platformClient.invoke('isSetup'),
  selectDirectory: (): Promise<unknown> => platformClient.invoke('selectLibraryDir'),
  importDialog: (): Promise<unknown> => platformClient.invokeRaw('importDialog'),
  reset: (): Promise<unknown> => platformClient.invoke('resetDatabase'),
};
