// Library store: the single owner of the track list. Loads through the bridge,
// validates rows with the contract guards, and notifies subscribers. UI code
// reads `all`/`find`; mutations that change the library reload it.

import type { BridgeClient } from '@web/bridge';
import { parseTracks } from '@web/contract/guards';
import type { Track, TrackId, TrackUpdate } from '@web/contract/models';

export class LibraryStore {
  private readonly client: BridgeClient;
  private tracks: Track[] = [];
  /** Full rows by id; query/filtered loads never remove an entry, so the
   *  current track can always be resolved to the row the library actually has
   *  (P1-3: a filtered search result used to truncate it). */
  private readonly byId = new Map<TrackId, Track>();
  private loaded = false;
  private readonly listeners = new Set<() => void>();

  constructor(client: BridgeClient) {
    this.client = client;
  }

  get all(): readonly Track[] {
    return this.tracks;
  }

  get count(): number {
    return this.tracks.length;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  find(id: TrackId): Track | null {
    return this.byId.get(id) ?? this.tracks.find((track) => track.id === id) ?? null;
  }

  getById(id: TrackId): Track | null {
    return this.byId.get(id) ?? null;
  }

  async load(params?: { search?: string; sort?: string; [key: string]: unknown }): Promise<readonly Track[]> {
    const tracks = parseTracks(
      params === undefined ? await this.client.invoke('getTracks') : await this.client.invoke('getTracks', params),
      'getTracks',
    );
    // A full load replaces the index; a filtered/sorted query only merges the
    // rows it returned, so previously loaded rows stay addressable by id.
    const filtered = params !== undefined && typeof params.search === 'string' && params.search !== '';
    if (!filtered) this.byId.clear();
    for (const track of tracks) this.byId.set(track.id, track);
    this.tracks = tracks;
    this.loaded = true;
    this.emit();
    return tracks;
  }

  async removeTrack(id: TrackId): Promise<void> {
    await this.client.invoke('deleteTrack', id);
    await this.load();
  }

  async updateTrack(patch: TrackUpdate & Record<string, unknown>): Promise<void> {
    await this.client.invoke('updateTrack', patch);
    await this.load();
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
