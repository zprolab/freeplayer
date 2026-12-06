// Native HTTP port: no CORS, works on unreliable links (plugin runtimes use it).
import { platformClient } from './client';

export const http = {
  getJson: (url: string): Promise<unknown> => platformClient.invokeRaw('httpGetJson', url),
  getBase64: (url: string): Promise<unknown> => platformClient.invokeRaw('httpGetBase64', url),
};
