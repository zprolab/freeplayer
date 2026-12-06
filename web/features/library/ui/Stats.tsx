import { useState, useEffect, memo } from 'react';
import { SegmentedControl } from '@/ui/components/index';
import ExtendedStats, { type StatsRegistry } from '@/features/library/ui/ExtendedStats';
import { formatDuration, formatNumber } from '@/features/library/statsFormat';
import * as client from '@/core/client';

const RANK_OPTIONS = [
  { value: 'plays', label: 'Plays' },
  { value: 'time', label: 'Play Time' },
];

/**
 * Rows behind the stats tables. These are aggregate query results owned by the
 * native host (not `tracks` rows), so each surface declares exactly the columns
 * it renders.
 */
interface TopTrackRow {
  id: number;
  title: string;
  artist: string;
  play_count: number;
  total_listen_time: number;
}

interface TopArtistRow {
  artist: string;
  play_count: number;
  total_listen_time: number;
}

interface DailyStatRow {
  date: string;
  total_time: number;
  plays: number;
}

interface HistoryRow {
  id: number;
  title: string;
  artist: string;
  started_at: string;
  duration_seconds: number;
  play_percentage: number;
}

interface StatsData {
  totalTime: number;
  totalPlays: number;
  uniqueTracksPlayed: number;
  topTracks: TopTrackRow[];
  topArtists: TopArtistRow[];
  dailyStats: DailyStatRow[];
}

export interface StatsProps {
  registry?: StatsRegistry | null;
  onOpenPlugins?: () => void;
}

/** Narrow a bridge reply to the aggregate-object shape the tables expect. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Keep only the rows when the host actually sent an array (anything else is
 *  "no data", never a crash). Row columns stay host-owned. */
function rowsOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** `err.message || fallback` without assuming the rejection is an Error. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

const Stats = memo(function Stats({ registry, onOpenPlugins }: StatsProps) {
  const [stats, setStats] = useState<StatsData | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  // The host orders the top lists (LIMIT 20) by the selected metric, so the
  // ranking is correct rather than "sort the top-20-by-plays locally".
  const [rankBy, setRankBy] = useState<string>('plays');
  const [tab, setTab] = useState<string>('overview');
  const [extendedView, setExtendedView] = useState<string>('top_tracks');
  const extendedPlugin = registry?.getPlugin('extended-stats');
  const hasExtended = !!extendedPlugin;
  const extendedReady = !!(extendedPlugin
    && (extendedPlugin.status === 'enabled' || extendedPlugin.status === 'active')
    && extendedPlugin.perms?.granted?.includes('stats:read'));
  const openExtended = (viewId: string): void => {
    setExtendedView(viewId);
    setTab('extended');
  };

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [statsReply, historyReply] = await Promise.all([
          client.library.stats(rankBy),
          client.library.history(30),
        ]);
        if (cancelled) return;
        // Normalize responses from older shells as well as the full stats
        // shape. Missing arrays must never crash rendering of the whole app.
        const s = asRecord(statsReply);
        setStats({
          totalTime: Number(s['totalTime'] ?? 0),
          totalPlays: Number(s['totalPlays'] ?? 0),
          uniqueTracksPlayed: Number(s['uniqueTracksPlayed'] ?? s['uniqueTracks'] ?? 0),
          topTracks: rowsOf<TopTrackRow>(s['topTracks']),
          topArtists: rowsOf<TopArtistRow>(s['topArtists']),
          dailyStats: rowsOf<DailyStatRow>(s['dailyStats']),
        });
        setHistory(rowsOf<HistoryRow>(historyReply));
        setError(null);
      } catch (err) {
        if (!cancelled) setError(messageOf(err) || 'Failed to load statistics');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [rankBy]);

  if (loading) {
    return (
      <div className="stats-loading">
        <div className="loading-spinner" />
      </div>
    );
  }

  // A failed refresh must not replace a page that already has data; only the
  // initial load has nothing else to show.
  if (error && !stats) {
    return (
      <div className="stats-loading">
        <p className="ob-error">{error}</p>
      </div>
    );
  }

  if (!stats) return null;

  const overview = (
    <>
      {/* Overview cards */}
      <div className="stats-cards">
        <div className="stat-card">
          <div className="stat-card-icon stat-card-icon--time">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <circle cx="12" cy="12" r="10"/>
              <polyline points="12 6 12 12 16 14"/>
            </svg>
          </div>
          <div className="stat-card-body">
            <span className="stat-card-value mono">{formatDuration(stats.totalTime)}</span>
            <span className="stat-card-label">Total Listening Time</span>
          </div>
        </div>

        <div className="stat-card">
          <div className="stat-card-icon stat-card-icon--plays">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <polygon points="5 3 19 12 5 21 5 3" fill="currentColor"/>
            </svg>
          </div>
          <div className="stat-card-body">
            <span className="stat-card-value mono">{formatNumber(stats.totalPlays)}</span>
            <span className="stat-card-label">Total Plays</span>
          </div>
        </div>

        <div className="stat-card">
          <div className="stat-card-icon stat-card-icon--unique">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M9 18V5l12-2v13"/>
              <circle cx="6" cy="18" r="3"/>
              <circle cx="18" cy="16" r="3"/>
            </svg>
          </div>
          <div className="stat-card-body">
            <span className="stat-card-value mono">{formatNumber(stats.uniqueTracksPlayed)}</span>
            <span className="stat-card-label">Unique Tracks</span>
          </div>
        </div>
      </div>

      <div className="stats-toolbar">
        <span className="stats-toolbar-label">Rank by</span>
        <SegmentedControl
          options={RANK_OPTIONS}
          value={rankBy}
          onChange={setRankBy}
          ariaLabel="Rank statistics by"
        />
      </div>

      <div className="stats-grid">
        {/* Top tracks */}
        <div className="stats-panel">
          <h3 className="panel-title">
            <span>Top Tracks</span>
            {extendedReady && (
              <button type="button" className="panel-action" onClick={() => openExtended('top_tracks')}>View all</button>
            )}
          </h3>
          {stats.topTracks.length === 0 ? (
            <p className="panel-empty">No play data yet.</p>
          ) : (
            <table className="data-table data-table--compact">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Title</th>
                  <th>Artist</th>
                  <th className="right">Plays</th>
                  <th className="right">Time</th>
                </tr>
              </thead>
              <tbody>
                {stats.topTracks.map((track, idx) => (
                  <tr key={track.id}>
                    <td className="mono cell-index">{idx + 1}</td>
                    <td className="cell-title">{track.title}</td>
                    <td className="cell-artist">{track.artist}</td>
                    <td className="mono right">{formatNumber(track.play_count)}</td>
                    <td className="mono right">{formatDuration(track.total_listen_time)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Top artists */}
        <div className="stats-panel">
          <h3 className="panel-title">
            <span>Top Artists</span>
            {extendedReady && (
              <button type="button" className="panel-action" onClick={() => openExtended('top_artists')}>View all</button>
            )}
          </h3>
          {stats.topArtists.length === 0 ? (
            <p className="panel-empty">No play data yet.</p>
          ) : (
            <table className="data-table data-table--compact">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Artist</th>
                  <th className="right">Plays</th>
                  <th className="right">Time</th>
                </tr>
              </thead>
              <tbody>
                {stats.topArtists.map((artist, idx) => (
                  <tr key={artist.artist}>
                    <td className="mono cell-index">{idx + 1}</td>
                    <td>{artist.artist}</td>
                    <td className="mono right">{formatNumber(artist.play_count)}</td>
                    <td className="mono right">{formatDuration(artist.total_listen_time)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Daily listening chart */}
      {stats.dailyStats.length > 0 && (
        <div className="stats-panel stats-panel--full">
          <h3 className="panel-title">Listening History (30 days)</h3>
          <div className="daily-chart">
            {stats.dailyStats.slice(0, 14).reverse().map((day) => {
              const maxTime = Math.max(...stats.dailyStats.map(d => d.total_time), 1);
              const barHeight = (day.total_time / maxTime) * 100;
              return (
                <div key={day.date} className="chart-bar-group">
                  <div className="chart-bar-wrapper">
                    <div
                      className="chart-bar"
                      style={{ height: `${Math.max(barHeight, 2)}%` }}
                      title={`${formatDuration(day.total_time)} - ${day.plays} plays`}
                    />
                  </div>
                  <span className="chart-label mono">
                    {new Date(day.date + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Recent history */}
      <div className="stats-panel stats-panel--full">
        <h3 className="panel-title">
          <span>Recent Plays</span>
          {extendedReady && (
            <button type="button" className="panel-action" onClick={() => openExtended('history')}>View all</button>
          )}
        </h3>
        {history.length === 0 ? (
          <p className="panel-empty">No play history yet.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Artist</th>
                <th>Started</th>
                <th className="right">Duration</th>
                <th className="right">%</th>
              </tr>
            </thead>
            <tbody>
              {history.map((entry) => (
                <tr key={entry.id}>
                  <td className="cell-title">{entry.title}</td>
                  <td className="cell-artist">{entry.artist}</td>
                  <td className="mono">
                    {new Date(entry.started_at + 'Z').toLocaleString(undefined, {
                      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
                    })}
                  </td>
                  <td className="mono right">{formatDuration(entry.duration_seconds)}</td>
                  <td className="mono right">{entry.play_percentage}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );

  return (
    <div className="stats">
      {hasExtended && (
        <div className="stats-tabs" role="tablist" aria-label="Statistics views">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'overview'}
            className={`stats-tab${tab === 'overview' ? ' stats-tab--active' : ''}`}
            onClick={() => setTab('overview')}
          >
            Overview
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'extended'}
            className={`stats-tab${tab === 'extended' ? ' stats-tab--active' : ''}`}
            onClick={() => setTab('extended')}
          >
            Extended Stats
          </button>
        </div>
      )}
      {tab === 'extended' && hasExtended
        ? <ExtendedStats registry={registry} initialView={extendedView} onOpenPlugins={onOpenPlugins} />
        : overview}
    </div>
  );
});

export default Stats;
