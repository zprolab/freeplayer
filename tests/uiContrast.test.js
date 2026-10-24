import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// "Nothing may be too faint to read" is a property of the token layer, so it is
// asserted here rather than eyeballed per screen. Every text token is checked
// against every surface it can legitimately land on, at WCAG AA.
const root = join(__dirname, '..', 'src');

function readTokens(file) {
  const css = readFileSync(join(root, 'ui', 'tokens', file), 'utf8');
  const vars = new Map();
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) vars.set(m[1], m[2].trim());
  return vars;
}

const primitives = readTokens('primitive.css');
const semantics = readTokens('semantic.css');
const semanticCss = readFileSync(join(root, 'ui', 'tokens', 'semantic.css'), 'utf8');

// Resolve a semantic token through the primitive layer.
function resolve(name) {
  const value = semantics.get(name) ?? primitives.get(name);
  if (!value) return null;
  const ref = value.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (ref) return resolve(ref[1]);
  return value;
}

function toRgb(css) {
  const hex = css.trim();
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    return [1, 2, 3].map((i) => parseInt(hex[i] + hex[i], 16));
  }
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }
  const rgba = hex.match(/^rgba?\(([^)]+)\)$/i);
  if (rgba) {
    const parts = rgba[1].split(',').map((p) => parseFloat(p));
    if (parts.length === 4 && parts[3] < 1) return null; // handled by composite()
    return parts.slice(0, 3);
  }
  return null;
}

/**
 * Composite a translucent colour over an opaque one.
 *
 * Without this, every token declared as an alpha value returned null and was
 * skipped — which is precisely how `.track-count-badge` shipped at 1.72:1
 * (pale blue text on `--fp-info-soft`, an 8%-alpha blue) while this suite
 * reported green.
 */
function composite(fgCss, bgCss) {
  const m = fgCss.trim().match(/^rgba?\(([^)]+)\)$/i);
  if (!m) return null;
  const parts = m[1].split(',').map((p) => parseFloat(p));
  if (parts.length < 4) return null;
  const bg = toRgb(bgCss);
  if (!bg) return null;
  const alpha = parts[3];
  return [0, 1, 2].map((i) => Math.round(parts[i] * alpha + bg[i] * (1 - alpha)));
}

function channel(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(channel);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fgCss, bgCss) {
  // Accepts a CSS colour or an already-composited [r,g,b] from composite().
  const fg = Array.isArray(fgCss) ? fgCss : toRgb(fgCss);
  const bg = Array.isArray(bgCss) ? bgCss : toRgb(bgCss);
  if (!fg || !bg) return null;
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const AA_NORMAL = 4.5;
const AA_LARGE = 3.0;

// Surfaces each role can appear on, by role name.
const LIGHT_SURFACES = ['--fp-surface-canvas', '--fp-surface-raised', '--fp-surface-sunken'];
const CHROME_SURFACES = ['--fp-surface-chrome', '--fp-surface-chrome-hover'];
const INSTRUMENT_SURFACES = ['--fp-surface-instrument', '--fp-surface-instrument-deep'];

describe('readability (WCAG AA) of the token layer', () => {
  it('body and muted text pass AA on every light surface', () => {
    const failures = [];
    for (const text of ['--fp-text-default', '--fp-text-muted', '--fp-text-subtle']) {
      for (const surface of LIGHT_SURFACES) {
        const r = contrast(resolve(text), resolve(surface));
        expect(r, `${text} on ${surface} could not be resolved`).not.toBeNull();
        if (r < AA_NORMAL) failures.push(`${text} on ${surface} = ${r.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('text on the sidebar chrome passes AA', () => {
    const failures = [];
    for (const text of ['--fp-text-inverse', '--fp-text-chrome-muted']) {
      for (const surface of CHROME_SURFACES) {
        const r = contrast(resolve(text), resolve(surface));
        if (r < AA_NORMAL) failures.push(`${text} on ${surface} = ${r.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('visualiser axis labels pass AA on the instrument surfaces', () => {
    const failures = [];
    for (const surface of INSTRUMENT_SURFACES) {
      for (const text of ['--fp-text-on-instrument', '--fp-text-on-instrument-muted']) {
        const r = contrast(resolve(text), resolve(surface));
        if (r < AA_NORMAL) failures.push(`${text} on ${surface} = ${r.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('status colours stay legible as text on cards', () => {
    const card = resolve('--fp-surface-raised');
    const failures = [];
    for (const role of ['--fp-info', '--fp-success', '--fp-danger']) {
      const r = contrast(resolve(role), card);
      if (r < AA_NORMAL) failures.push(`${role} = ${r.toFixed(2)}`);
    }
    expect(failures).toEqual([]);
  });

  // Tinted (alpha) surfaces: the badge/muted-info case. These were invisible to
  // this suite before composite() existed, because a translucent background
  // resolved to null and every pairing was skipped — `.track-count-badge` read
  // 1.72:1 in the shipped UI while the tests were green.
  //
  // Only pairs whose tokens actually exist are checked, so the "at least one"
  // assertion below matters: without it this test would pass by skipping
  // everything the moment a token got renamed.
  it('text on the soft info surface passes AA once composited', () => {
    const bg = composite(resolve('--fp-info-soft'), resolve('--fp-surface-canvas'));
    const fg = resolve('--fp-info-ink');
    expect(bg, '--fp-info-soft must be a translucency over --fp-surface-canvas').not.toBeNull();
    expect(fg, '--fp-info-ink must be defined').not.toBeNull();

    const r = contrast(fg, bg);
    expect(r).not.toBeNull();
    expect(r, `--fp-info-ink on the composited --fp-info-soft = ${r.toFixed(2)}`).toBeGreaterThanOrEqual(AA_NORMAL);

    // The colour this replaced: it was inlined as a literal in main-content.css
    // and measured 1.72:1 on the same background.
    const old = contrast(resolve('--fp-blue-soft'), bg);
    expect(old, `--fp-blue-soft would still fail at ${old.toFixed(2)}`).toBeLessThan(AA_NORMAL);
  });

  // The accent is not a "large text" exception any more: it is used as the
  // label colour for active nav/tabs/lyrics and as the fill behind white text,
  // so it must clear AA both ways. It used to measure 4.14 as a fill and
  // 3.97 as text on the canvas.
  it('accent text passes AA on every light surface', () => {
    const failures = [];
    for (const surface of LIGHT_SURFACES) {
      const r = contrast(resolve('--fp-accent'), resolve(surface));
      if (r < AA_NORMAL) failures.push(`--fp-accent on ${surface} = ${r.toFixed(2)}`);
    }
    expect(failures).toEqual([]);
  });

  it('white text on the accent fill and its hover state passes AA', () => {
    for (const fill of ['--fp-accent', '--fp-accent-hover']) {
      const r = contrast(resolve('--fp-accent-on'), resolve(fill));
      expect(r, `--fp-accent-on on ${fill} = ${r?.toFixed(2)}`).toBeGreaterThanOrEqual(AA_NORMAL);
    }
  });

  it('the on-dark accent passes AA on chrome and instrument surfaces', () => {
    const failures = [];
    for (const surface of [...CHROME_SURFACES, ...INSTRUMENT_SURFACES]) {
      const r = contrast(resolve('--fp-accent-on-dark'), resolve(surface));
      if (r < AA_NORMAL) failures.push(`--fp-accent-on-dark on ${surface} = ${r.toFixed(2)}`);
    }
    expect(failures).toEqual([]);
  });

  // On the active chrome fill the only consumer is the active nav ICON, which is
  // redundant with its white label (WCAG 1.4.11 applies to information needed to
  // identify the control; the label already carries it). It must still clear the
  // non-text floor so the icon is not a smudge.
  it('the on-dark accent clears the non-text floor on the active chrome fill', () => {
    const r = contrast(resolve('--fp-accent-on-dark'), resolve('--fp-surface-chrome-active'));
    expect(r, `--fp-accent-on-dark on --fp-surface-chrome-active = ${r?.toFixed(2)}`).toBeGreaterThanOrEqual(AA_LARGE);
  });

  // Status colours are used as text on their own 8% tint (badges, source
  // labels, notices). The plain colour on a white card passed, but the tinted
  // chip did not: info 4.24, success 4.23, danger 4.17 before this pass.
  it('status text passes AA on its own soft surface once composited', () => {
    const cases = [
      ['--fp-info', '--fp-info-soft'],
      ['--fp-success', '--fp-success-soft'],
      ['--fp-danger', '--fp-danger-soft'],
      ['--fp-accent', '--fp-accent-soft'],
    ];
    const failures = [];
    for (const [fg, soft] of cases) {
      for (const base of ['--fp-surface-canvas', '--fp-surface-raised']) {
        const bg = composite(resolve(soft), resolve(base));
        expect(bg, `${soft} over ${base} must composite`).not.toBeNull();
        const r = contrast(resolve(fg), bg);
        if (r < AA_NORMAL) failures.push(`${fg} on ${soft} over ${base} = ${r.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('form-control boundaries clear the 3:1 non-text floor', () => {
    const failures = [];
    for (const surface of LIGHT_SURFACES) {
      const r = contrast(resolve('--fp-border-control'), resolve(surface));
      if (r < AA_LARGE) failures.push(`--fp-border-control on ${surface} = ${r.toFixed(2)}`);
    }
    expect(failures).toEqual([]);
  });

  // The sidebar's active icon intentionally uses the exact logo orange (the
  // product wants the brand mark, not a readable-tint approximation). Keep the
  // token and the logo from drifting apart: if the logo is ever recoloured, the
  // token must follow in the same change.
  it('the brand-mark token is the logo\'s own colour', () => {
    const logo = readFileSync(join(root, '..', 'assets', 'logo.svg'), 'utf8');
    const logoFills = new Set(
      [...logo.matchAll(/fill="(#[0-9a-fA-F]{6})"/g)].map((m) => m[1].toLowerCase()),
    );
    const brand = resolve('--fp-accent-brand');
    expect(brand, '--fp-accent-brand must resolve').not.toBeNull();
    expect(logoFills, `logo fills: ${[...logoFills].join(', ')}`).toContain(brand.toLowerCase());
  });

  // The class of bug this pass started from: semantic.css declared
  // `--fp-accent-hover: var(--fp-accent-hover)`. A self-reference is a CSS
  // cycle, so the token computed to the guaranteed-invalid value and every
  // `background: var(--fp-accent-hover)` (button hover, progress bar hover)
  // was dropped by the browser — invisible in a text-based test, invisible in
  // the build, visible only as a washing-out UI.
  it('never declares a token as an alias of itself (CSS cycle)', () => {
    const offenders = [];
    for (const m of semanticCss.matchAll(/(--fp-[a-z0-9-]+)\s*:\s*var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
      if (m[1].toLowerCase() === m[2].toLowerCase()) offenders.push(m[1]);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the accent and its hover state resolvable and distinct', () => {
    const accent = resolve('--fp-accent');
    const hover = resolve('--fp-accent-hover');
    expect(accent).not.toBeNull();
    expect(hover).not.toBeNull();
    expect(hover).not.toBe(accent);
  });
});
