// P1-11: plugin writes must not overwrite tags the user edited by hand. A
// re-import already protects `meta_source = 'user'` rows in the core UPSERT;
// the plugin update path had no such protection, so a provider refresh could
// silently replace the user's title/artist/album.
export const USER_PROTECTED_FIELDS = [
  'title',
  'artist',
  'album',
  'track_number',
  'disc_number',
  'genre',
  'year',
] as const;

export type ProtectedField = (typeof USER_PROTECTED_FIELDS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip user-owned descriptive fields from a plugin write when the track is
 * marked as user-edited. Non-descriptive fields (cover_path, lrc paths, …) and
 * non-user tracks pass through untouched.
 */
export function protectUserMetadata(
  existing: unknown,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(existing) || existing['meta_source'] !== 'user') return fields;
  const next: Record<string, unknown> = { ...fields };
  for (const field of USER_PROTECTED_FIELDS) delete next[field];
  return next;
}
