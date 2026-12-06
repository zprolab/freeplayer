// Lyrics/cover port. The native LRC reply is an object ({content, path}) for
// getLrc even though the compatibility type said string|null, so these stay
// raw until the contract manifest covers getLrc.
import { platformClient } from './client';

export const lyrics = {
  get: (trackId: number): Promise<unknown> => platformClient.invokeRaw('getLrc', trackId),
  set: (data: unknown): Promise<unknown> => platformClient.invokeRaw('setLrc', data),
  save: (trackId: number, content: string): Promise<unknown> => platformClient.invoke('saveLrcContent', trackId, content),
  upload: (trackId: number): Promise<unknown> => platformClient.invoke('uploadLrc', trackId),
  remove: (trackId: number): Promise<unknown> => platformClient.invoke('removeLrc', trackId),
  getCover: (coverPath: string): Promise<unknown> => platformClient.invoke('getCover', coverPath),
  saveCover: (trackId: number, base64: string): Promise<unknown> => platformClient.invoke('saveCover', trackId, base64),
};
