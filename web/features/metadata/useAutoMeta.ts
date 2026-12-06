import { useEffect, useRef, useState } from 'react';
import { needsMetadataFill } from '@/features/library/backfill';
import { settings } from '@/platform/settings';
import { reportError } from '@/platform/error-bus';
import { lyrics } from '@/platform/lyrics';
import { invalidateCachedCover } from '@/features/lyrics/coverCache';
import type { MetaFetchResult, MetaTrack } from '@/features/metadata/metaPersistence';

// One fetch attempt per track per app session; failures stay quiet.
// meta = { fetchLyrics, fetchCover, fetchMetadata, getBackend } from the
// plugin metadata registry. Auto-fetch is controlled per backend by the
// `plugin.<backend>.autoFetch` setting (default off); lyrics, covers and
// metadata are independent — each only runs when its own backend switch is
// on. Metadata auto-fetch only runs for tracks with unknown/missing
// title/artist/album, and dispatches SET_CURRENT_TRACK with the fetched
// fields so lists refresh.
// Dispatch guards:
//  - currentIdRef: a slow fetch from a previous track can never clobber
//    state.currentTrack after the user switched tracks.
//  - "changed" check: no pointless re-render / re-fetch when nothing was
//    actually saved.

function autoSettingOn(value: unknown): boolean {
  const s = String(value ?? '').toLowerCase();
  return s === '1' || s === '1.0' || s === 'true' || s === 'yes' || s === 'on';
}

/** `err.message || err` for the console warning, without assuming an Error. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

/** `true` when the stored lyrics reply carries non-empty content. */
function hasLyricsContent(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Boolean((value as { content?: unknown }).content);
}

/** The slice of the plugin metadata registry auto-fetch drives. */
export interface AutoMetaRegistry {
  getBackend: (kind: 'lyrics' | 'cover' | 'metadata') => Promise<string | null | undefined>;
  fetchLyrics: (track: MetaTrack) => Promise<MetaFetchResult>;
  fetchCover: (track: MetaTrack) => Promise<MetaFetchResult>;
  fetchMetadata: (track: MetaTrack) => Promise<MetaFetchResult>;
}

/** The shell action shape auto-fetch dispatches (SET_TRACK_FIELDS). */
export interface AutoMetaDispatchAction {
  type: string;
  payload?: unknown;
}

export function useAutoMeta(
  currentTrack: MetaTrack | null | undefined,
  meta: AutoMetaRegistry | null | undefined,
  dispatch: (action: AutoMetaDispatchAction) => void,
): void {
  const attempted = useRef<Set<number>>(new Set());
  const [auto, setAuto] = useState<{ lyrics: boolean; cover: boolean; metadata: boolean }>({
    lyrics: false,
    cover: false,
    metadata: false,
  });

  // Resolve per-backend auto-fetch switches; re-runs when the plugin runtime
  // (meta) appears so toggling a switch in the Plugins page takes effect on
  // the current track without a track change.
  useEffect(() => {
    const registry = meta;
    if (!registry) return;
    let cancelled = false;
    void (async () => {
      const [lyricsBackend, coverBackend, metadataBackend] = await Promise.all([
        registry.getBackend('lyrics'),
        registry.getBackend('cover'),
        registry.getBackend('metadata'),
      ]);
      const [lyricsOn, coverOn, metadataOn] = await Promise.all([
        lyricsBackend
          ? settings.get(`plugin.${lyricsBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
        coverBackend
          ? settings.get(`plugin.${coverBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
        metadataBackend
          ? settings.get(`plugin.${metadataBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
      ]);
      if (!cancelled) setAuto({ lyrics: lyricsOn, cover: coverOn, metadata: metadataOn });
    })();
    return () => { cancelled = true; };
  }, [meta]);

  useEffect(() => {
    const registry = meta;
    if (!registry) return;
    if (!currentTrack?.id) return;
    if (!auto.lyrics && !auto.cover && !auto.metadata) return;
    if (attempted.current.has(currentTrack.id)) return;
    attempted.current.add(currentTrack.id);

    const track = currentTrack;
    const trackId = currentTrack.id;
    void (async () => {
      try {
        let coverPath = track.cover_path;
        let coverSaved = false;
        let lyricsSaved = false;
        let metaSaved = false;
        let updated: Record<string, unknown> | null = null;
        if (auto.cover) {
          // cover_path set but file deleted (getCover -> null) still counts
          // as missing, per the "only fetch when missing" rule.
          const coverMissing = !track.cover_path
            || !(await lyrics.getCover(track.cover_path).catch(() => null));
          if (coverMissing) {
            const { saved, coverPath: newCoverPath } = await registry.fetchCover(track);
            if (saved && newCoverPath) {
              invalidateCachedCover(track.cover_path);
              invalidateCachedCover(newCoverPath);
              coverPath = newCoverPath;
              coverSaved = true;
            }
          }
        }
        if (auto.lyrics) {
          const lrc = await lyrics.get(trackId);
          if (!hasLyricsContent(lrc)) {
            const { saved } = await registry.fetchLyrics(track);
            if (saved) lyricsSaved = true;
          }
        }
        if (auto.metadata) {
          // Shared with the batch backfill (PluginPage) so both judge
          // "missing metadata" identically.
          if (needsMetadataFill(track)) {
            const { saved, updated: fetched } = await registry.fetchMetadata(track);
            // Held in `updated` and merged into `fields` below, which is what
            // the dispatch actually carries.
            if (saved && fetched) {
              updated = fetched;
              metaSaved = true;
            }
          }
        }
        // A cover is written to the SAME `cover-<id>.jpg` path. `coverSaved`
        // must therefore count as a change on its own, or the invalidated cache
        // has no re-render to trigger the refetch and the old art stays.
        const changed = coverSaved || coverPath !== track.cover_path || lyricsSaved || metaSaved;
        if (changed) {
          const fields: Record<string, unknown> = {};
          if (coverSaved || coverPath !== track.cover_path) {
            fields['cover_path'] = coverPath;
            if (coverSaved) fields['cover_source'] = 'plugin';
          }
          if (updated) Object.assign(fields, updated);
          // Id-matched patch (SET_TRACK_FIELDS): refreshes the current track
          // AND the lists (tracks/queue/playlistTracks), so a cover or
          // metadata fetch that finishes after the user switched tracks is
          // never lost — the DB row is updated, the UI must follow.
          dispatch({ type: 'SET_TRACK_FIELDS', payload: { id: trackId, fields } });
        }
      } catch (err) {
        reportError(err, 'Fetch metadata automatically');
        console.warn('Auto meta fetch failed:', messageOf(err) || err);
      }
    })();
  }, [currentTrack, meta, auto, dispatch]);
}
