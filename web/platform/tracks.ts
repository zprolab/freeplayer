// Track mutation port for plugin runtime / metadata UI. Reads go through the
// Backbone LibraryStore; these are fire-and-forget host commands.
import { platformClient } from './client';

export const tracks = {
  update: (payload: Record<string, unknown>): Promise<unknown> => platformClient.invokeRaw('updateTrack', payload),
  remove: (id: number): Promise<unknown> => platformClient.invoke('deleteTrack', id),
  resetFromFile: (id: number): Promise<unknown> => platformClient.invokeRaw('resetTrackFromFile', id),
};
