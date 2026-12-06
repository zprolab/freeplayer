import { describe, it, expect } from 'vitest';
import { getCachedCover, setCachedCover, invalidateCachedCover } from '@/features/lyrics/coverCache';

describe('coverCache', () => {
  it('drops a replaced cover so the same path is not served stale', () => {
    setCachedCover('/lib/a.jpg', 'data:image/jpeg;base64,AAAA');
    expect(getCachedCover('/lib/a.jpg')).toBeTruthy();
    invalidateCachedCover('/lib/a.jpg');
    expect(getCachedCover('/lib/a.jpg')).toBeNull();
  });

  it('is a no-op for an unknown path', () => {
    expect(() => invalidateCachedCover('/lib/none.jpg')).not.toThrow();
  });

  it('keeps other entries intact', () => {
    setCachedCover('/lib/a.jpg', 'data:image/jpeg;base64,AAAA');
    setCachedCover('/lib/b.jpg', 'data:image/jpeg;base64,BBBB');
    invalidateCachedCover('/lib/a.jpg');
    expect(getCachedCover('/lib/b.jpg')).toBeTruthy();
  });
});
