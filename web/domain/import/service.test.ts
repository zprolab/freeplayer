import { describe, expect, it, vi } from 'vitest';

import { BridgeClient, FakeBridge } from '@web/bridge';
import {
  chunkFiles,
  ImportCanceledError,
  ImportService,
  mergeImportResults,
  parseScanResult,
} from '@web/domain/import/service';

describe('import service', () => {
  it('scans a trusted directory and tolerates the untrusted-root array reply', async () => {
    const fake = new FakeBridge({ scanFiles: ['/src/a.wav', '/src/b.wav'] });
    const service = new ImportService(new BridgeClient({ api: fake.api }));
    expect(await service.scan('/src')).toEqual({ files: ['/src/a.wav', '/src/b.wav'], truncated: false });
    expect(parseScanResult([])).toEqual({ files: [], truncated: false });
    expect(() => parseScanResult({ nope: true })).toThrow(/expected \{ files/);
  });

  it('batches files and merges replies', async () => {
    const calls: number[] = [];
    const fake = new FakeBridge();
    const original = fake.api.importFiles;
    fake.api.importFiles = async (payload: { files: string[] }) => {
      calls.push(payload.files.length);
      return { imported: payload.files.length, errors: [{ file: '/f/0.wav', error: 'warn' }], skipped: 0 };
    };
    const service = new ImportService(new BridgeClient({ api: fake.api }));
    const files = Array.from({ length: 1203 }, (_, i) => `/f/${i}.wav`);
    const progress = vi.fn();
    const summary = await service.importFiles(files, { onProgress: progress });
    expect(calls).toEqual([500, 500, 203]);
    expect(summary.imported).toBe(1203);
    expect(summary.errors).toHaveLength(3);
    expect(progress).toHaveBeenLastCalledWith({ done: 1203, total: 1203 });
    fake.api.importFiles = original;
  });

  it('chunkFiles handles empty/short/invalid sizes', () => {
    expect(chunkFiles([], 500)).toEqual([]);
    expect(chunkFiles(['a'], 500)).toEqual([['a']]);
    expect(chunkFiles(['a', 'b', 'c'], 2)).toEqual([['a', 'b'], ['c']]);
    expect(chunkFiles(['a'], Number.NaN)).toEqual([['a']]);
  });

  it('mergeImportResults keeps native { file, error } rows and tolerates malformed batches', () => {
    expect(mergeImportResults([
      { imported: 2, errors: [{ file: '/a.wav', error: 'decode failed' }] },
      null,
      { error: 'fatal' },
      { imported: '3' },
      { errors: ['not-an-object'] },
    ])).toEqual({
      imported: 2, // string counters are not native numbers; ignored
      skipped: 0,
      errors: [{ file: '/a.wav', error: 'decode failed' }],
      error: 'fatal',
    });
  });
});

  it('stops between batches when aborted and reports the imported rows', async () => {
    let calls = 0;
    const fake = new FakeBridge();
    const original = fake.api.importFiles;
    fake.api.importFiles = async (payload: { files: string[] }) => {
      calls += 1;
      return { imported: payload.files.length, skipped: 0, errors: [], error: null };
    };
    const service = new ImportService(new BridgeClient({ api: fake.api }));
    const files = Array.from({ length: 1203 }, (_, i) => `/f/${i}.wav`);
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(service.importFiles(files, {
      signal: controller.signal,
      onProgress: ({ done }) => progress.push(done),
      onBatch: () => controller.abort(),
    })).rejects.toBeInstanceOf(ImportCanceledError);
    expect(calls).toBe(1);
    expect(progress).toEqual([500]);
    fake.api.importFiles = original;
  });

  it('retries a timed-out batch once before succeeding', async () => {
    let calls = 0;
    const fake = new FakeBridge();
    const original = fake.api.importFiles;
    fake.api.importFiles = async (payload: { files: string[] }) => {
      calls += 1;
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 40));
      return { imported: payload.files.length, skipped: 0, errors: [], error: null };
    };
    const service = new ImportService(new BridgeClient({ api: fake.api }));
    const summary = await service.importFiles(['/a.wav'], { batchTimeoutMs: 10, retries: 1 });
    expect(summary.imported).toBe(1);
    expect(calls).toBe(2);
    fake.api.importFiles = original;
  });
