// Screen-level render test: the Settings page renders every section from its
// typed props. Its load effects talk to a shell that is not there in jsdom, so
// this also covers the "bridge unavailable" path failing closed.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/app/instance', () => ({
  getBackbone: () => ({ client: { invoke: vi.fn(async () => null) } }),
}));

import Settings, { type SettingsProps } from '@/features/preferences/ui/Settings';

function props(overrides: Partial<SettingsProps> = {}): SettingsProps {
  return {
    importMode: 'copy',
    onImportModeChange: vi.fn(),
    libraryDir: '/music',
    onLibraryDirChange: vi.fn(),
    defaultVolume: 0.8,
    onDefaultVolumeChange: vi.fn(),
    defaultVisualizer: 'bars',
    onDefaultVisualizerChange: vi.fn(),
    qualityTiers: [{ id: 'standard', label: 'Standard', hint: 'Fast', detail: '120 kbps analysis' }],
    onQualityChange: vi.fn(),
    onResetDatabase: vi.fn(),
    loudness: null,
    ...overrides,
  };
}

describe('Settings screen', () => {
  it('renders every section from its typed props', () => {
    render(<Settings {...props()} />);
    for (const title of [
      'Import Mode',
      'Library Directory',
      'Playback',
      'Loudness',
      'Appearance',
      'Layout',
      'About',
      'Danger Zone',
    ]) {
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    }
    expect(screen.getByText('/music')).toBeTruthy();
  });

  it('asks for confirmation before resetting the database', async () => {
    const onResetDatabase = vi.fn();
    render(<Settings {...props({ onResetDatabase })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset...' }));
    expect(screen.getByText(/cannot be undone/i)).toBeTruthy();
    // Cancel closes without touching the database.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/cannot be undone/i)).toBeNull();
    expect(onResetDatabase).not.toHaveBeenCalled();
    // The confirmed action calls the writer once (it awaits the native reset).
    fireEvent.click(screen.getByRole('button', { name: 'Reset...' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset Everything' }));
    await waitFor(() => expect(onResetDatabase).toHaveBeenCalledTimes(1));
  });
});
