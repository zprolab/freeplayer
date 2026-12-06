// Screen-level render test: the Statistics screen reads the typed StatsService
// and renders counters + empty tables without the real bridge.
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/app/instance', () => ({
  getBackbone: () => ({
    stats: {
      summary: vi.fn(async () => ({
        totalTracks: 3,
        totalDuration: 300,
        totalPlays: 12,
        uniqueTracks: 2,
        uniqueTracksPlayed: 2,
        totalTime: 600,
        topTracks: [],
        topArtists: [],
        dailyStats: [],
      })),
      history: vi.fn(async () => []),
    },
  }),
}));

import Stats from '@/features/library/ui/Stats';

describe('Statistics screen', () => {
  it('renders the overview counters from the stats service', async () => {
    render(<Stats />);
    expect(await screen.findByText('Total Plays')).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.getByText('Total Listening Time')).toBeTruthy();
    expect(screen.getByText('10m')).toBeTruthy();
  });
});
