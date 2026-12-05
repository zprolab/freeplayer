import { describe, expect, it } from 'vitest';

import { BridgeClient, FakeBridge } from '@next/bridge';
import { StatsService } from '@next/domain/stats/service';

describe('StatsService', () => {
  it('normalizes missing counters to zero', async () => {
    const fake = new FakeBridge();
    fake.api.getStats = async () => ({ trackCount: 5 });
    const service = new StatsService(new BridgeClient({ api: fake.api }));
    expect(await service.summary()).toMatchObject({ trackCount: 5, playlistCount: 0, playCount: 0 });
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
