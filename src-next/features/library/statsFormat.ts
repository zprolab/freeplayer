// Shared number/time formatters for the Stats overview and the Extended Stats
// table. Both surfaces must render a duration identically or the same row looks
// different depending on which tab it is on.

export function formatDuration(seconds: unknown): string {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return '0m';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatNumber(num: unknown): string {
  const n = Number(num);
  if (!Number.isFinite(n) || n === 0) return '0';
  return n.toLocaleString();
}

/** SQLite stores `YYYY-MM-DD HH:MM:SS` in UTC; render it in local time. */
export function formatDateTime(value: unknown): string {
  if (!value) return '—';
  const raw = String(value);
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}
