import { useState, useEffect, useCallback } from 'react';
import { Button, SegmentedControl, Select, TextField } from '@/ui/components/index';
import { formatDateTime, formatDuration, formatNumber } from '@/features/library/statsFormat';
import { sanitizeViews, type StatsView, type StatsViewColumn } from '@/plugins/statsViews';

const PAGE_SIZE = 50;
const RANK_OPTIONS = [
  { value: 'plays', label: 'Plays' },
  { value: 'time', label: 'Play Time' },
];

/** The plugin record the stats surfaces read off the plugin registry. */
export interface StatsPluginInfo {
  status?: string;
  perms?: { granted?: string[] };
  lastError?: string;
}

/**
 * The slice of the plugin registry the Stats screens use. Declared here (and
 * re-used by the overview) so both surfaces agree on the two calls they make.
 */
export interface StatsRegistry {
  getPlugin: (id: string) => StatsPluginInfo | null | undefined;
  invokeHook: (pluginId: string, hook: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

export interface ExtendedStatsProps {
  registry?: StatsRegistry | null;
  initialView?: string;
  onOpenPlugins?: () => void;
}

/** One host-owned result row: columns are addressed by the view's column keys. */
type StatsRow = Record<string, unknown> & { id?: number | string };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStatsRow(value: unknown): StatsRow {
  return typeof value === 'object' && value !== null ? (value as StatsRow) : {};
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

function formatCell(column: StatsViewColumn, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  switch (column.format) {
    case 'duration': return formatDuration(value);
    case 'percent': return `${Math.round(Number(value) || 0)}%`;
    case 'number': return formatNumber(value);
    case 'datetime': return formatDateTime(value);
    default: return String(value);
  }
}

export default function ExtendedStats({ registry, initialView = 'top_tracks', onOpenPlugins }: ExtendedStatsProps) {
  const plugin = registry?.getPlugin('extended-stats');
  const ready = !!(plugin
    && (plugin.status === 'enabled' || plugin.status === 'active')
    && plugin.perms?.granted?.includes('stats:read'));

  const [views, setViews] = useState<StatsView[] | null>(null);
  const [viewId, setViewId] = useState<string>(initialView);
  const [metric, setMetric] = useState<string>('plays');
  const [search, setSearch] = useState<string>('');
  const [querySearch, setQuerySearch] = useState<string>('');
  const [sort, setSort] = useState<{ view: string; by: string; dir: 'asc' | 'desc' }>({ view: '', by: '', dir: 'desc' });
  const [page, setPage] = useState<number>(0);
  const [rows, setRows] = useState<StatsRow[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState<number>(0);

  const view = views?.find((v) => v.id === viewId) || null;
  const defaultBy = view?.defaultSort?.by || '';
  const defaultDir = view?.defaultSort?.dir || 'desc';
  const sortBy = view && sort.view === viewId
    && view.columns.some((c) => c.key === sort.by) ? sort.by : defaultBy;
  const sortDir = sortBy === sort.by && sort.view === viewId ? sort.dir : defaultDir;

  const beginLoad = () => {
    setLoading(true);
    setError(null);
  };

  useEffect(() => {
    if (!ready || !registry) return undefined;
    let cancelled = false;
    registry.invokeHook('extended-stats', 'getViews', {}).then((raw) => {
      if (cancelled) return;
      const clean = sanitizeViews(raw);
      if (!clean.length) throw new Error('Extended Stats returned no views');
      setViews(clean);
      setViewId((current: string) => (clean.some((v) => v.id === current) ? current : clean[0]!.id));
    }).catch((err) => {
      if (!cancelled) setError(messageOf(err) || 'Could not load Extended Stats');
    });
    return () => { cancelled = true; };
  }, [ready, registry, reload]);

  useEffect(() => {
    const t = setTimeout(() => {
      setQuerySearch(search.trim());
      setPage(0);
    }, 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (!ready || !registry || !view) return undefined;
    let cancelled = false;
    registry.invokeHook('extended-stats', 'query', {
      view: view.id,
      search: querySearch,
      metric,
      sortBy,
      sortDir,
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    }).then((res) => {
      if (cancelled) return;
      if (res === null) throw new Error('Extended Stats is not available');
      const payload = asRecord(res);
      const rawRows = payload['rows'];
      setRows(Array.isArray(rawRows) ? rawRows.map(asStatsRow) : []);
      const nextTotal = Number(payload['total']) || 0;
      setTotal(nextTotal);
      // The current page can fall outside the result set after a search or a
      // view change; correct it from the response, not from an effect.
      const maxPage = Math.max(0, Math.ceil(nextTotal / PAGE_SIZE) - 1);
      if (page > maxPage) setPage(maxPage);
    }).catch((err) => {
      if (!cancelled) setError(messageOf(err) || 'Query failed');
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [ready, registry, view, querySearch, metric, sortBy, sortDir, page, reload]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const pageStart = page * PAGE_SIZE;

  const changeView = useCallback((id: string): void => {
    beginLoad();
    setViewId(id);
    setSearch('');
    setQuerySearch('');
    setPage(0);
  }, []);

  const changeSort = (column: StatsViewColumn): void => {
    if (!column.sortable) return;
    beginLoad();
    setSort((current: { view: string; by: string; dir: 'asc' | 'desc' }) => {
      const same = current.view === viewId && current.by === column.key;
      return {
        view: viewId,
        by: column.key,
        dir: same && current.dir === 'desc' ? 'asc' : 'desc',
      };
    });
    setPage(0);
  };

  if (ready && !views) {
    if (error) {
      return (
        <div className="stats-panel extended-hint">
          <p className="extended-error">{error}</p>
          <Button variant="secondary" onClick={() => { beginLoad(); setReload((n) => n + 1); }}>Retry</Button>
        </div>
      );
    }
    return (
      <div className="stats-loading">
        <div className="loading-spinner" />
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="stats-panel extended-hint">
        <h3 className="panel-title">Extended Stats</h3>
        <p>
          Full Top lists and the database browser are provided by the built-in
          <strong> Extended Stats </strong> plugin.
        </p>
        {plugin?.lastError && <p className="extended-error">{plugin.lastError}</p>}
        {onOpenPlugins && (
          <Button variant="primary" onClick={onOpenPlugins}>Open Plugins</Button>
        )}
      </div>
    );
  }

  return (
    <div className="stats-extended">
      <div className="extended-toolbar">
        <Select value={viewId} onChange={(e) => changeView(e.target.value)} aria-label="Extended Stats view">
          {(views || []).map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </Select>
        {view?.metric && (
          <>
            <span className="extended-label">Rank by</span>
            <SegmentedControl
              options={RANK_OPTIONS}
              value={metric}
              onChange={(v) => { beginLoad(); setMetric(v); setPage(0); }}
              ariaLabel="Rank Extended Stats by"
            />
          </>
        )}
        {view?.searchable && (
          <TextField
            className="search-input extended-search"
            placeholder="Search…"
            value={search}
            onChange={(e) => { beginLoad(); setSearch(e.target.value); }}
            aria-label="Search Extended Stats"
          />
        )}
        <span className="extended-total">{formatNumber(total)} rows</span>
      </div>

      <div className="stats-panel extended-panel" aria-busy={loading}>
        <div className="extended-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th className="cell-index">#</th>
                {(view?.columns || []).map((column) => (
                  <th
                    key={column.key}
                    className={`${column.sortable ? 'sortable-th' : ''}${column.align === 'right' ? ' right' : ''}`}
                    onClick={column.sortable ? () => changeSort(column) : undefined}
                  >
                    <span className="th-content" style={column.align === 'right' ? { justifyContent: 'flex-end' } : undefined}>
                      {column.label}
                      {column.sortable && (
                        <span className={`sort-indicator${sortBy === column.key ? ' active' : ''}`}>
                          {sortBy === column.key ? (sortDir === 'asc' ? '↑' : '↓') : '↓'}
                        </span>
                      )}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {error && (
                <tr><td colSpan={(view?.columns?.length || 0) + 1} className="extended-error">
                  {error} <button type="button" className="panel-action" onClick={() => { beginLoad(); setReload((n) => n + 1); }}>Retry</button>
                </td></tr>
              )}
              {!error && rows.length === 0 && (
                <tr><td colSpan={(view?.columns?.length || 0) + 1} className="extended-empty">
                  {loading ? 'Loading…' : 'No rows.'}
                </td></tr>
              )}
              {!error && rows.map((rawRow, idx) => {
                const row = rawRow && typeof rawRow === 'object' ? rawRow : {};
                return (
                  <tr key={row.id ?? `${viewId}-${pageStart + idx}`}>
                    <td className="mono cell-index">{pageStart + idx + 1}</td>
                    {(view?.columns || []).map((column) => (
                      <td
                        key={column.key}
                        className={`${column.align === 'right' ? 'right ' : ''}${column.format !== 'text' ? 'mono' : ''}`.trim()}
                      >
                        {formatCell(column, row[column.key])}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="extended-footer">
          <span className="extended-range">
            {total === 0 ? '0 rows' : `${pageStart + 1}–${Math.min(pageStart + rows.length, total)} of ${formatNumber(total)}`}
          </span>
          <div className="extended-pager">
            <Button variant="secondary" disabled={page === 0 || loading} onClick={() => { beginLoad(); setPage((p) => Math.max(0, p - 1)); }}>Previous</Button>
            <span className="extended-page mono">Page {Math.min(page + 1, pageCount)} / {pageCount}</span>
            <Button variant="secondary" disabled={page >= pageCount - 1 || loading} onClick={() => { beginLoad(); setPage((p) => p + 1); }}>Next</Button>
          </div>
        </div>
      </div>
    </div>
  );
}
