// UX review 2026-12-29, Library wave 2: the shared playlist menu and the place a row
// names in an energy order. Run: node --test tests/js/library_menu.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = {
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {},
  createElement: () => ({ dataset: {}, className: '', textContent: '' }),
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { playlistMenuActions } = await import('../../static/js/libmenu.js');
const { markShownPositions } = await import('../../static/js/plenergy.js');

const KEYS = ['play', 'queue', 'edit', 'cover', 'duplicate', 'merge', 'share', 'remove'];
const handlers = Object.fromEntries(KEYS.map(k => [k, () => k]));
const items = (a) => a.filter(x => !x.divider);

test('every action has a label and runs its own handler', () => {
  const list = items(playlistMenuActions(handlers));
  assert.deepEqual(list.map(a => a.onClick()), KEYS);
  assert.ok(list.every(a => a.label && a.icon));
  assert.deepEqual(list.filter(a => a.danger).map(a => a.label), ['Delete playlist']);
});

test('the hero menu is the list menu without the hero\'s own two buttons', () => {
  const words = (a) => items(a).map(x => `${x.icon} ${x.label}`);
  const list = words(playlistMenuActions(handlers));
  assert.deepEqual(words(playlistMenuActions(handlers, { inHero: true })), list.slice(2));
  assert.ok(!playlistMenuActions(handlers, { inHero: true })[0].divider);
});

// A row: .song-info with prepended children, and a play button with attributes.
function row(name) {
  const kids = [];
  const attrs = {};
  const info = { prepend: (s) => { s.remove = () => kids.splice(kids.indexOf(s), 1); kids.unshift(s); } };
  const btn = {
    dataset: {}, hasAttribute: (a) => a in attrs, setAttribute: (a, v) => { attrs[a] = v; }, removeAttribute: (a) => { delete attrs[a]; },
  };
  return {
    kids, attrs, dataset: { item: JSON.stringify({ name }) },
    querySelector: (q) => ({ '.song-info': info, '.card-play-btn': btn, '.es-pos': kids[0] || null })[q] || null,
  };
}

test('a row names its place in the SHOWN order, once, and forgets it in playlist order', () => {
  const rows = [row('A'), row('B'), row('C')];
  markShownPositions(rows, [2, 0, 1]);
  markShownPositions(rows, [1, 0, 2]);   // a re-sort replaces the marks
  assert.deepEqual(rows.map(r => r.kids.map(k => k.textContent.slice(0, 6))), [['2 of 3'], ['1 of 3'], ['3 of 3']]);
  assert.match(rows[1].attrs['aria-label'], /^Play B, 1 of 3/);
  markShownPositions(rows, null);
  assert.ok(rows.every(r => !r.kids.length && !('aria-label' in r.attrs)));
});

// Chromium never asks again for a module whose import failed, so library.js fetches the
// tab-only files first. A new import in mixes.js / plmanager.js must join that list.
test('the files fetched before a lazy tab are all the start-up graph does not load', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (f) => readFileSync(new URL(`../../static/js/${f}`, import.meta.url), 'utf8');
  const deps = (f) => [...read(f).matchAll(/^(?:import|export|\})[^\n]*?from '\.\/([\w-]+\.js)'|^import '\.\/([\w-]+\.js)'/gm)].map(m => m[1] || m[2]);
  const graph = (start, seen = new Set()) => { if (!seen.has(start)) { seen.add(start); deps(start).forEach(d => graph(d, seen)); } return seen; };
  const startup = graph('app.js');
  assert.ok(startup.has('library.js') && startup.has('spotify.js') && startup.has('podcasts.js') && startup.has('favorites.js'));
  const lib = read('library.js');
  for (const [tab, entry] of [['mixes', 'mixes.js'], ['manager', 'plmanager.js']]) {
    const listed = [...new RegExp(`${tab}: \\[([^\\]]*)\\]`).exec(lib)[1].matchAll(/\.\/([\w-]+\.js)/g)].map(m => m[1]);
    const missing = [...graph(entry)].filter(f => !startup.has(f) && !listed.includes(f));
    assert.deepEqual(missing, [], tab);
  }
});
