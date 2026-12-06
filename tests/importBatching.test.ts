import { describe, it, expect } from 'vitest';
import {
  IMPORT_CHUNK_SIZE,
  chunkFiles,
  mergeImportResults,
} from '@/domain/import/service';

// Build n fake absolute paths — the native side only cares about the list.
function makeFiles(n) {
  return Array.from({ length: n }, (_, i) => `/music/library/track-${i}.flac`);
}

describe('IMPORT_CHUNK_SIZE', () => {
  it('stays under the native importFiles payload cap (1000 files)', () => {
    expect(IMPORT_CHUNK_SIZE).toBe(500);
    expect(IMPORT_CHUNK_SIZE).toBeLessThan(1000);
  });
});

describe('chunkFiles', () => {
  it('returns no batches for an empty list', () => {
    expect(chunkFiles([])).toEqual([]);
  });

  it('returns no batches for non-array input', () => {
    expect(chunkFiles(null)).toEqual([]);
    expect(chunkFiles(undefined)).toEqual([]);
    expect(chunkFiles({ files: [] })).toEqual([]);
  });

  it('splits exactly 1000 files into two 500-file batches', () => {
    const chunks = chunkFiles(makeFiles(1000));
    expect(chunks).toHaveLength(2);
    expect(chunks.map((c) => c.length)).toEqual([500, 500]);
  });

  it('splits 1001 files into three batches (500, 500, 1)', () => {
    const chunks = chunkFiles(makeFiles(1001));
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 1]);
    expect(chunks[2][0]).toBe('/music/library/track-1000.flac');
  });

  it('keeps a single small batch intact when it fits', () => {
    const files = makeFiles(21);
    const chunks = chunkFiles(files);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual(files);
  });

  it('honours an explicit chunk size and keeps file order', () => {
    const files = makeFiles(5);
    const chunks = chunkFiles(files, 2);
    expect(chunks.map((c) => c.length)).toEqual([2, 2, 1]);
    expect(chunks.flat()).toEqual(files);
  });

  it('falls back to the default size for an invalid size', () => {
    expect(chunkFiles(makeFiles(3), 0)).toHaveLength(1);
    expect(chunkFiles(makeFiles(3), -1)).toHaveLength(1);
    expect(chunkFiles(makeFiles(3), NaN)).toHaveLength(1);
  });

  it('does not mutate the input array', () => {
    const files = makeFiles(3);
    chunkFiles(files, 2);
    expect(files).toHaveLength(3);
  });
});

describe('mergeImportResults', () => {
  it('returns an empty result shape for no batches', () => {
    expect(mergeImportResults([])).toEqual({ imported: 0, skipped: 0, errors: [], error: null });
    expect(mergeImportResults(null)).toEqual({ imported: 0, skipped: 0, errors: [], error: null });
  });

  it('sums imported counts and concatenates per-file errors', () => {
    const merged = mergeImportResults([
      { imported: 498, errors: [{ file: '/a.flac', error: 'decode failed' }] },
      { imported: 500, errors: [] },
      { imported: 3, errors: [{ file: '/b.flac', error: 'unsupported' }] },
    ]);
    expect(merged.imported).toBe(1001);
    expect(merged.errors).toEqual([
      { file: '/a.flac', error: 'decode failed' },
      { file: '/b.flac', error: 'unsupported' },
    ]);
    expect(merged.error).toBeNull();
  });

  it('keeps the first fatal error and still merges the other fields', () => {
    const merged = mergeImportResults([
      { imported: 0, errors: [], error: 'bad import payload' },
      { imported: 12, errors: [{ file: '/c.flac', error: 'nope' }], error: 'second error' },
    ]);
    expect(merged.error).toBe('bad import payload');
    expect(merged.imported).toBe(12);
    expect(merged.errors).toHaveLength(1);
  });

  it('reports an all-failed import as imported 0 with errors', () => {
    const merged = mergeImportResults([
      { imported: 0, errors: [{ file: '/a.flac', error: 'decode failed' }] },
      { imported: 0, errors: [{ file: '/b.flac', error: 'decode failed' }] },
    ]);
    expect(merged.imported).toBe(0);
    expect(merged.errors).toHaveLength(2);
  });

  it('tolerates malformed batch replies instead of crashing after a partial import', () => {
    const merged = mergeImportResults([
      null,
      undefined,
      'not-an-object',
      { imported: '7' },
      { errors: 'not-an-array' },
      { imported: 2, errors: [{ file: '/ok.flac', error: 'bad tag' }] },
    ]);
    expect(merged.imported).toBe(2); // string counters are not native numbers; ignored
    expect(merged.errors).toEqual([{ file: '/ok.flac', error: 'bad tag' }]);
    expect(merged.error).toBeNull();
  });
});
