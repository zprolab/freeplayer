import { describe, it, expect } from 'vitest';
import { orderPlugins } from '@/features/plugins/order';

const plugin = (id, status = 'disabled') => ({ id, status });

describe('orderPlugins', () => {
  it('does not move a card when it is enabled, activated or disabled', () => {
    const base = [plugin('beta'), plugin('alpha'), plugin('gamma')];
    const before = orderPlugins(base).map((p) => p.id);
    expect(before).toEqual(['alpha', 'beta', 'gamma']);

    for (const status of ['enabled', 'active', 'disabled']) {
      const after = orderPlugins(base.map((p) => (p.id === 'beta' ? { ...p, status } : p)))
        .map((p) => p.id);
      expect(after, `status=${status}`).toEqual(before);
    }
  });

  it('keeps broken plugins grouped first, alphabetically within each group', () => {
    const list = [
      plugin('z', 'disabled'),
      plugin('b', 'error'),
      plugin('y', 'enabled'),
      plugin('a', 'incompatible'),
      plugin('c', 'error'),
    ];
    expect(orderPlugins(list).map((p) => p.id)).toEqual(['a', 'b', 'c', 'y', 'z']);
  });

  it('does not mutate the input array', () => {
    const list = [plugin('b'), plugin('a')];
    const copy = [...list];
    orderPlugins(list);
    expect(list).toEqual(copy);
    expect(list[0].id).toBe('b');
  });

  it('tolerates a missing status (old registry records)', () => {
    expect(orderPlugins([{ id: 'b' }, { id: 'a' }]).map((p) => p.id)).toEqual(['a', 'b']);
  });
});
