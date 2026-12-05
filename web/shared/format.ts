/** mm:ss, clamped at zero. Used by the player bar and track lists. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${rest.toString().padStart(2, '0')}`;
}

/** "135 tracks" style label; counts never go negative. */
export function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return `${safe} ${safe === 1 ? singular : plural}`;
}
