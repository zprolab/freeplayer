import { describe, expect, it } from 'vitest';

import { BridgeClient, FakeBridge } from '@next/bridge';
import { PlaylistStore } from '@next/domain/playlists/store';
import { makeTrack } from '@next/domain/playback/test-doubles';

function setup() {
  const fake = new FakeBridge({
    tracks: [makeTrack({ id: 1 }), makeTrack({ id: 2, title: 'Two' })],
    playlists: [{ id: 1, name: 'Mix', description: null, created_at: '', updated_at: '' }],
    playlistTracks: { 1: [1, 2] },
  });
  const client = new BridgeClient({ api: fake.api });
  return { fake, store: new PlaylistStore(client) };
}

describe('PlaylistStore', () => {
  it('loads playlists and their tracks', async () => {
    const { store } = setup();
    await store.load();
    expect(store.all.map((p) => p.name)).toEqual(['Mix']);
    expect(store.find(1)?.name).toBe('Mix');
    expect((await store.tracks(1)).map((t) => t.id)).toEqual([1, 2]);
  });

  it('creates, renames and removes playlists', async () => {
    const { store } = setup();
    await store.load();
    const id = await store.create('New mix', 'desc');
    expect(id).toBeGreaterThan(0);
    expect(store.all.some((p) => p.id === id)).toBe(true);

    await store.rename(id, 'Renamed');
    expect(store.find(id)?.name).toBe('Renamed');

    await store.remove(id);
    expect(store.find(id)).toBeNull();
  });

  it('rejects a non-numeric create result', async () => {
    const fake = new FakeBridge();
    fake.api.createPlaylist = async () => true;
    const store = new PlaylistStore(new BridgeClient({ api: fake.api }));
    await expect(store.create('x')).rejects.toThrow(/row id was expected/);
  });

  it('invalidates the track cache after membership changes', async () => {
    const { store } = setup();
    await store.load();
    await store.tracks(1);
    await store.setTracks(1, [2]);
    expect((await store.tracks(1)).map((t) => t.id)).toEqual([2]);
  });
});
