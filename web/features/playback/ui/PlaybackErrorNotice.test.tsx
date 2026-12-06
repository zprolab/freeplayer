// Screen-level render test for the transport failure banner: it must name the
// track/reason and be dismissible.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import PlaybackErrorNotice from '@/features/playback/ui/PlaybackErrorNotice';

describe('PlaybackErrorNotice', () => {
  it('renders nothing without an error', () => {
    const { container } = render(<PlaybackErrorNotice error={null} onDismiss={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('names the failed track and dismisses', () => {
    const onDismiss = vi.fn();
    render(<PlaybackErrorNotice error={{ name: 'PLAYBACK_FAILED', message: 'no codec', trackTitle: 'Song' }} onDismiss={onDismiss} />);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Song')).toBeTruthy();
    expect(screen.getByText('PLAYBACK_FAILED: no codec')).toBeTruthy();
    fireEvent.click(screen.getByText('Dismiss'));
    expect(onDismiss).toHaveBeenCalled();
  });
});
