import { useCallback, useEffect, useRef, useState } from 'react';
import { usePlayer } from '@/shell/PlayerProvider';
import { settings } from '@/platform/settings';
import { reportError } from '@/platform/error-bus';
import { loudness } from '@/platform/loudness';
import { SETTING_KEYS as KEYS, parseBoolSetting as asBool, boolToStored } from '@/domain/settings/model';
import {
  DEFAULT_TARGET_DB, clampTargetDb, parseTargetDb, measuredPercent,
  normalizeLoudnessStatus,
} from '@/features/playback/loudness';
import { runLoudnessSweep, type LoudnessRow } from '@/features/playback/loudnessSweep';

// Dynamic volume: settings, coverage status and the background measurement
// sweep, as one hook the shell can pass around.
//
// The hook owns no audio: the playback engine reads the same settings through
// setNormalization() and computes the per-track gain. This is the settings and
// measurement half (what is the target, which tracks are measured), and the
// engine is the playback half (apply it).
//
// The sweep runs:
//   * once when the feature is enabled and something is unmeasured;
//   * after an import, so new tracks are measured without user action;
//   * when the user presses "Analyze now" (which also retries files an older
//     build could not decode).
// Each run is a sequence of native batches (see loudnessSweep.js); the counter
// it reports drives the Settings page progress line and the rows it returns are
// patched into the library so Now Playing can show the measurement immediately.

export function useDynamicVolume() {
  const { state, dispatch } = usePlayer();
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [targetDb, setTargetDb] = useState(DEFAULT_TARGET_DB);
  const [status, setStatus] = useState(() => normalizeLoudnessStatus(null));
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const runningRef = useRef(false);
  // Mirrors `enabled` for callbacks that must not depend on the render they
  // were created in (an import finishing mid-scan must not start one for a
  // feature the user just disabled). Written in an effect, not during render.
  const enabledRef = useRef(false);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  // The track that is playing right now, if any. A batch asks the shell to
  // measure it first, so the level is normalized on the first play instead of
  // when the id-ordered sweep eventually reaches that row. A ref (not a
  // dependency) keeps a track change from restarting the sweep.
  const currentTrackIdRef = useRef<number | null>(null);
  useEffect(() => {
    currentTrackIdRef.current = state.currentTrack?.id ?? null;
  }, [state.currentTrack]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    (async () => {
      const [enabledRaw, targetRaw, statusRaw] = await Promise.all([
        settings.get(KEYS.dynamicVolume).catch(() => null),
        settings.get(KEYS.dynamicVolumeTarget).catch(() => null),
        loudness.status().catch(() => null),
      ]);
      if (cancelled || !mountedRef.current) return;
      setEnabled(asBool(enabledRaw));
      setTargetDb(parseTargetDb(targetRaw));
      if (statusRaw && typeof statusRaw === 'object') {
        setStatus(normalizeLoudnessStatus(statusRaw));
      }
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  // A measurement is an edit to the row the library, the queue and Now Playing
  // all render from; SET_TRACK_FIELDS is what keeps those copies in sync.
  const applyRows = useCallback((rows: LoudnessRow[]) => {
    for (const row of rows) {
      dispatch({
        type: 'SET_TRACK_FIELDS',
        payload: {
          id: row.id,
          fields: { loudness_lufs: row.loudness_lufs, loudness_peak: row.loudness_peak },
        },
      });
    }
  }, [dispatch]);

  const scan = useCallback(async ({ retryFailed = false }: { retryFailed?: boolean } = {}): Promise<void> => {
    if (runningRef.current) return;
    runningRef.current = true;
    setAnalyzing(true);
    setError(null);
    try {
      const finalStatus = await runLoudnessSweep({
        analyze: (params) => {
          const priority = currentTrackIdRef.current;
          return loudness.analyze(
            typeof priority === 'number' && Number.isInteger(priority) && priority > 0
              ? { ...params, trackId: priority }
              : params,
          );
        },
        retryFailed,
        isCancelled: () => !mountedRef.current,
        onProgress: (next) => { if (mountedRef.current) setStatus(next); },
        onRows: (rows) => { if (mountedRef.current) applyRows(rows); },
      });
      if (mountedRef.current) setStatus(finalStatus);
    } catch (err) {
      reportError(err, 'Analyze loudness', { method: 'analyzeLoudness' });
      console.warn('Loudness analysis failed:', err);
      if (mountedRef.current) setError('Could not analyze track loudness.');
    } finally {
      runningRef.current = false;
      if (mountedRef.current) setAnalyzing(false);
    }
  }, [applyRows]);

  // Enabling the feature covers the existing library without another click.
  // The status is read once when the sweep starts; later batches report their
  // own counters, so re-running on every `status` change would start a race
  // with the sweep already in flight.
  useEffect(() => {
    if (!loaded || !enabled) return;
    if (status.pending > 0) scan();
  }, [loaded, enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  const changeEnabled = useCallback(async (next: boolean): Promise<void> => {
    const on = !!next;
    setEnabled(on);
    setError(null);
    try {
      const saved = await settings.set(KEYS.dynamicVolume, boolToStored(on));
      if (saved === false) throw new Error('native rejected the setting');
    } catch (err) {
      reportError(err, 'Save dynamic volume', { method: 'setSetting' });
      console.warn('Failed to save dynamic volume setting:', err);
      setEnabled(!on);
      setError('Could not save this setting — the change was not applied.');
    }
  }, []);

  const changeTarget = useCallback(async (value: unknown): Promise<void> => {
    const next = clampTargetDb(value);
    setTargetDb(next);
    try {
      const saved = await settings.set(KEYS.dynamicVolumeTarget, String(next));
      if (saved === false) throw new Error('native rejected the setting');
      setError(null);
    } catch (err) {
      reportError(err, 'Save loudness target', { method: 'setSetting' });
      console.warn('Failed to save loudness target:', err);
      setError('Could not save the target level.');
    }
  }, []);

  /** Explicit user action: also retry files an earlier build could not decode. */
  const scanNow = useCallback(() => scan({ retryFailed: true }), [scan]);

  /** Called after an import: measure the new rows, but do not retry failures. */
  const onTracksImported = useCallback(() => {
    if (!enabledRef.current) return;
    scan({ retryFailed: false });
  }, [scan]);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await loudness.status();
      if (mountedRef.current && next && typeof next === 'object') {
        setStatus(normalizeLoudnessStatus(next));
      }
    } catch {
      // no-report: a failed counter read is retried on the next sweep.
      // A failed counter read is not worth an error banner; the next sweep or
      // Settings visit retries it.
    }
  }, []);

  return {
    loaded,
    enabled,
    targetDb,
    status,
    percent: measuredPercent(status),
    analyzing,
    error,
    changeEnabled,
    changeTarget,
    scanNow,
    onTracksImported,
    refreshStatus,
  };
}
