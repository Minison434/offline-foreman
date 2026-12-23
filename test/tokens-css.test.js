// Design tokens in design.css: both themes have every colour token, the contrast of the main text pairs (WCAG 2.x),
// the font names, and the old names are still defined as aliases.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'design.css'), 'utf8');

const COLOUR = ['bg', 'panel', 'card', 'hover', 'border', 'text', 'muted', 'accent', 'on-accent', 'accent-soft',
  'danger', 'danger-soft', 'ok', 'warn', 'shadow'];
const SHARED = ['r-sm', 'r-md', 'r-lg', 'r-pill', 's1', 's2', 's3', 's4', 's5', 's6', 'fs-s', 'fs-m', 'fs-l', 'fs-xl', 'fs-xxl', 'lh', 'font', 'mono'];

/** The declarations of the first block whose selector matches re (exact text of the selector). */
function block(re) {
  const m = css.match(re);
  assert.ok(m, `block ${re} exists`);
  return m[1];
}
/** name -> value of every custom property declared in a block text. */
function vars(text) {
  const out = {};
  for (const m of text.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const baseDark = vars(block(/(?:^|\n):root\s*\{([^}]*)\}/));
const mediaLight = vars(block(/@media \(prefers-color-scheme: light\)\s*\{\s*:root:not\(\[data-theme="dark"\]\)\s*\{([^}]*)\}/));
const dataLight = vars(block(/:root\[data-theme="light"\]\s*\{([^}]*)\}/));
const dataDark = vars(block(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/));

test('every colour token is set in the dark base, the light media block and both data-theme blocks', () => {
  for (const [name, set] of [['dark :root', baseDark], ['light media', mediaLight], ['data-theme light', dataLight], ['data-theme dark', dataDark]]) {
    for (const t of COLOUR) assert.ok(set[t] !== undefined, `${name}: --${t}`);
  }
});

test('shared tokens (radii, steps, sizes, fonts) are in the base :root', () => {
  for (const t of SHARED) assert.ok(baseDark[t] !== undefined, `--${t}`);
  assert.strictEqual(baseDark['fs-m'], '14px');
  assert.strictEqual(baseDark.lh, '1.55');
  assert.strictEqual(baseDark.font, 'system-ui, "Segoe UI", sans-serif');
  assert.strictEqual(baseDark.mono, 'ui-monospace, Consolas, monospace');
});

test('old names are aliases of the new tokens', () => {
  assert.strictEqual(baseDark['card2'], 'var(--hover)');
  assert.strictEqual(baseDark['accent2'], 'var(--accent)');
  assert.strictEqual(baseDark['err'], 'var(--danger)');
  assert.strictEqual(baseDark['radius'], 'var(--r-md)');
});

test('data-theme blocks carry the same colour set as the media block', () => {
  for (const t of COLOUR) {
    assert.strictEqual(dataLight[t], mediaLight[t], `light --${t}`);
    assert.strictEqual(dataDark[t], baseDark[t], `dark --${t}`);
  }
});

// WCAG 2.x relative luminance and contrast ratio
function parseColour(v) {
  let m = v.match(/^#([0-9a-f]{6})$/i);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].substr(i, 2), 16) / 255);
  m = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return [m[1], m[2], m[3]].map((x) => Number(x) / 255);
  throw new Error(`not a solid colour: ${v}`);
}
function luminance(v) {
  const [r, g, b] = parseColour(v).map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const PAIRS = [
  ['text', 'bg'], ['text', 'panel'], ['text', 'card'],
  ['muted', 'bg'], ['muted', 'panel'], ['muted', 'card'],
  ['on-accent', 'accent'],
  ['danger', 'bg'], ['danger', 'card'],
];

test('text pairs reach 4.5:1 in the dark theme', () => {
  for (const [a, b] of PAIRS) {
    const r = contrast(baseDark[a], baseDark[b]);
    assert.ok(r >= 4.5, `dark ${a}/${b} = ${r.toFixed(2)}`);
  }
});

test('text pairs reach 4.5:1 in the light theme', () => {
  for (const [a, b] of PAIRS) {
    const r = contrast(mediaLight[a], mediaLight[b]);
    assert.ok(r >= 4.5, `light ${a}/${b} = ${r.toFixed(2)}`);
  }
});

test('the data-theme light block gives the same contrast', () => {
  for (const [a, b] of PAIRS) assert.ok(contrast(dataLight[a], dataLight[b]) >= 4.5, `data light ${a}/${b}`);
});

test('no named fonts left in design.css', () => {
  assert.doesNotMatch(css, /Inter/);
  assert.doesNotMatch(css, /Segoe UI Variable/);
  assert.doesNotMatch(css, /Cascadia/);
  assert.doesNotMatch(css, /JetBrains/);
});

test('reduced motion turns transitions and animations off', () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*transition:\s*none/);
});

test('body uses the fs-m and lh tokens', () => {
  assert.match(css, /body\s*\{\s*font:\s*var\(--fs-m\)\/var\(--lh\)\s+var\(--font\)/);
});
