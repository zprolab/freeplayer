import { describe, it, expect, vi } from 'vitest';
import { activate } from '../../src-next/legacy/plugins/builtin/extended-stats/main.js';
import { sanitizeViews } from '../../src-next/legacy/plugins/statsViews.js';

describe('Extended Stats builtin', () => {
  it('publishes a valid, unique view schema', async () => {
    const hooks = activate({ stats: { query: vi.fn() } });
    const views = await hooks.getViews();
    expect(views.map((v) => v.id)).toEqual([
      'top_tracks', 'top_artists', 'history', 'tracks', 'playlists',
    ]);
    expect(sanitizeViews(views)).toHaveLength(views.length);
    expect(views.find((v) => v.id === 'top_tracks').metric).toBe(true);
  });

  it('queries through api.stats and tolerates a missing payload', async () => {
    const query = vi.fn(async () => ({ rows: [], total: 0 }));
    const hooks = activate({ stats: { query } });
    await hooks.query();
    expect(query).toHaveBeenCalledWith({});
    await hooks.query({ view: 'tracks', limit: 50 });
    expect(query).toHaveBeenLastCalledWith({ view: 'tracks', limit: 50 });
  });
});
