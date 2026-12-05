// Windowed list maths. Pure so the scroll container stays a thin component and
// the interesting edge cases (short lists, overscan, scroll past the end) are
// unit-tested instead of only visible when a library is huge.

export interface VirtualWindow {
  /** First rendered row index (inclusive). */
  start: number;
  /** Last rendered row index (exclusive). */
  end: number;
  /** Top offset of the rendered window inside the scroll content. */
  offsetTop: number;
  /** Height of the whole scroll content. */
  totalHeight: number;
}

export interface VirtualWindowInput {
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  count: number;
  overscan?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function computeWindow(input: VirtualWindowInput): VirtualWindow {
  const rowHeight = input.rowHeight > 0 ? input.rowHeight : 1;
  const count = Math.max(0, Math.floor(input.count));
  const totalHeight = count * rowHeight;
  if (count === 0) return { start: 0, end: 0, offsetTop: 0, totalHeight: 0 };

  const scrollTop = Number.isFinite(input.scrollTop) ? Math.max(0, input.scrollTop) : 0;
  const viewportHeight = Number.isFinite(input.viewportHeight) ? Math.max(0, input.viewportHeight) : 0;
  const overscan = Math.max(0, Math.floor(input.overscan ?? 6));

  const visibleRows = Math.ceil(viewportHeight / rowHeight) + 1;
  // A scroll position past the end (programmatic scroll, shrinking list) still
  // has to render rows: clamp the first visible row so the last page stays
  // filled instead of producing an empty window.
  const firstVisible = clamp(Math.floor(scrollTop / rowHeight), 0, Math.max(0, count - visibleRows));
  const start = clamp(firstVisible - overscan, 0, count);
  const end = clamp(firstVisible + visibleRows + overscan, start, count);
  return { start, end, offsetTop: start * rowHeight, totalHeight };
}
