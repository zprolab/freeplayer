// The one BridgeClient the app uses outside the composition root. Feature ports
// (settings, plugin platform, diagnostics) share it so a timeout configuration
// or an injected test bridge is identical everywhere.
import { BridgeClient } from '@/bridge/index';

export const platformClient = new BridgeClient({ timeoutMs: 600_000 });
