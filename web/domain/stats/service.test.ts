import { describe, expect, it } from 'vitest';

import { BridgeClient, FakeBridge } from '@web/bridge';
import { StatsService } from '@web/domain/stats/service';

describe('StatsService', () => {
  it('parses the native stats shape and defaults missing rows/counters to zero', async () => {
    const fake = new FakeBridge();
    fake.api.getStats = async () => ({ totalTracks: 5, totalPlays: 9, uniqueTracks: 4, uniqueTracksPlayed: 4, totalTime: 12.5 });
    const service = new StatsService(new BridgeClient({ api: fake.api }));
    expect(await service.summary()).toMatchObject({
      totalTracks: 5,
      totalPlays: 9,
      uniqueTracks: 4,
      uniqueTracksPlayed: 4,
      totalTime: 12.5,
      topTracks: [],
      topArtists: [],
      dailyStats: [],
    });
  });

  it('rejects non-object stats replies', async () => {
    const fake = new FakeBridge();
    fake.api.getStats = async () => null;
    const service = new StatsService(new BridgeClient({ api: fake.api }));
    await expect(service.summary()).rejects.toThrow(/expected an object/);
  });

  it('returns an empty history for a malformed reply', async () => {
    const fake = new FakeBridge();
    fake.api.getPlayHistory = async () => null;
    const service = new StatsService(new BridgeClient({ api: fake.api }));
    expect(await service.history()).toEqual([]);
  });
});
