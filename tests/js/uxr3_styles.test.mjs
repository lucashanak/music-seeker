// UX review 2026-12-29, wave 3 styles: the colour and layer tokens, the size floor of small
// text, and the contrast of the filled states. Reads static/css as text; what a rule does on
// screen is tests/e2e/audit/uxr3_styles.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../../', import.meta.url);
const dir = new URL('static/css/', root);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = Object.fromEntries(fs.readdirSync(dir).filter((n) => n.endsWith('.css')).map((n) => [n, read(`static/css/${n}`)]));
const all = Object.values(css).join('\n') + read('frontend/partials/00-head.html');

const tokens = Object.fromEntries([...css['variables.css'].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const value = (t) => { const m = /^var\((--[\w-]+)\)$/.exec(tokens[t] || ''); return m ? value(m[1]) : tokens[t]; };
const lum = (rgb) => rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const hsl = (h, s, l) => [0, 8, 4].map((n) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); });
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('state colours have one definition, and no fallback stands in for a missing token', () => {
  for (const t of ['--danger', '--danger-fill', '--warning', '--success', '--cue', '--error', '--z-toast']) assert.ok(value(t), `${t} is not defined`);
  for (const [f, s] of Object.entries(css)) {
    if (f === 'variables.css') continue;
    assert.deepEqual(s.match(/#(?:e74c3c|ff6b6b|d33|ef4444|ff9f43|f59e0b|22c55e|1db954)\b/gi) || [], [], f);
  }
});

test('white text holds 4.5:1 on the filled states and on every genre tile', () => {
  const white = [1, 1, 1];
  for (const t of ['--danger-fill', '--blue-fill']) assert.ok(ratio(white, hex(value(t))) >= 4.5, t);
  const tile = /\.genre-tile \{[^}]*hsl\(var\(--tile-hue, \d+\), (\d+)%, (\d+)%\)/.exec(css['search.css']);
  for (let h = 0; h < 360; h++) assert.ok(ratio(white, hsl(h, tile[1] / 100, tile[2] / 100)) >= 4.5, `tile hue ${h}`);
  // Where white is printed, the fill is the dark one.
  for (const m of all.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/(?<![-\w])color:\s*#fff\b/.test(m[2])) assert.doesNotMatch(m[2], /background:\s*var\(--(red|danger|blue|error)\)/, m[1].trim());
  }
  assert.match(read('static/css/modal.css'), /\.dlg-btn-danger[^{]*\{ background: var\(--danger-fill\)/);
});

test('a toast stands above every dialog and below the context menu', () => {
  const toast = Number(value('--z-toast'));
  assert.match(css['toast.css'], /z-index: var\(--z-toast\)/);
  assert.match(css['toast.css'], /pointer-events: none/);
  for (const f of ['utils', 'party', 'cast', 'playlistimport', 'plexport', 'shortcutshelp']) {
    for (const m of read(`static/js/${f}.js`).matchAll(/overlay\.style\.cssText = '[^']*z-index:(\d+)/g)) assert.ok(Number(m[1]) < toast, `${f}.js: ${m[1]}`);
  }
  assert.ok(Number(/\.ctx-menu \{[^}]*z-index: (\d+)/.exec(css['contextmenu.css'])[1]) > toast);
});

test('no text is smaller than 11 px', () => {
  // Glyphs (a tick, a triangle, ▶ on a thumbnail) and two rows of figures are not labels.
  const allowed = /in-library-badge::before|expandable::before|mix-thumb-ico|\.player-time|\.dd-pitch-label|\.dd-meters/;
  const small = [];
  for (const m of all.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const px = /font-size:\s*([\d.]+)px/.exec(m[2]);
    if (px && Number(px[1]) > 0 && Number(px[1]) < 11 && !allowed.test(m[1])) small.push(`${m[1].trim()} ${px[1]}px`);
  }
  assert.deepEqual(small, []);
});

test('a row button keeps its slot when the row is in the library', () => {
  // Both are plain class selectors (:is() of single classes weighs one), so the weight is the class count.
  const weight = (sel) => (sel.replace(/:is\([^)]*\)/g, '.x').match(/\.[\w-]+/g) || []).length;
  const reset = /([^{}]*:is\([^)]*\.like-btn\)) \{[^}]*position: relative; inset: auto/.exec(css['responsive.css']);
  assert.ok(reset, 'the reset is gone');
  const shift = /(\.card\.in-library \.like-btn) \{ right: 100px/.exec(read('frontend/partials/00-head.html'));
  assert.ok(shift && weight(reset[1]) > weight(shift[1]), `${reset[1].trim()} loses to ${shift?.[1]}`);
});

test('the page is declared dark, and a preset tag is not overruled by the plain chip', () => {
  assert.match(css['variables.css'], /color-scheme: dark/);
  assert.match(css['variables.css'], /accent-color: var\(--accent\)/);
  assert.match(css['pages.css'], /\.tag-chip\.tag-chip-preset \{[^}]*color: var\(--accent\)/);
  assert.match(css['pages.css'], /@media \(hover: hover\) \{\s*\.tag-chip:hover/);
});
