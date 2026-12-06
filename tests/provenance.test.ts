import { describe, it, expect } from 'vitest';
import { sourceLabel, sourceKind, SOURCE_LABELS } from '@/features/metadata/provenance';

describe('provenance', () => {
  it('labels every source the shell records', () => {
    expect(sourceLabel('file')).toBe('From file');
    expect(sourceLabel('sidecar')).toBe('Sidecar .lrc');
    expect(sourceLabel('filename')).toBe('From filename');
    expect(sourceLabel('plugin')).toBe('Online');
    expect(sourceLabel('user')).toBe('Edited');
  });

  it('falls back for an unrecorded/unknown source', () => {
    // The module is typed as `source: string`, but a missing meta_source is
    // exactly the runtime case under test, so the values are passed through
    // untyped at the seam (the cast is erased; the call does not change).
    expect(sourceLabel(null as unknown as string)).toBe('Unknown');
    expect(sourceLabel(undefined as unknown as string)).toBe('Unknown');
    expect(sourceLabel('something-new')).toBe('Unknown');
    expect(Object.keys(SOURCE_LABELS)).toHaveLength(5);
  });

  it('groups sources into file / online / user for styling', () => {
    expect(sourceKind('file')).toBe('file');
    expect(sourceKind('sidecar')).toBe('file');
    expect(sourceKind('filename')).toBe('file');
    expect(sourceKind('plugin')).toBe('online');
    expect(sourceKind('user')).toBe('user');
    expect(sourceKind(null as unknown as string)).toBe('unknown');
  });
});
