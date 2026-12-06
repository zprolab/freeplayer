// Dynamic volume → playback. The engine holds the settings and computes the
// gain from the row; re-running on track-field changes is what applies a
// measurement that landed while the track was already playing (the row object
// is replaced by SET_TRACK_FIELDS). Extracted verbatim from App.tsx.
import { useEffect } from 'react';
import { getPlaybackEngine } from '@/app/playback-engine';
import type { Track } from '@web/contract/models';

export interface UseDynamicVolumePlaybackInput {
  enabled: boolean;
  targetDb: number;
  currentTrack: Track | null;
}

export function useDynamicVolumePlayback({
  enabled, targetDb, currentTrack,
}: UseDynamicVolumePlaybackInput): void {
  useEffect(() => {
    const engine = getPlaybackEngine();
    engine.setNormalization({ enabled, targetDb });
    engine.refreshGain(currentTrack ?? undefined);
  }, [enabled, targetDb, currentTrack]);
}
