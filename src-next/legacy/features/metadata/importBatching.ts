// Import batching — split a scan result into native-sized `importFiles` calls.
//
// FPBridge+Import.swift rejects any payload with more than 1000 files
// ("bad import payload") while the scanner caps at 100k, so submitting the whole
// scan result in one call silently failed for every library over 1000 tracks.
// The UI submits one batch at a time; 500 keeps each IPC call comfortably under
// the native limit and bounds the size of a single message.
export const IMPORT_CHUNK_SIZE = 500;

// Split `files` into consecutive chunks. Non-array input and an empty list yield
// no batches (nothing to submit); an invalid chunk size falls back to the
// default instead of producing an infinite loop.
export function chunkFiles(files: unknown, size: number = IMPORT_CHUNK_SIZE): any[][] {
  if (!Array.isArray(files) || files.length === 0) return [];
  const chunkSize = Number.isFinite(size) && size > 0
    ? Math.floor(size)
    : IMPORT_CHUNK_SIZE;
  const chunks: any[][] = [];
  for (let i = 0; i < files.length; i += chunkSize) {
    chunks.push(files.slice(i, i + chunkSize));
  }
  return chunks;
}

// Merge per-batch native replies into the { imported, errors, error } shape the
// import UI already renders. Batches are additive: imported counts sum up, the
// per-file errors concatenate, and the first fatal `error` wins. Anything
// malformed (null, missing fields, a non-array errors list) is tolerated rather
// than crashing the wizard after some tracks were already written.
export interface ImportResult {
  imported: number;
  errors: any[];
  error: any;
}

export function mergeImportResults(results: unknown): ImportResult {
  const merged: ImportResult = { imported: 0, errors: [], error: null };
  if (!Array.isArray(results)) return merged;

  for (const res of results) {
    if (!res || typeof res !== 'object') continue;
    const imported = Number(res.imported);
    if (Number.isFinite(imported)) merged.imported += imported;
    if (Array.isArray(res.errors)) merged.errors.push(...res.errors);
    if (!merged.error && res.error) merged.error = res.error;
  }
  return merged;
}
