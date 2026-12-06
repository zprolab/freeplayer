// Plugin platform port: plugin file/system commands and settings helper. The
// registry/runtime still consume it through this one surface.
import { platformClient } from './client';

export const plugins = {
  list: (): Promise<unknown> => platformClient.invoke('listPlugins'),
  async readFile(id: string, rel: string): Promise<{ source: string; bytes: number } | unknown> {
    const raw = await platformClient.invoke('readPluginFile', id, rel);
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') return { source: raw, bytes: new TextEncoder().encode(raw).length };
    return raw;
  },
  uninstall: (id: string): Promise<unknown> => platformClient.invoke('uninstallPlugin', id),
  openDirectory: (): Promise<unknown> => platformClient.invoke('openPluginsDir'),
};
