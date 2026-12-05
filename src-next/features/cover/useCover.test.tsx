import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { CoverLoader } from '@next/features/cover/loader';
import { useCover } from '@next/features/cover/useCover';

describe('useCover', () => {
  it('loads the cover for the current path', async () => {
    const loader = new CoverLoader(async () => 'data:image/png;base64,x');
    const { result } = renderHook(() => useCover(loader, 'cover-1.jpg'));
    await waitFor(() => expect(result.current).toBe('data:image/png;base64,x'));
  });

  it('clears when the path becomes null and ignores stale resolutions', async () => {
    let resolveSlow: (value: unknown) => void = () => {};
    const loader = new CoverLoader((path) => (path === 'slow.jpg' ? new Promise((r) => { resolveSlow = r; }) : Promise.resolve('data:image/png;base64,fast')));
    const { result, rerender } = renderHook(({ path }: { path: string | null }) => useCover(loader, path), {
      initialProps: { path: 'slow.jpg' as string | null },
    });
    rerender({ path: null });
    resolveSlow('data:image/png;base64,slow');
    await Promise.resolve();
    expect(result.current).toBeNull();
  });
});
