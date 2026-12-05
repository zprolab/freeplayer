import { describe, expect, it } from 'vitest';

import { BridgeClient, FakeBridge } from '@next/bridge';
import { LibraryStore } from '@next/domain/library/store';
import { makeTrack } from '@next/domain/playback/test-doubles';

function setup() {
  const fake = new FakeBridge({ tracks: [makeTrack({ id: 1 }), makeTrack({ id: 2, title: 'Two' })] });
  const client = new BridgeClient({ api: fake.api });
  return { fake, store: new LibraryStore(client) };
}

describe('LibraryStore', () => {
  it('loads validated tracks and notifies subscribers', async () => {
    const { store } = setup();
    let notified = 0;
    store.subscribe(() => (notified += 1));
    const tracks = await store.load();
    expect(tracks.map((t) => t.id)).toEqual([1, 2]);
    expect(store.count).toBe(2);
    expect(store.isLoaded).toBe(true);
    expect(store.find(2)?.title).toBe('Two');
    expect(store.find(99)).toBeNull();
    expect(notified).toBe(1);
  });

  it('rejects a malformed track list loudly', async () => {
    const fake = new FakeBridge();
    const client = new BridgeClient({ api: fake.api });
    fake.api.getTracks = async () => [{ id: 'not-a-number' }];
    const store = new LibraryStore(client);
    await expect(store.load()).rejects.toThrow(/expected finite number at \.id/);
  });

  it('reloads after a delete', async () => {
    const { fake, store } = setup();
    await store.load();
    fake.removeTrack(1);
    await store.removeTrack(1);
    expect(store.all.map((t) => t.id)).toEqual([2]);
  });

  it('reloads after an update', async () => {
    const { fake, store } = setup();
    await store.load();
    fake.updateTrack(2, { title: 'Renamed' });
    await store.updateTrack({ id: 2, title: 'Renamed' });
    expect(store.find(2)?.title).toBe('Renamed');
  });
});
