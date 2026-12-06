import { useState, useEffect, useCallback, Fragment } from 'react';
import type { Track } from '@/contract/models';
import WaveformVisualizer from '@/features/playback/ui/WaveformVisualizer';
import LyricsDisplay from '@/features/lyrics/ui/LyricsDisplay';
import ImmersiveMode from '@/features/playback/ui/ImmersiveMode';
import CoverArt from '@/features/playback/ui/CoverArt';
import { formatTime } from '@/utils/format';
import { useCoverArt } from '@/features/lyrics/useCoverArt';
import { invalidateCachedCover } from '@/features/lyrics/coverCache';
import { sourceLabel, sourceKind } from '@/features/metadata/provenance';
import {
  DEFAULT_TARGET_DB, gainForTrack, formatGainDb, formatLufs, hasLoudnessMeasurement,
  type GainSettings,
} from '@/features/playback/loudness';
import {
  fetchAndSaveLyrics, fetchAndSaveCover,
  type MetadataFetcher,
} from '@/features/metadata/metaPersistence';
import { getBackbone } from '@/app/instance';
import { reportError } from '@/platform/error-bus';
import { lyrics as lyricsPort } from '@/platform/lyrics';

/** A track row as the shell hands it over: the full row plus extra columns. */
export type NowPlayingTrack = Track & Record<string, unknown>;

export interface NowPlayingProps {
  currentTrack: NowPlayingTrack | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onSeek: (time: number) => void;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
  queue: Track[];
  queueIndex: number;
  onPlayFromQueue: (track: Track, queue: Track[]) => void;
  audioElement: HTMLAudioElement | null;
  loudness?: GainSettings | null;
  visualizerMode: string;
  onVisualizerModeChange: (mode: string) => void;
  onCoverSaved?: (coverPath: string) => void;
  onTrackReset?: (track: Track) => void;
  meta?: MetadataFetcher | null;
}

/** A narrowed lyrics reply: absent/empty values mean "no lyrics". */
interface LrcReply {
  content: string | null;
  source: string | null;
}

function lrcReply(value: unknown): LrcReply {
  if (value === null || typeof value !== 'object') return { content: null, source: null };
  const record = value as Record<string, unknown>;
  const content = typeof record.content === 'string' && record.content.length > 0 ? record.content : null;
  const source = typeof record.source === 'string' && record.source.length > 0 ? record.source : null;
  return { content, source };
}

/** `err?.message || 'error'` for an unknown thrown value. */
function failureMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return 'error';
}

/** Trust boundary for an `updateTrack`/`getTrack` row: the shell always sends the row id. */
function isTrackRow(value: unknown): value is Track {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'number';
}

export default function NowPlaying({
  currentTrack, isPlaying, currentTime, duration,
  onSeek, onTogglePlay, onNext, onPrev,
  queue, queueIndex, onPlayFromQueue,
  audioElement,
  loudness,
  visualizerMode, onVisualizerModeChange,
  onCoverSaved,
  onTrackReset,
  meta,
}: NowPlayingProps) {
  const [lrcContent, setLrcContent] = useState<string | null>(null);
  const [lrcSource, setLrcSource] = useState<string | null>(null);
  const [isImmersive, setIsImmersive] = useState<boolean>(false);
  const [tab, setTab] = useState<string>('overview');
  const [queueOpen, setQueueOpen] = useState<boolean>(false);
  const [fetchingLyrics, setFetchingLyrics] = useState<boolean>(false);
  const [lyricsFailReason, setLyricsFailReason] = useState<string | null>(null);
  const [fetchingCover, setFetchingCover] = useState<boolean>(false);
  const [coverFailReason, setCoverFailReason] = useState<string | null>(null);
  const [resetting, setResetting] = useState<boolean>(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const coverUrl = useCoverArt(currentTrack);

  // Fetch LRC lyrics when track changes
  useEffect(() => {
    let stale = false;
    if (currentTrack?.id) {
      lyricsPort.get(currentTrack.id).then((raw) => {
        if (!stale) {
          const reply = lrcReply(raw);
          setLrcContent(reply.content);
          setLrcSource(reply.content ? reply.source : null);
        }
      }).catch((err: unknown) => {
        console.warn('Failed to load lyrics:', err);
        if (!stale) {
          setLrcContent(null);
          setLrcSource(null);
        }
      });
    } else {
      setLrcContent(null);
      setLrcSource(null);
    }
    setLyricsFailReason(null);
    setCoverFailReason(null);
    setResetError(null);
    return () => { stale = true; };
  }, [currentTrack]);

  const handleUploadLrc = useCallback(async () => {
    if (!currentTrack?.id) return;
    const result = await lyricsPort.upload(currentTrack.id);
    if (result !== null && typeof result === 'object' && (result as { success?: unknown }).success) {
      const reply = lrcReply(await lyricsPort.get(currentTrack.id));
      if (reply.content) {
        setLrcContent(reply.content);
        setLrcSource(reply.source ?? 'sidecar');
      }
    }
  }, [currentTrack]);

  const handleRemoveLrc = useCallback(async () => {
    if (!currentTrack?.id) return;
    await lyricsPort.remove(currentTrack.id);
    setLrcContent(null);
    setLrcSource(null);
  }, [currentTrack]);

  const handleFetchLyrics = useCallback(async () => {
    if (!currentTrack?.id || fetchingLyrics) return;
    setFetchingLyrics(true);
    setLyricsFailReason(null);
    // try/finally: a rejected native save/getSetting would otherwise skip the
    // reset and leave the button stuck disabled on "Fetching…" forever.
    try {
      const result = await fetchAndSaveLyrics(currentTrack, meta);
      if (result.saved) {
        const reply = lrcReply(await lyricsPort.get(currentTrack.id));
        if (reply.content) {
          setLrcContent(reply.content);
          setLrcSource(reply.source ?? 'plugin');
        }
      } else {
        setLyricsFailReason(result.reason || 'not-found');
      }
    } catch (err: unknown) {
      reportError(err, 'Fetch lyrics', { method: 'getLrc' });
      setLyricsFailReason(failureMessage(err));
    } finally {
      setFetchingLyrics(false);
    }
  }, [currentTrack, fetchingLyrics, meta]);

  const handleFetchCover = useCallback(async () => {
    if (!currentTrack?.id || fetchingCover) return;
    setFetchingCover(true);
    setCoverFailReason(null);
    try {
      const result = await fetchAndSaveCover(currentTrack, meta);
      if (result.saved && result.coverPath) {
        // The new image is written to the same `cover-<id>.jpg` path; a
        // path-keyed cache would keep serving the previous art.
        invalidateCachedCover(currentTrack.cover_path);
        invalidateCachedCover(result.coverPath);
        onCoverSaved?.(result.coverPath);
      } else {
        setCoverFailReason(result.reason || 'not-found');
      }
    } catch (err: unknown) {
      reportError(err, 'Fetch cover art', { method: 'getCover' });
      setCoverFailReason(failureMessage(err));
    } finally {
      setFetchingCover(false);
    }
  }, [currentTrack, fetchingCover, onCoverSaved, meta]);

  // Make the audio file's own metadata the baseline again: embedded tags,
  // artwork and lyrics replace whatever an online backend or an earlier edit
  // left behind. The row is refreshed from the shell afterwards.
  const handleResetFromFile = useCallback(async () => {
    if (!currentTrack?.id || resetting) return;
    setResetting(true);
    setResetError(null);
    try {
      const result = await getBackbone().client.invoke('resetTrackFromFile', currentTrack.id);
      const resultRecord = typeof result === 'object' && result !== null
        ? result as Record<string, unknown>
        : null;
      if (!result || resultRecord?.success === false) {
        const errorText = resultRecord?.['error'];
        setResetError(typeof errorText === 'string' && errorText ? errorText : 'reset failed');
        return;
      }
      const fresh = await getBackbone().client.invoke('getTrack', currentTrack.id).catch(() => null);
      if (isTrackRow(fresh) && onTrackReset) {
        invalidateCachedCover(currentTrack.cover_path);
        invalidateCachedCover(fresh.cover_path);
        onTrackReset(fresh);
      }
      const reply = lrcReply(await lyricsPort.get(currentTrack.id).catch(() => null));
      setLrcContent(reply.content);
      setLrcSource(reply.content ? reply.source : null);
    } catch (err: unknown) {
      reportError(err, 'Reset track from file', { method: 'resetTrackFromFile' });
      setResetError(failureMessage(err));
    } finally {
      setResetting(false);
    }
  }, [currentTrack, resetting, onTrackReset]);

  if (!currentTrack) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2">
            <circle cx="12" cy="12" r="10"/>
            <polygon points="10 8 16 12 10 16 10 8" fill="currentColor" stroke="none"/>
          </svg>
        </div>
        <h3>Nothing playing</h3>
        <p>Select a track from your library to start listening.</p>
      </div>
    );
  }

  const specRows: Array<[string, string | number]> = [];
  if (currentTrack.file_format) specRows.push(['Format', currentTrack.file_format.toUpperCase()]);
  if (currentTrack.bitrate) specRows.push(['Bitrate', `${currentTrack.bitrate} kbps`]);
  if (currentTrack.sample_rate) specRows.push(['Sample', `${(currentTrack.sample_rate / 1000).toFixed(1)} kHz`]);
  if (currentTrack.year) specRows.push(['Year', currentTrack.year]);
  if (currentTrack.genre) specRows.push(['Genre', currentTrack.genre]);

  // Dynamic volume readout: the stored measurement and the gain it produces
  // under the current target. An unmeasured track gets no row — it would only
  // say "pending", which the Settings page already explains. A track with only
  // a ReplayGain tag still shows that gain, because it is what playback applies.
  const gainInfo = gainForTrack(currentTrack, {
    enabled: !!loudness?.enabled,
    targetDb: loudness?.targetDb ?? DEFAULT_TARGET_DB,
  });
  if (hasLoudnessMeasurement(currentTrack)) {
    specRows.push(['Loudness', formatLufs(currentTrack.loudness_lufs)]);
  }
  if (gainInfo.source === 'dynamic') {
    specRows.push(['Gain', `${formatGainDb(gainInfo.gainDb)} to ${formatLufs(loudness?.targetDb ?? DEFAULT_TARGET_DB)}`]);
  } else if (gainInfo.source === 'tag') {
    specRows.push(['Gain', `${formatGainDb(gainInfo.gainDb)} (ReplayGain)`]);
  }

  // Only the values whose provenance the shell actually recorded (rows
  // imported before the columns existed have none yet).
  const provenanceSources: Array<[label: string, source: string | null]> = [
    ['Tags', currentTrack.meta_source],
    ['Cover', currentTrack.cover_source],
    ['Lyrics', lrcSource],
  ];
  const provenanceItems = provenanceSources.filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
  );

  const lyrics = (
    <LyricsDisplay
      lrcContent={lrcContent}
      currentTime={currentTime}
      onUpload={handleUploadLrc}
      onFetchLyrics={handleFetchLyrics}
      fetchingLyrics={fetchingLyrics}
      lyricsFailReason={lyricsFailReason}
      onImmersive={() => setIsImmersive(true)}
      onRemove={handleRemoveLrc}
      lyricsSource={lrcSource}
      autoScroll
    />
  );

  return (
    <div className="now-playing">
      {/* View tabs */}
      <div className="np-tabs" role="tablist">
        <button
          className={`np-tab-btn ${tab === 'overview' ? 'np-tab-btn--active' : ''}`}
          onClick={() => setTab('overview')}
        >
          Overview
        </button>
        <button
          className={`np-tab-btn ${tab === 'lyrics' ? 'np-tab-btn--active' : ''}`}
          onClick={() => setTab('lyrics')}
        >
          Lyrics
        </button>
        <button
          className={`np-tab-btn ${tab === 'scope' ? 'np-tab-btn--active' : ''}`}
          onClick={() => setTab('scope')}
        >
          Scope
        </button>
      </div>

      {/* ── Overview: cover + track sheet (left) / lyrics (right) ── */}
      {tab === 'overview' && (
        <div className="np-overview">
          <div className="np-left">
            <div className="np-cover">
              <CoverArt
                track={currentTrack}
                variant="np"
                onFetchCover={handleFetchCover}
                fetchingCover={fetchingCover}
                coverFailReason={coverFailReason}
              />
            </div>

            <div className="np-info">
              <h2 className="np-title">{currentTrack.title}</h2>
              <p className="np-artist">{currentTrack.artist}</p>
              {currentTrack.album !== 'Unknown Album' && (
                <p className="np-album">{currentTrack.album}</p>
              )}
              {specRows.length > 0 && (
                <dl className="np-spec">
                  {specRows.map(([label, value]) => (
                    <Fragment key={label}>
                      <dt className="np-spec-label">{label}</dt>
                      <dd className="np-spec-value">{value}</dd>
                    </Fragment>
                  ))}
                </dl>
              )}

              {/* Provenance of each value: the audio file itself is the
                  baseline, online backends and manual edits are labelled so
                  the user can see (and undo) a fill-in. */}
              <div className="np-baseline">
                {provenanceItems.length > 0 && (
                  <div className="np-baseline-sources">
                    {provenanceItems.map(([label, source]) => (
                      <span className="np-baseline-item" key={label}>
                        <span className="np-baseline-label">{label}</span>
                        <span className={`np-source np-source--${sourceKind(source)}`}>
                          {sourceLabel(source)}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
                <button
                  className="np-reset-btn"
                  onClick={handleResetFromFile}
                  disabled={resetting}
                  title="Re-read the tags, artwork and lyrics embedded in the audio file"
                >
                  {resetting ? 'Resetting…' : 'Reset from file'}
                </button>
                {resetError && <span className="np-reset-error">{resetError}</span>}
              </div>
            </div>
          </div>

          <div className="np-lyrics-pane">{lyrics}</div>
        </div>
      )}

      {/* ── Full lyrics ── */}
      {tab === 'lyrics' && (
        <div className="np-lyrics-tab">{lyrics}</div>
      )}

      {/* ── Scope: full-size visualizer ── */}
      {tab === 'scope' && (
        <div className="np-scope">
          <div className="np-scope-track mono">
            <span className="np-scope-label">MONITORING</span>
            <span className="np-scope-sep">·</span>
            <span className="np-scope-title">{currentTrack.title}</span>
            <span className="np-scope-sep">—</span>
            <span className="np-scope-artist">{currentTrack.artist}</span>
            {currentTrack.file_format && (
              <span className="np-scope-format">{currentTrack.file_format.toUpperCase()}</span>
            )}
          </div>
          <WaveformVisualizer
            audioElement={audioElement}
            trackId={currentTrack?.id}
            mode={visualizerMode}
            onModeChange={onVisualizerModeChange}
          />
        </div>
      )}

      {/* ── Queue (overview only, collapsible) ── */}
      {tab === 'overview' && queue.length > 1 && (
        <div className="np-queue">
          <button className="np-queue-toggle" onClick={() => setQueueOpen((o) => !o)}>
            <h3 className="np-section-title">Queue</h3>
            <span className="np-queue-count mono">{queue.length}</span>
            <svg
              className={`np-queue-chevron ${queueOpen ? 'np-queue-chevron--open' : ''}`}
              width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
            >
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </button>
          {queueOpen && (
            <div className="queue-list">
              {queue.map((track, idx) => (
                <button
                  key={`${track.id}-${idx}`}
                  className={`queue-item ${idx === queueIndex ? 'queue-item--active' : ''} ${idx < queueIndex ? 'queue-item--played' : ''}`}
                  onClick={() => onPlayFromQueue(track, queue)}
                >
                  <span className="queue-idx mono">
                    {idx === queueIndex && isPlaying ? (
                      <span className="playing-indicator">
                        <span className="eq-bar" />
                        <span className="eq-bar" />
                        <span className="eq-bar" />
                      </span>
                    ) : (
                      idx + 1
                    )}
                  </span>
                  <span className="queue-title">{track.title}</span>
                  <span className="queue-artist">{track.artist}</span>
                  <span className="queue-duration mono">{formatTime(track.duration)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Immersive Mode Overlay */}
      {isImmersive && (
        <ImmersiveMode
          track={currentTrack}
          lrcContent={lrcContent}
          currentTime={currentTime}
          duration={duration}
          coverUrl={coverUrl}
          isPlaying={isPlaying}
          onSeek={onSeek}
          onTogglePlay={onTogglePlay}
          onNext={onNext}
          onPrev={onPrev}
          onClose={() => setIsImmersive(false)}
        />
      )}
    </div>
  );
}
