// Dynamic-volume loudness port: status/analyze are native work, not domain state.
import { platformClient } from './client';

export const loudness = {
  status: (): Promise<unknown> => platformClient.invoke('loudnessStatus'),
  analyze: (options?: unknown): Promise<unknown> => platformClient.invokeRaw('analyzeLoudness', options),
};
