import { describe, expect, it } from 'vitest';

import {
  BridgeContractError,
  parseEqState,
  parsePlaylists,
  parseSetupState,
  parseTrack,
  parseTracks,
} from '@next/contract/guards';

const row = {
  id: 7,
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  track_number: 1,
  disc_number: null,
  genre: null,
  year: 2001,
  duration: 12.5,
  file_path: '/music/song.flac',
  file_name: 'song.flac',
  file_size: 100,
  file_format: 'flac',
  bitrate: 900,
  sample_rate: 44100,
  channels: 2,
  cover_path: null,
  replaygain_gain: 0,
  replaygain_peak: 0,
  loudness_lufs: null,
  loudness_peak: null,
  loudness_failed: 0,
  loudness_measured_at: null,
  meta_source: null,
  cover_source: null,
  lyrics_source: null,
  lrc_path: null,
  imported_at: '2026-01-01 00:00:00',
  updated_at: '2026-01-01 00:00:00',
};

describe('contract guards', () => {
  it('parses a full track row and ignores unknown extra columns', () => {
    const track = parseTrack({ ...row, future_column: 'ignored' });
    expect(track.id).toBe(7);
    expect(track.file_path).toBe('/music/song.flac');
    expect(track.duration).toBe(12.5);
    expect('future_column' in track).toBe(false);
  });

  it('fails loudly on a wrong-typed required field', () => {
    expect(() => parseTrack({ ...row, title: 42 })).toThrow(BridgeContractError);
    expect(() => parseTrack({ ...row, file_path: null })).toThrow(/expected string at \.file_path/);
  });

  it('requires an array for list methods', () => {
    expect(() => parseTracks({ rows: [] })).toThrow(/expected an array/);
    expect(parseTracks([])).toEqual([]);
  });

  it('parses setup, playlists and eq payloads', () => {
    expect(parseSetupState({ setup: true, libraryDir: '/lib' })).toEqual({ setup: true, libraryDir: '/lib' });
    expect(parsePlaylists([{ id: 1, name: 'Mix', description: null, created_at: '', updated_at: '' }])[0]?.name).toBe('Mix');
    expect(parseEqState({ enabled: true, gains: [0, 1.5, -2], preset: 'flat' })).toEqual({
      enabled: true,
      gains: [0, 1.5, -2],
      preset: 'flat',
    });
    expect(parseEqState(null)).toBeNull();
  });
});
