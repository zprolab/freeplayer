import { describe, it, expect } from 'vitest';
import { sanitizeViews } from '../../src-next/legacy/plugins/statsViews.js';

const column = (key = 'title', over = {}) => ({ key, label: key, format: 'text', ...over });
const view = (id = 'top_tracks', over = {}) => ({ id, label: id, columns: [column()], ...over });

describe('sanitizeViews', () => {
  it('keeps a valid view schema', () => {
    const [v] = sanitizeViews([view('top_tracks', {
      metric: true, searchable: true,
      columns: [
        column('title'),
        column('plays', { key: 'play_count', format: 'number', align: 'right', sortable: true }),
      ],
      defaultSort: { by: 'play_count', dir: 'asc' },
    })]);
    expect(v).toEqual({
      id: 'top_tracks', label: 'top_tracks', metric: true, searchable: true,
      columns: [
        { key: 'title', label: 'title', format: 'text', align: 'left', sortable: false },
        { key: 'play_count', label: 'plays', format: 'number', align: 'right', sortable: true },
      ],
      defaultSort: { by: 'play_count', dir: 'asc' },
    });
  });

  it('falls back to text/left for unknown formats and alignment, and clamps labels', () => {
    const [v] = sanitizeViews([view('history', {
      label: 'x'.repeat(400),
      columns: [column('title', { label: 'y'.repeat(400), format: 'html', align: 'center' })],
    })]);
    expect(v.label).toHaveLength(100);
    expect(v.columns[0]).toMatchObject({ format: 'text', align: 'left' });
    expect(v.columns[0].label).toHaveLength(100);
  });

  it('drops invalid ids, duplicate ids, invalid keys and empty views', () => {
    const views = sanitizeViews([
      view('Bad Id'),
      view('one'),
      view('one'),
      view('two', { columns: [column('has space')] }),
      view('three', { columns: [] }),
      view('four', { columns: [column('__proto__')] }),
      null,
      42,
    ]);
    expect(views.map((v) => v.id)).toEqual(['one']);
  });

  it('drops duplicate column keys', () => {
    const [v] = sanitizeViews([view('one', { columns: [column('a'), column('a'), column('b')] })]);
    expect(v.columns.map((c) => c.key)).toEqual(['a', 'b']);
  });

  it('caps the number of views and columns at 12', () => {
    const manyViews = Array.from({ length: 20 }, (_, i) => view(`v${i}`));
    expect(sanitizeViews(manyViews)).toHaveLength(12);
    const manyColumns = Array.from({ length: 20 }, (_, i) => column(`c${i}`));
    const [v] = sanitizeViews([view('wide', { columns: manyColumns })]);
    expect(v.columns).toHaveLength(12);
  });

  it('only keeps a defaultSort that names a real column', () => {
    const [missing] = sanitizeViews([view('one', { defaultSort: { by: 'nope', dir: 'asc' } })]);
    expect(missing.defaultSort).toBeNull();
    const [ok] = sanitizeViews([view('one', { defaultSort: { by: 'title', dir: 'weird' } })]);
    expect(ok.defaultSort).toEqual({ by: 'title', dir: 'desc' });
  });
});
