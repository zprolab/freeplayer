// Import service: scan a trusted directory and submit files in native-sized
// batches. The host rejects payloads over 1000 files, so the batching lives
// here (not in a component) and every batch reply is merged into one summary.

import type { BridgeClient } from '@next/bridge';

export const IMPORT_CHUNK_SIZE = 500;

export interface ScanResult {
  files: string[];
  truncated: boolean;
}

export interface ImportSummary {
  imported: number;
  errors: string[];
  error: string | null;
}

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

export function chunkFiles(files: readonly string[], size: number = IMPORT_CHUNK_SIZE): string[][] {
  const chunkSize = Number.isFinite(size) && size > 0 ? Math.floor(size) : IMPORT_CHUNK_SIZE;
  const chunks: string[][] = [];
  for (let index = 0; index < files.length; index += chunkSize) {
    chunks.push(files.slice(index, index + chunkSize));
  }
  return chunks;
}

export function mergeImportResults(results: readonly unknown[]): ImportSummary {
  const merged: ImportSummary = { imported: 0, errors: [], error: null };
  for (const result of results) {
    if (!isRecord(result)) continue;
    const imported = Number(result['imported']);
    if (Number.isFinite(imported)) merged.imported += imported;
    const errors = result['errors'];
    if (Array.isArray(errors)) {
      merged.errors.push(...errors.filter((entry): entry is string => typeof entry === 'string'));
    }
    const error = result['error'];
    if (merged.error === null && typeof error === 'string' && error !== '') merged.error = error;
  }
  return merged;
}

export class ImportService {
  private readonly client: BridgeClient;

  constructor(client: BridgeClient) {
    this.client = client;
  }

  async scan(directory: string): Promise<ScanResult> {
    return parseScanResult(await this.client.invoke('scanDirectory', directory));
  }

  async importFiles(
    files: readonly string[],
    options: { chunkSize?: number; onProgress?: (progress: ImportProgress) => void } = {},
  ): Promise<ImportSummary> {
    const chunks = chunkFiles(files, options.chunkSize);
    const results: unknown[] = [];
    let done = 0;
    for (const chunk of chunks) {
      results.push(await this.client.invoke('importFiles', { files: chunk }));
      done += chunk.length;
      options.onProgress?.({ done, total: files.length });
    }
    return mergeImportResults(results);
  }
}
