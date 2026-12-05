import { useEffect, useRef, useState } from 'react';
import { needsMetadataFill } from '@/features/library/backfill.js';
import * as client from '@/core/client';
import { invalidateCachedCover } from '@/features/lyrics/coverCache';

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

export function useAutoMeta(
  currentTrack: any,
  meta: any,
  dispatch: (action: { type: string; payload?: any }) => void,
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
    let cancelled = false;
    (async () => {
      if (!meta) return;
      const [lyricsBackend, coverBackend, metadataBackend] = await Promise.all([
        meta.getBackend('lyrics'),
        meta.getBackend('cover'),
        meta.getBackend('metadata'),
      ]);
      const [lyricsOn, coverOn, metadataOn] = await Promise.all([
        lyricsBackend
          ? client.settings.get(`plugin.${lyricsBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
        coverBackend
          ? client.settings.get(`plugin.${coverBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
        metadataBackend
          ? client.settings.get(`plugin.${metadataBackend}.autoFetch`).then(autoSettingOn).catch(() => false)
          : Promise.resolve(false),
      ]);
      if (!cancelled) setAuto({ lyrics: lyricsOn, cover: coverOn, metadata: metadataOn });
    })();
    return () => { cancelled = true; };
  }, [meta]);

  useEffect(() => {
    if (!meta) return;
    if (!currentTrack?.id) return;
    if (!auto.lyrics && !auto.cover && !auto.metadata) return;
    if (attempted.current.has(currentTrack.id)) return;
    attempted.current.add(currentTrack.id);

    const track = currentTrack;
    (async () => {
      try {
        let coverPath = track.cover_path;
        let coverSaved = false;
        let lyricsSaved = false;
        let metaSaved = false;
        let updated: any = null;
        if (auto.cover) {
          // cover_path set but file deleted (getCover -> null) still counts
          // as missing, per the "only fetch when missing" rule.
          const coverMissing = !track.cover_path
            || !(await client.lyrics.getCover(track.cover_path).catch(() => null));
          if (coverMissing) {
            const { saved, coverPath: newCoverPath } = await meta.fetchCover(track);
            if (saved && newCoverPath) {
              invalidateCachedCover(track.cover_path);
              invalidateCachedCover(newCoverPath);
              coverPath = newCoverPath;
              coverSaved = true;
            }
          }
        }
        if (auto.lyrics) {
          const lrc: any = await client.lyrics.get(track.id);
          if (!lrc || !lrc.content) {
            const { saved } = await meta.fetchLyrics(track);
            if (saved) lyricsSaved = true;
          }
        }
        if (auto.metadata) {
          // Shared with the batch backfill (PluginPage) so both judge
          // "missing metadata" identically.
          if (needsMetadataFill(track)) {
            const { saved, updated: fetched } = await meta.fetchMetadata(track);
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
          const fields: Record<string, any> = {};
          if (coverSaved || coverPath !== track.cover_path) {
            fields.cover_path = coverPath;
            if (coverSaved) fields.cover_source = 'plugin';
          }
          if (updated) Object.assign(fields, updated);
          // Id-matched patch (SET_TRACK_FIELDS): refreshes the current track
          // AND the lists (tracks/queue/playlistTracks), so a cover or
          // metadata fetch that finishes after the user switched tracks is
          // never lost — the DB row is updated, the UI must follow.
          dispatch({ type: 'SET_TRACK_FIELDS', payload: { id: track.id, fields } });
        }
      } catch (err: any) {
        console.warn('Auto meta fetch failed:', err.message || err);
      }
    })();
  }, [currentTrack, meta, auto, dispatch]);
}
