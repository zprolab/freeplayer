// Diagnostics port: native log sink + the log-file commands the plugin page
// exposes. Uses the typed bridge methods from the contract.
import { platformClient } from './client';

export const diagnostics = {
  log: (pluginId: string, level: string, message: string): Promise<unknown> =>
    platformClient.invoke('logDiagnostic', pluginId, level, message),
  enable: (enabled: boolean): Promise<unknown> => platformClient.invoke('setDiagnosticsEnabled', !!enabled),
  path: (): Promise<unknown> => platformClient.invoke('getDiagnosticsPath'),
  clear: (): Promise<unknown> => platformClient.invoke('clearDiagnostics'),
};
