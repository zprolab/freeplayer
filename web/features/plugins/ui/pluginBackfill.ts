// The user-triggered backfill operation: run one kind of metadata fetch over
// the library, reporting progress through the page's setter. Kept out of the
// component because the effect wiring (state + subscription) stays there; this
// is just the operation it starts.

import { backfillMissing, isBackfillRunning, needsMetadataFill } from '@/features/library/backfill';
import * as client from '@/core/client';
import { isRecord } from './pluginPageHelpers';
import type {
  BackfillKind, BackfillProgress, BackfillTrack, PluginMetaRegistry, PluginRecord,
} from './pluginPageTypes';
import type { Track } from '@web/contract/models';

export interface PluginBackfillRequest {
  plugin: PluginRecord;
  kind: BackfillKind;
  force?: boolean;
  meta: PluginMetaRegistry | null;
  tracks?: Track[];
  setProgress: (progress: BackfillProgress | null) => void;
}

export async function runPluginBackfill({
  plugin, kind, force = false, meta, tracks, setProgress,
}: PluginBackfillRequest): Promise<void> {
  if (isBackfillRunning() || !meta) return;
  const metadata = meta;
  // Progress is keyed per plugin+kind so a plugin with several
  // capabilities (e.g. musicbrainz: cover + metadata) keeps each
  // row's progress isolated from the others.
  const key = `${plugin.id}:${kind}`;
  setProgress({ key, done: 0, total: tracks?.length || 0, ok: 0, fail: 0, noMatch: 0 });
  // Library rows are a superset of the structural track shape the provider
  // hooks accept, so the backfill can hand the same rows through.
  const backfillTracks = (tracks ?? []) as BackfillTrack[];
  await backfillMissing({
    tracks: backfillTracks,
    kind,
    force,
    fetchForTrack: (t: BackfillTrack) => (
      kind === 'lyrics' ? metadata.fetchLyrics(t)
        : kind === 'cover' ? metadata.fetchCover(t)
        : metadata.fetchMetadata(t)
    ),
    missingCheck: async (t: BackfillTrack) => {
      if (kind === 'lyrics') {
        const lrc = await client.lyrics.get(t.id).catch(() => null);
        return !isRecord(lrc) || !lrc['content'];
      }
      if (kind === 'cover') {
        if (!t.cover_path) return true;
        return !(await client.lyrics.getCover(t.cover_path).catch(() => null));
      }
      return needsMetadataFill(t);
    },
    onProgress: (prog) => setProgress({ key, ...prog }),
  });
  setProgress(null);
}
