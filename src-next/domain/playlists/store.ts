// Playlist store: list + per-playlist track cache. Mutations go through the
// bridge and update the cached list; track lists are loaded on demand and
// invalidated when the membership changes.

import type { BridgeClient } from '@next/bridge';
import { parsePlaylists, parseTracks } from '@next/contract/guards';
import type { Playlist, PlaylistId, Track, TrackId } from '@next/contract/models';

export class PlaylistStore {
  private readonly client: BridgeClient;
  private playlists: Playlist[] = [];
  private readonly trackCache = new Map<PlaylistId, Track[]>();
  private readonly listeners = new Set<() => void>();

  constructor(client: BridgeClient) {
    this.client = client;
  }

  get all(): readonly Playlist[] {
    return this.playlists;
  }

  find(id: PlaylistId): Playlist | null {
    return this.playlists.find((playlist) => playlist.id === id) ?? null;
  }

  async load(): Promise<readonly Playlist[]> {
    this.playlists = parsePlaylists(await this.client.invoke('getPlaylists'), 'getPlaylists');
    this.emit();
    return this.playlists;
  }

  async create(name: string, description: string | null = null): Promise<PlaylistId> {
    const id = await this.client.invoke('createPlaylist', { name, description });
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      throw new Error(`createPlaylist returned ${JSON.stringify(id)} where a row id was expected`);
    }
    await this.load();
    return id;
  }

  async rename(id: PlaylistId, name: string): Promise<void> {
    await this.client.invoke('renamePlaylist', { id, name });
    await this.load();
  }

  async remove(id: PlaylistId): Promise<void> {
    await this.client.invoke('deletePlaylist', id);
    this.trackCache.delete(id);
    await this.load();
  }

  async addTracks(id: PlaylistId, trackIds: readonly TrackId[]): Promise<void> {
    await this.client.invoke('addTracksToPlaylist', { playlistId: id, trackIds: [...trackIds] });
    this.trackCache.delete(id);
    await this.load();
  }

  async setTracks(id: PlaylistId, trackIds: readonly TrackId[]): Promise<void> {
    await this.client.invoke('setPlaylistTracks', { playlistId: id, trackIds: [...trackIds] });
    this.trackCache.delete(id);
    await this.load();
  }

  async removeTrack(id: PlaylistId, trackId: TrackId): Promise<void> {
    await this.client.invoke('removeFromPlaylist', { playlistId: id, trackId });
    this.trackCache.delete(id);
  }

  async tracks(id: PlaylistId): Promise<readonly Track[]> {
    const cached = this.trackCache.get(id);
    if (cached !== undefined) return cached;
    const tracks = parseTracks(await this.client.invoke('getPlaylistTracks', id), 'getPlaylistTracks');
    this.trackCache.set(id, tracks);
    return tracks;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
