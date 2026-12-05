// Boot sequence: read platform/setup/library once, through guards. Called by
// the shell at startup; everything else subscribes to stores/events.

import type { BridgeClient } from '@next/bridge';
import { parsePlatform, parsePlaylists, parseSetupState, parseTracks } from '@next/contract/guards';
import type { Playlist, PlatformId, SetupState, Track } from '@next/contract/models';

export interface BootstrapData {
  platform: PlatformId;
  setup: SetupState;
  tracks: Track[];
  playlists: Playlist[];
}

export async function loadBootstrap(client: BridgeClient): Promise<BootstrapData> {
  const platform = parsePlatform(await client.invoke('getPlatform'), 'getPlatform');
  const setup = parseSetupState(await client.invoke('isSetup'), 'isSetup');
  const tracks = parseTracks(await client.invoke('getTracks'), 'getTracks');
  const playlists = parsePlaylists(await client.invoke('getPlaylists'), 'getPlaylists');
  return { platform, setup, tracks, playlists };
}
