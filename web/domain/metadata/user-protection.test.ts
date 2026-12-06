import { describe, expect, it } from 'vitest';
import { protectUserMetadata } from '@/domain/metadata/user-protection';

describe('protectUserMetadata', () => {
  it('keeps user-edited descriptive fields safe from plugin writes', () => {
    const existing = { id: 1, meta_source: 'user' };
    const fields = { title: 'Plugin Title', artist: 'P', year: 2001, cover_path: '/c.jpg' };
    expect(protectUserMetadata(existing, fields)).toEqual({ cover_path: '/c.jpg' });
  });

  it('lets providers update tracks the user has not edited', () => {
    const fields = { title: 'Provider Title', artist: 'P' };
    expect(protectUserMetadata({ meta_source: 'file' }, fields)).toBe(fields);
    expect(protectUserMetadata(null, fields)).toBe(fields);
  });
});
