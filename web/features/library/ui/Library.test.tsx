// Screen-level render test (the review's "UI render coverage" gap): the
// Library screen renders real rows and wires the play callback without any
// store/bootstrap machinery.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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

describe('Library screen accessibility', () => {
  it('exposes sortable headers with aria-sort and keyboard activation', () => {
    const onSort = vi.fn();
    render(<Library {...props({ onSort, sortBy: 'title', sortDir: 'ASC' })} />);
    const titleHeader = screen.getByRole('columnheader', { name: /Title/ });
    expect(titleHeader.getAttribute('aria-sort')).toBe('ascending');
    fireEvent.keyDown(titleHeader, { key: 'Enter' });
    expect(onSort).toHaveBeenCalledWith('title');
  });

  it('plays a row from the keyboard', () => {
    const onPlay = vi.fn();
    render(<Library {...props({ onPlay })} />);
    const row = screen.getByText('First Song').closest('tr');
    expect(row).toBeTruthy();
    fireEvent.keyDown(row as HTMLTableRowElement, { key: 'Enter' });
    expect(onPlay).toHaveBeenCalled();
  });
});
