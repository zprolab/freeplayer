import { describe, it, expect, vi } from 'vitest';
import { createMetadataRegistry } from '../../web/plugins/metadataRegistry';

function makeRegistry(plugins) {
  return {
    getPlugins: () => plugins,
    getPlugin: (id) => plugins.find((p) => p.id === id) || null,
    invokeHook: vi.fn(async (_pluginId: string, _hook: string, _payload: unknown): Promise<unknown> => null),
    logOp: vi.fn(),
  };
}

function plugin(id, provides, granted = ['metadata:write']) {
  return { id, status: 'enabled', perms: { granted }, manifest: { provides } };
}

describe('createMetadataRegistry', () => {
  it('defaults to lrclib-lyrics and itunes-cover backends', () => {
    const reg = createMetadataRegistry({
      registry: makeRegistry([plugin('lrclib-lyrics', { lyrics: true }), plugin('itunes-cover', { cover: true })]),
      getSetting: vi.fn(async () => null),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn(),
    });
    return Promise.all([reg.fetchLyrics({ id: 1, title: 'S' }), reg.fetchCover({ id: 2, title: 'S' })])
      .then(() => {
        expect(reg.getProviders('lyrics')).toEqual(['lrclib-lyrics']);
        expect(reg.getProviders('cover')).toEqual(['itunes-cover']);
      });
  });
  it('uses the configured backend', async () => {
    const getSetting = vi.fn(async (k) => k === 'meta.lyricsBackend' ? 'netease' : 'lrclib-lyrics');
    const registry = makeRegistry([
      plugin('lrclib-lyrics', { lyrics: true }),
      plugin('netease', { lyrics: true }),
    ]);
    const reg = createMetadataRegistry({ registry, getSetting, saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('lrc-content');
    const res = await reg.fetchLyrics({ id: 5, title: 'Sun' });
    expect(registry.invokeHook).toHaveBeenCalledWith('netease', 'fetchLyrics', { id: 5, title: 'Sun' });
    expect(res).toEqual({ saved: true, content: 'lrc-content' });
  });
  it('refuses to save when the backend lacks the metadata:write grant', async () => {
    const registry = makeRegistry([
      plugin('lrclib-lyrics', { lyrics: true }, ['http']),
    ]);
    const saveLyrics = vi.fn();
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('[00:01.00]hi');
    const res = await reg.fetchLyrics({ id: 5, title: 'Sun' });
    expect(res).toEqual({ saved: false, reason: 'no-write-permission' });
    expect(saveLyrics).not.toHaveBeenCalled();
  });
  it('does not save when the backend is not an enabled provider', async () => {
    const reg = createMetadataRegistry({
      registry: makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]),
      getSetting: vi.fn(async () => 'some-other-plugin'),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn(),
    });
    expect(await reg.fetchLyrics({ id: 1, title: 'S' })).toEqual({ saved: false, reason: 'no-plugin' });
  });
  it('reports no-plugin when the cover backend is not an enabled provider', async () => {
    const reg = createMetadataRegistry({
      registry: makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]),
      getSetting: vi.fn(async () => 'some-other-plugin'),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn(),
    });
    expect(await reg.fetchCover({ id: 1, title: 'S' })).toEqual({ saved: false, reason: 'no-plugin' });
  });
  it('rejects empty or non-string lyrics', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]);
    const saveLyrics = vi.fn();
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    for (const bad of [null, '', '   ', 42]) {
      registry.invokeHook.mockResolvedValue(bad);
      const res = await reg.fetchLyrics({ id: 1, title: 'S' });
      expect(res).toEqual({ saved: false, reason: 'not-found' });
      expect(saveLyrics).not.toHaveBeenCalled();
    }
  });
  it('rejects invalid base64 covers', async () => {
    const registry = makeRegistry([plugin('itunes-cover', { cover: true })]);
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('not-base64!!!');
    expect(await reg.fetchCover({ id: 1, title: 'S' })).toEqual({ saved: false, reason: 'not-found' });
  });
  it('persists through saveLyrics/saveCover and returns saved', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]);
    const saveLyrics = vi.fn(async () => ({ success: true }));
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('[00:01.00]hi');
    const res = await reg.fetchLyrics({ id: 7, title: 'S' });
    expect(saveLyrics).toHaveBeenCalledWith(7, '[00:01.00]hi');
    expect(res.saved).toBe(true);
  });
  it('audits fetchLyrics validity and saveLyrics result', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]);
    const saveLyrics = vi.fn(async () => ({ success: true }));
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('[00:01.00]hi');
    await reg.fetchLyrics({ id: 7, title: 'S' });
    expect(registry.logOp).toHaveBeenCalledWith('lrclib-lyrics', 'fetchLyrics', 7, true);
    expect(registry.logOp).toHaveBeenCalledWith('lrclib-lyrics', 'saveLyrics', 7, true);
  });
  it('audits an invalid fetch as failed without saving', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]);
    const saveLyrics = vi.fn();
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue(null);
    expect(await reg.fetchLyrics({ id: 7, title: 'S' })).toEqual({ saved: false, reason: 'not-found' });
    expect(registry.logOp).toHaveBeenCalledWith('lrclib-lyrics', 'fetchLyrics', 7, false);
    expect(saveLyrics).not.toHaveBeenCalled();
  });
  it('reports plugin-error when invokeHook rejects', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true }), plugin('itunes-cover', { cover: true })]);
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockRejectedValue(new Error('timeout'));
    expect(await reg.fetchLyrics({ id: 7, title: 'S' })).toEqual({ saved: false, reason: 'plugin-error' });
    expect(await reg.fetchCover({ id: 7, title: 'S' })).toEqual({ saved: false, reason: 'plugin-error' });
    expect(registry.logOp).toHaveBeenCalledWith('lrclib-lyrics', 'fetchLyrics', 7, false);
    expect(registry.logOp).toHaveBeenCalledWith('itunes-cover', 'fetchCover', 7, false);
  });
  it('rejects oversized lyrics and covers as too-large without saving', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true }), plugin('itunes-cover', { cover: true })]);
    const saveLyrics = vi.fn();
    const saveCover = vi.fn();
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover, updateTrack: vi.fn() });
    // 600KB of lyrics (cap is 512KB)
    registry.invokeHook.mockResolvedValue('[00:01.00]' + 'x'.repeat(600 * 1024));
    expect(await reg.fetchLyrics({ id: 1, title: 'S' })).toEqual({ saved: false, reason: 'too-large' });
    expect(saveLyrics).not.toHaveBeenCalled();
    // ~7M chars of base64 (cap is ~6.7M)
    registry.invokeHook.mockResolvedValue('A'.repeat(6_700_001));
    expect(await reg.fetchCover({ id: 2, title: 'S' })).toEqual({ saved: false, reason: 'too-large' });
    expect(saveCover).not.toHaveBeenCalled();
  });
  it('audits a failed save as failed', async () => {
    const registry = makeRegistry([plugin('lrclib-lyrics', { lyrics: true })]);
    const saveLyrics = vi.fn(async () => ({ success: false }));
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics, saveCover: vi.fn(), updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('[00:01.00]hi');
    expect(await reg.fetchLyrics({ id: 7, title: 'S' })).toEqual({ saved: false, content: '[00:01.00]hi' });
    expect(registry.logOp).toHaveBeenCalledWith('lrclib-lyrics', 'saveLyrics', 7, false);
  });
  it('audits cover fetch and save with the cover backend id', async () => {
    const registry = makeRegistry([plugin('itunes-cover', { cover: true })]);
    const saveCover = vi.fn(async () => ({ success: true, coverPath: '/x.jpg' }));
    const reg = createMetadataRegistry({ registry, getSetting: vi.fn(async () => null), saveLyrics: vi.fn(), saveCover, updateTrack: vi.fn() });
    registry.invokeHook.mockResolvedValue('aGVsbG8gd29ybGQgd29ybGQ=');
    const res = await reg.fetchCover({ id: 3, title: 'S' });
    expect(res.saved).toBe(true);
    expect(registry.logOp).toHaveBeenCalledWith('itunes-cover', 'fetchCover', 3, true);
    expect(registry.logOp).toHaveBeenCalledWith('itunes-cover', 'saveCover', 3, true);
  });
  it('fetchMetadata: updates only differing whitelisted fields', async () => {
    const registry = makeRegistry([
      plugin('musicbrainz-meta', { metadata: true }),
    ]);
    const updateTrack = vi.fn(async () => true);
    const reg = createMetadataRegistry({
      registry,
      getSetting: vi.fn(async (k) => k === 'meta.metadataBackend' ? 'musicbrainz-meta' : null),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack,
    });
    registry.invokeHook.mockResolvedValue({
      title: 'Better Title', artist: 'A B', album: null, genre: 'Rock', year: 2020, track_number: 'bad', evil: 'x',
    });
    const track = { id: 7, title: 'Old Title', artist: 'A B', album: 'X' };
    const res = await reg.fetchMetadata(track);
    expect(res.saved).toBe(true);
    // The provenance stamp rides along with the write, so the row records that
    // these fields came from an online backend rather than the audio file.
    expect(updateTrack).toHaveBeenCalledWith(7, {
      title: 'Better Title', genre: 'Rock', year: 2020, meta_source: 'plugin',
    });
    expect(res.updated).toEqual({
      title: 'Better Title', genre: 'Rock', year: 2020, meta_source: 'plugin',
    });
  });
  it('fetchMetadata: refuses without the metadata:write grant', async () => {
    const registry = makeRegistry([
      plugin('musicbrainz-meta', { metadata: true }, ['http']),
    ]);
    const updateTrack = vi.fn();
    const reg = createMetadataRegistry({
      registry, getSetting: vi.fn(async () => null),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack,
    });
    registry.invokeHook.mockResolvedValue({ title: 'X' });
    expect(await reg.fetchMetadata({ id: 1, title: 'Y' })).toEqual({ saved: false, reason: 'no-write-permission' });
    expect(updateTrack).not.toHaveBeenCalled();
  });
  it('fetchMetadata: not-found when nothing differs or result is empty', async () => {
    const registry = makeRegistry([plugin('musicbrainz-meta', { metadata: true })]);
    const updateTrack = vi.fn();
    const reg = createMetadataRegistry({
      registry, getSetting: vi.fn(async () => null),
      saveLyrics: vi.fn(), saveCover: vi.fn(), updateTrack,
    });
    registry.invokeHook.mockResolvedValue({ title: 'Same', artist: 'Same' });
    const res = await reg.fetchMetadata({ id: 1, title: 'Same', artist: 'Same' });
    expect(res).toEqual({ saved: false, reason: 'not-found' });
    expect(updateTrack).not.toHaveBeenCalled();
  });
});

// Hook payloads cross into plugin code (and, for worker plugins, through
// postMessage): the raw track row's file paths / lrc paths / DOM references
// must not be part of the provider contract. The same sanitized projection the
// plugin player api uses is what providers receive.
describe('provider hook payload projection', () => {
  it('passes only public track metadata to fetchLyrics/fetchCover/fetchMetadata', async () => {
    const registry = makeRegistry([
      plugin('lrclib-lyrics', { lyrics: true }),
      plugin('itunes-cover', { cover: true }),
      plugin('musicbrainz-meta', { metadata: true }),
    ]);
    const reg = createMetadataRegistry({
      registry,
      getSetting: vi.fn(async () => null),
      saveLyrics: vi.fn(async () => ({ success: true })),
      saveCover: vi.fn(async () => ({ success: true })),
      updateTrack: vi.fn(async () => true),
    });
    const rawTrack = {
      id: 7, title: 'Song', artist: 'A', album: 'B', duration: 200, year: 1999,
      genre: 'Rock', track_number: 3,
      file_path: '/secret/song.mp3', cover_path: '/secret/cover.jpg',
      audioElement: { tagName: 'AUDIO' }, playlists: [{ id: 1 }],
    };
    const expected = {
      id: 7, title: 'Song', artist: 'A', album: 'B', duration: 200, year: 1999,
      genre: 'Rock', track_number: 3,
    };
    registry.invokeHook.mockResolvedValueOnce('[00:01.00]hi');
    await reg.fetchLyrics(rawTrack);
    registry.invokeHook.mockResolvedValueOnce('aGVsbG8gd29ybGQgd29ybGQ=');
    await reg.fetchCover(rawTrack);
    registry.invokeHook.mockResolvedValueOnce({ title: 'Better Title' });
    await reg.fetchMetadata(rawTrack);

    expect(registry.invokeHook).toHaveBeenNthCalledWith(1, 'lrclib-lyrics', 'fetchLyrics', expected);
    expect(registry.invokeHook).toHaveBeenNthCalledWith(2, 'itunes-cover', 'fetchCover', expected);
    expect(registry.invokeHook).toHaveBeenNthCalledWith(3, 'musicbrainz-meta', 'fetchMetadata', expected);
    for (const call of registry.invokeHook.mock.calls) {
      const payload = call[2];
      for (const key of ['file_path', 'cover_path', 'audioElement', 'playlists']) {
        expect(payload).not.toHaveProperty(key);
      }
      expect(() => structuredClone(payload)).not.toThrow();
    }
  });
});
