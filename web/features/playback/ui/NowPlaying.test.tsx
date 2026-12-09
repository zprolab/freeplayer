// Screen-level render test: the Now Playing screen shows the current track's
// identity and lets the queue drive playback without the real bridge.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/app/instance', () => ({
  getBackbone: () => ({ client: { invoke: vi.fn(async () => null) } }),
}));

vi.mock('@/platform/lyrics', () => ({
  lyrics: {
    get: vi.fn(async () => null),
    upload: vi.fn(async () => null),
    remove: vi.fn(async () => null),
  },
}));

import NowPlaying, { type NowPlayingProps, type NowPlayingTrack } from '@/features/playback/ui/NowPlaying';
import { makeTrack } from '@/domain/playback/test-doubles';

function track(id: number, title: string): NowPlayingTrack {
  return { ...makeTrack({ id, title, artist: 'Nova' }) };
}

function props(overrides: Partial<NowPlayingProps> = {}): NowPlayingProps {
  const current = track(7, 'Night Drive');
  return {
    currentTrack: current,
    isPlaying: false,
    currentTime: 0,
    duration: current.duration,
    onSeek: vi.fn(),
    onTogglePlay: vi.fn(),
    onNext: vi.fn(),
    onPrev: vi.fn(),
    queue: [current],
    queueIndex: 0,
    onPlayFromQueue: vi.fn(),
    audioElement: null,
    visualizerMode: 'bars',
    onVisualizerModeChange: vi.fn(),
    ...overrides,
  };
}

describe('Now Playing screen', () => {
  it('renders the empty state without a track', () => {
    render(<NowPlaying {...props({ currentTrack: null })} />);
    expect(screen.getByText('Nothing playing')).toBeTruthy();
  });

  it('renders the track heading and plays a queue row', () => {
    const current = track(7, 'Night Drive');
    const next = track(8, 'Second Wind');
    const onPlayFromQueue = vi.fn();
    render(<NowPlaying {...props({
      currentTrack: current,
      queue: [current, next],
      onPlayFromQueue,
    })} />);

    expect(screen.getByRole('heading', { level: 2, name: 'Night Drive' })).toBeTruthy();
    expect(screen.getAllByText('Nova').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText('Queue'));
    fireEvent.click(screen.getByText('Second Wind'));
    expect(onPlayFromQueue).toHaveBeenCalledWith(next, [current, next]);
  });
});
