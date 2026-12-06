// Import service: scan a trusted directory and submit files in native-sized
// batches. The host rejects payloads over 1000 files, so batching lives here
// (not in a component) and every batch reply is merged into one summary.
//
// Wire shapes are the native ones (core/src/import/import.cpp): a batch replies
// `{ imported, skipped, errors: [{ file, error }], error? }`. The previous
// version typed per-file errors as strings and dropped them all.

import type { BridgeClient } from '@web/bridge';
import type { ImportFailure, ImportResult } from '@web/contract/models';
import { parseImportResult } from '@web/contract/generated/validators';

export const IMPORT_CHUNK_SIZE = 500;

export interface ScanResult {
  files: string[];
  truncated: boolean;
}

export type ImportSummary = ImportResult & { error: string | null };
export type { ImportFailure };

export interface ImportProgress {
  done: number;
  total: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseScanResult(value: unknown): ScanResult {
  // The core replies with an empty array (not an error) for an untrusted root;
  // treat that as "nothing found" instead of crashing the import wizard.
  if (Array.isArray(value)) return { files: [], truncated: false };
  if (!isRecord(value) || !Array.isArray(value['files'])) {
    throw new Error('scanDirectory: expected { files: string[] }');
  }
  const files = value['files'].filter((entry): entry is string => typeof entry === 'string');
  return { files, truncated: value['truncated'] === true };
}

/** Split `files` into consecutive chunks. Non-array input yields no batches. */
export function chunkFiles(files: unknown, size: number = IMPORT_CHUNK_SIZE): unknown[][] {
  if (!Array.isArray(files) || files.length === 0) return [];
  const elements: readonly unknown[] = files;
  const chunkSize = Number.isFinite(size) && size > 0 ? Math.floor(size) : IMPORT_CHUNK_SIZE;
  const chunks: unknown[][] = [];
  for (let index = 0; index < elements.length; index += chunkSize) {
    chunks.push(elements.slice(index, index + chunkSize));
  }
  return chunks;
}

function parseBatchReply(value: unknown): ImportResult {
  if (!isRecord(value)) return { imported: 0, skipped: 0, errors: [], error: null };
  try {
    return parseImportResult(value, 'importFiles');
  } catch {
    // Malformed batch after a partial import: keep the previous rows rather
    // than crashing the wizard mid-way.
    return { imported: 0, skipped: 0, errors: [], error: null };
  }
}

/** Merge raw batch replies; tolerant of malformed replies after a partial import. */
export function mergeImportResults(results: unknown): ImportSummary {
  const merged: ImportSummary = { imported: 0, skipped: 0, errors: [], error: null };
  if (!Array.isArray(results)) return merged;
  for (const result of results) {
    const batch = parseBatchReply(result);
    merged.imported += batch.imported;
    merged.errors.push(...batch.errors);
    if (merged.error === null && batch.error !== null) merged.error = batch.error;
  }
  return merged;
}

export class ImportCanceledError extends Error {
  constructor() {
    super('import canceled');
    this.name = 'ImportCanceledError';
  }
}

export interface ImportOptions {
  chunkSize?: number;
  /** Per-batch timeout; the import bridge default (600s) is too coarse. */
  batchTimeoutMs?: number;
  /** Retries per batch after a timeout (transient worker stall). */
  retries?: number;
  /** Aborts between batches; the batch already in flight still completes. */
  signal?: AbortSignal;
  onProgress?: (progress: ImportProgress) => void;
  /** Called after each merged batch, so a maker can report partial success. */
  onBatch?: (summary: ImportSummary) => void;
}

const DEFAULT_BATCH_TIMEOUT_MS = 60_000;
const DEFAULT_BATCH_RETRIES = 1;

export class ImportService {
  private readonly client: BridgeClient;

  constructor(client: BridgeClient) {
    this.client = client;
  }

  async scan(directory: string): Promise<ScanResult> {
    return parseScanResult(await this.client.invoke('scanDirectory', directory));
  }

  async importFiles(files: readonly string[], options: ImportOptions = {}): Promise<ImportSummary> {
    const chunks = chunkFiles(files, options.chunkSize);
    const replies: unknown[] = [];
    let done = 0;
    const batchTimeoutMs = options.batchTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS;
    const retries = options.retries ?? DEFAULT_BATCH_RETRIES;
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw new ImportCanceledError();
      replies.push(await this.importBatch(chunk as string[], batchTimeoutMs, retries));
      done += chunk.length;
      const merged = mergeImportResults(replies);
      options.onProgress?.({ done, total: files.length });
      options.onBatch?.(merged);
    }
    if (options.signal?.aborted) throw new ImportCanceledError();
    return mergeImportResults(replies);
  }

  /** One batch, retrying a timeout once; other failures fail immediately. */
  private async importBatch(files: string[], timeoutMs: number, retries: number): Promise<unknown> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.client.invokeRawWithTimeout('importFiles', [{ files }], timeoutMs);
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'BridgeTimeoutError';
        if (!timedOut || attempt >= retries) throw error;
        attempt += 1;
      }
    }
  }
}
