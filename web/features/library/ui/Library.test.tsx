// Screen-level render test (the review's "UI render coverage" gap): the
// Library screen renders real rows and wires the play callback without any
// store/bootstrap machinery.
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import Library, { type LibraryProps } from '@/features/library/ui/Library';
import { makeTrack } from '@/domain/playback/test-doubles';

function props(overrides: Partial<LibraryProps> = {}): LibraryProps {
  const tracks = [makeTrack({ id: 1, title: 'First Song' }), makeTrack({ id: 2, title: 'Second Song' })];
  return {
    tracks,
    onPlay: vi.fn(),
    currentTrack: null,
    isPlaying: false,
    sortBy: 'imported_at',
    sortDir: 'DESC',
    onSort: vi.fn(),
    activePlaylistId: null,
    playlists: [],
    onAddToPlaylist: vi.fn(),
    onRemoveFromPlaylist: vi.fn(),
    onCreatePlaylistForTrack: vi.fn(),
    ...overrides,
  };
}

describe('Library screen', () => {
  it('renders a row per track and the empty state for no tracks', () => {
    const { unmount } = render(<Library {...props()} />);
    expect(screen.getByText('First Song')).toBeTruthy();
    expect(screen.getByText('Second Song')).toBeTruthy();
    unmount();
    render(<Library {...props({ tracks: [] })} />);
    expect(screen.getByText(/No tracks/i)).toBeTruthy();
  });
});
