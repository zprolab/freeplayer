import { describe, it, expect } from 'vitest';
import { validateManifest, normalizePermissions, API_VERSION } from '../../web/plugins/manifest';

// validateManifest reports errors only on failure; every failing case below
// asserts on them, so this keeps the assertion chain total.
function errorsOf(result: { errors?: string[] }): string[] {
  return result.errors ?? [];
}

describe('normalizePermissions', () => {
  it('expands write to include same-domain read', () => {
    expect(normalizePermissions(['player:write', 'http'])).toEqual(
      ['player:write', 'player:read', 'http']
    );
  });
  it('leaves read-only and no-write domains untouched', () => {
    expect(normalizePermissions(['http', 'audio:read']).sort()).toEqual(['http', 'audio:read'].sort());
  });
});

describe('validateManifest', () => {
  const base = {
    id: 'lrclib-lyrics', name: 'LRCLIB Lyrics', version: '1.0.0',
    main: 'main.js', apiVersion: API_VERSION,
    permissions: ['http'], activationEvents: [],
  };
  it('accepts a valid manifest and expands write permissions', () => {
    const r = validateManifest({ ...base, permissions: ['metadata:write'] });
    expect(r.ok).toBe(true);
    expect(r.manifest!.permissions).toContain('metadata:read');
  });
  it('rejects missing id', () => {
    const { id, ...noId } = base;
    const r = validateManifest(noId);
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('id');
  });
  it('rejects malformed id', () => {
    const r = validateManifest({ ...base, id: 'Bad Id!' });
    expect(r.ok).toBe(false);
  });
  it('rejects apiVersion mismatch', () => {
    const r = validateManifest({ ...base, apiVersion: 2 });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('apiVersion');
  });
  it('rejects unknown permission', () => {
    const r = validateManifest({ ...base, permissions: ['root:all'] });
    expect(r.ok).toBe(false);
  });
  it('rejects unknown activationEvent', () => {
    const r = validateManifest({ ...base, activationEvents: ['onEveryTick'] });
    expect(r.ok).toBe(false);
  });
  it('rejects main escaping the plugin dir', () => {
    const r = validateManifest({ ...base, main: '../../evil.js' });
    expect(r.ok).toBe(false);
  });
  it('rejects main not ending in .js', () => {
    const r = validateManifest({ ...base, main: 'main.ts' });
    expect(r.ok).toBe(false);
  });
  it('rejects invalid settings schema entries', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'nope' }] });
    expect(r.ok).toBe(false);
  });
  it('does not throw on malformed settings entries (null / primitives)', () => {
    const r = validateManifest({ ...base, settings: [null, 42, 'x', { key: 'ok', type: 'string' }] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('invalid entry');
    expect(errorsOf(r).some((e) => e.includes('unknown type'))).toBe(false);
  });
  it('accepts settings with valid types', () => {
    const r = validateManifest({ ...base, settings: [
      { key: 'a', type: 'number', label: 'A', default: 1, min: 0, max: 5 },
      { key: 'b', type: 'select', label: 'B', default: 'x', options: ['x', 'y'] },
      { key: 'c', type: 'boolean', label: 'C', default: true },
      { key: 'd', type: 'string', label: 'D', default: '' },
    ] });
    expect(r.ok).toBe(true);
  });
  it('rejects number settings without finite min/max', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'number', default: 1 }] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('min/max');
  });
  it('rejects number settings whose default falls outside [min, max]', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'number', default: 99, min: 0, max: 5 }] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('[min, max]');
  });
  it('rejects number settings with non-finite bounds', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'number', default: 1, min: Infinity, max: 5 }] });
    expect(r.ok).toBe(false);
  });
  it('rejects select settings with empty options or non-string options', () => {
    const empty = validateManifest({ ...base, settings: [{ key: 'x', type: 'select', default: 'a' }] });
    expect(empty.ok).toBe(false);
    const nonString = validateManifest({ ...base, settings: [{ key: 'x', type: 'select', default: 'a', options: [42] }] });
    expect(nonString.ok).toBe(false);
    expect(errorsOf(nonString).join()).toContain('strings');
  });
  it('rejects select settings whose default is not among the options', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'select', default: 'zzz', options: ['x', 'y'] }] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('default');
  });
  it('rejects boolean/string settings that declare min/max', () => {
    const r = validateManifest({ ...base, settings: [{ key: 'x', type: 'boolean', default: true, min: 0 }] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('cannot declare min/max');
  });
  it('rejects provides.lyrics without lyrics:fetch activation', () => {
    const r = validateManifest({ ...base, provides: { lyrics: true } });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('lyrics:fetch');
  });
  it('accepts provides.stats with stats:query + stats:read', () => {
    const r = validateManifest({
      ...base,
      provides: { stats: true },
      activationEvents: ['stats:query'],
      permissions: ['stats:read'],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects provides.stats without its activation event or read permission', () => {
    const noEvent = validateManifest({ ...base, provides: { stats: true }, permissions: ['stats:read'] });
    expect(noEvent.ok).toBe(false);
    expect(errorsOf(noEvent).join()).toContain('stats:query');
    const noPerm = validateManifest({ ...base, provides: { stats: true }, activationEvents: ['stats:query'] });
    expect(noPerm.ok).toBe(false);
    expect(errorsOf(noPerm).join()).toContain('stats:read');
  });

  it('accepts provides.lyrics with matching activation and write permission', () => {
    const r = validateManifest({
      ...base,
      provides: { lyrics: true },
      activationEvents: ['lyrics:fetch'],
      permissions: ['http', 'metadata:write'],
    });
    expect(r.ok).toBe(true);
  });
  it('rejects providers without the metadata:write permission', () => {
    const r = validateManifest({
      ...base,
      provides: { cover: true },
      activationEvents: ['cover:fetch'],
      permissions: ['http'],
    });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('metadata:write');
  });
  it('accepts a valid sanitizable svg icon', () => {
    const r = validateManifest({
      ...base,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/></svg>',
    });
    expect(r.ok).toBe(true);
    expect(r.manifest!.icon).toContain('<path d="M9 18V5l12-2v13"/>');
    // Root width/height are stripped; the canonical presentation attributes
    // (including stroke-width) are kept.
    expect(r.manifest!.icon).not.toMatch(/(?:^|\s)width="/);
    expect(r.manifest!.icon).not.toMatch(/(?:^|\s)height="/);
    expect(r.manifest!.icon).toContain('stroke-width="1.8"');
  });
  it('rejects icons with scripts or handlers', () => {
    const r = validateManifest({ ...base, icon: '<svg onload="alert(1)"><script>x()</script></svg>' });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('icon');
  });
  it('rejects non-string icons', () => {
    const r = validateManifest({ ...base, icon: 42 });
    expect(r.ok).toBe(false);
  });
  it('accepts provides.metadata with fetch event and write permission', () => {
    const r = validateManifest({
      ...base,
      provides: { metadata: true },
      activationEvents: ['metadata:fetch'],
      permissions: ['http', 'metadata:write'],
    });
    expect(r.ok).toBe(true);
  });
  it('rejects provides.metadata without metadata:write', () => {
    const r = validateManifest({
      ...base,
      provides: { metadata: true },
      activationEvents: ['metadata:fetch'],
      permissions: ['http'],
    });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('metadata:write');
  });
  it('rejects provides.metadata without the metadata:fetch event', () => {
    const r = validateManifest({
      ...base,
      provides: { metadata: true },
      permissions: ['http', 'metadata:write'],
    });
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join()).toContain('metadata:fetch');
  });
  it('accepts a non-empty string notice', () => {
    const r = validateManifest({ ...base, notice: 'Personal use only.' });
    expect(r.ok).toBe(true);
    expect(r.manifest!.notice).toBe('Personal use only.');
  });
  it('rejects non-string or empty notices', () => {
    expect(validateManifest({ ...base, notice: '' }).ok).toBe(false);
    expect(validateManifest({ ...base, notice: 42 }).ok).toBe(false);
  });
});
