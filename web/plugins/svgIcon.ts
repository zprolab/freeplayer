// Sanitize plugin-provided SVG icons before injecting into the page.
// DOM-free tokenizer: element/attribute allowlists only — no scripts,
// event handlers, foreign content, or external references. Shape elements
// are normalized to self-closing form; <g> grouping is dropped (children
// survive without the group's transform, which icon authors rarely rely on).
export const SVG_ICON_MAX_BYTES = 4 * 1024;

const ALLOWED_ELEMENTS = new Set([
  'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse',
]);

const SHAPE_ATTRS = new Set([
  'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height',
  'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
  'stroke-opacity', 'fill-opacity', 'opacity', 'transform',
]);
const ROOT_STYLE_ATTRS = new Set([
  'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
]);
const LINECAPS = new Set(['butt', 'round', 'square']);
const LINEJOINS = new Set(['miter', 'round', 'bevel']);
const FORBIDDEN_IN_VALUE = /<|>|javascript:|data:/i;

// Custom-property values cannot run code, but a `url(#…)` paint server would
// reference a <defs> the sanitizer never allows; drop it rather than emit a
// dangling reference.
function safeValue(value: unknown): value is string {
  return typeof value === 'string'
    && !FORBIDDEN_IN_VALUE.test(value)
    && !/url\s*\(/i.test(value);
}

function normalizedStrokeWidth(value: unknown): string | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0.5 && n <= 4 ? String(n) : null;
}

export function sanitizeSvgIcon(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > SVG_ICON_MAX_BYTES) return null;
  if (!/^<svg[\s>]/i.test(trimmed)) return null;

  const tagRe = /<\/?([a-zA-Z][\w-]*)((?:\s+[a-zA-Z-]+(?:\s*=\s*"[^"]*")?)*)\s*\/?>/g;
  const attrRe = /([a-zA-Z-]+)(?:\s*=\s*"([^"]*)")?/g;
  const shapes: string[] = [];
  let m;

  // The root's presentation attributes are the icon's style. They used to be
  // discarded, which silently dropped every manifest's stroke-width/linecap
  // and left all plugin icons on SVG's 1px/miter defaults.
  const rootMatch = tagRe.exec(trimmed);
  if (!rootMatch || rootMatch[1]!.toLowerCase() !== 'svg') return null;
  const root: Record<string, string> = {};
  let rootAttr;
  while ((rootAttr = attrRe.exec(rootMatch[2] || '')) !== null) {
    const name = rootAttr[1]!.toLowerCase();
    const value = rootAttr[2] ?? '';
    if (ROOT_STYLE_ATTRS.has(name) && safeValue(value)) root[name] = value;
  }

  while ((m = tagRe.exec(trimmed)) !== null) {
    const tag = m[1]!.toLowerCase();
    if (!ALLOWED_ELEMENTS.has(tag) || tag === 'svg') continue;
    const allowed = SHAPE_ATTRS;
    const attrs: string[] = [];
    let am;
    while ((am = attrRe.exec(m[2] ?? '')) !== null) {
      const name = am[1]!.toLowerCase();
      const value = am[2] ?? '';
      if (allowed.has(name) && safeValue(value)) {
        attrs.push(`${am[1]!}="${value}"`);
      }
    }
    shapes.push(`<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}/>`);
  }

  if (!shapes.length) return null;
  const fill = root.fill && safeValue(root.fill) ? root.fill : 'none';
  const stroke = root.stroke && safeValue(root.stroke) ? root.stroke : 'currentColor';
  const strokeWidth = normalizedStrokeWidth(root['stroke-width']) || '1.8';
  const linecap = LINECAPS.has(root['stroke-linecap'] ?? '') ? root['stroke-linecap']! : 'round';
  const linejoin = LINEJOINS.has(root['stroke-linejoin'] ?? '') ? root['stroke-linejoin']! : 'round';
  return `<svg viewBox="0 0 24 24" fill="${fill}" stroke="${stroke}"`
    + ` stroke-width="${strokeWidth}" stroke-linecap="${linecap}" stroke-linejoin="${linejoin}">`
    + `${shapes.join('')}</svg>`;
}

// Renders a sanitized plugin icon string; returns null when invalid so the
// caller can fall back to a generic placeholder.
export function renderablePluginIcon(icon: unknown): string | null {
  return sanitizeSvgIcon(icon);
}
