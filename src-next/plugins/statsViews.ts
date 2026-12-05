// Validation for the view schema the Extended Stats plugin hands to the host.
// The plugin owns which tables/columns exist; the host still bounds everything
// it will render (and the native query layer independently whitelists views).
const FORMATS = new Set(['text', 'number', 'duration', 'percent', 'datetime']);
const VIEW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COLUMN_KEY_RE = /^[a-zA-Z0-9_]{1,64}$/;

export interface StatsViewColumn {
  key: string;
  label: string;
  format: 'text' | 'number' | 'duration' | 'percent' | 'datetime';
  align: 'left' | 'right';
  sortable: boolean;
}

export interface StatsView {
  id: string;
  label: string;
  columns: StatsViewColumn[];
  metric: boolean;
  searchable: boolean;
  defaultSort: { by: string; dir: 'asc' | 'desc' } | null;
}

export function sanitizeViews(raw: unknown): StatsView[] {
  const seen = new Set<string>();
  return (Array.isArray(raw) ? raw : []).slice(0, 12).map((v: any) => {
    if (!v || typeof v !== 'object') return null;
    const id = String(v.id || '');
    if (!VIEW_ID_RE.test(id) || seen.has(id)) return null;
    const usedKeys = new Set();
    const columns: StatsViewColumn[] = (Array.isArray(v.columns) ? v.columns : []).slice(0, 12).map((c: any) => {
      if (!c || typeof c !== 'object') return null;
      const key = String(c.key || '');
      if (!COLUMN_KEY_RE.test(key) || key.startsWith('__') || usedKeys.has(key)) return null;
      usedKeys.add(key);
      return {
        key,
        label: typeof c.label === 'string' ? c.label.slice(0, 100) : key,
        format: FORMATS.has(c.format) ? c.format : 'text',
        align: c.align === 'right' ? 'right' : 'left',
        sortable: c.sortable === true,
      };
    }).filter((c: StatsViewColumn | null): c is StatsViewColumn => c !== null);
    if (!columns.length) return null;
    const ds = v.defaultSort && typeof v.defaultSort === 'object'
      && columns.some((c: StatsViewColumn) => c.key === v.defaultSort.by)
      ? { by: String(v.defaultSort.by), dir: (v.defaultSort.dir === 'asc' ? 'asc' : 'desc') as 'asc' | 'desc' }
      : null;
    seen.add(id);
    return {
      id,
      label: typeof v.label === 'string' ? v.label.slice(0, 100) : id,
      columns,
      metric: !!v.metric,
      searchable: !!v.searchable,
      defaultSort: ds,
    };
  }).filter((v: StatsView | null): v is StatsView => v !== null);
}
