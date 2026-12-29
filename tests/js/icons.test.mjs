// UX review 2026-12-29, wave 3: one icon set, one icon per action, one wording.
// Run: node --test tests/js/icons.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

globalThis.document = {
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener() {},
  createElement: () => ({ dataset: {}, className: '', textContent: '', style: {} }),
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { icon, iconLabel, paintFollow, ICON_NAMES } = await import('../../static/js/icons.js');
const { buildActionsFor } = await import('../../static/js/contextmenu.js');
const { store } = await import('../../static/js/store.js');

const ROOT = new URL('../../', import.meta.url);
const read = (f) => readFileSync(new URL(f, ROOT), 'utf8');
const files = (dir, ext) => readdirSync(new URL(dir, ROOT)).filter(f => f.endsWith(ext)).map(f => dir + f);
const nameOf = (svg) => /data-ico="(\w+)"/.exec(svg)?.[1];
const labelled = (acts) => Object.fromEntries(acts.filter(a => !a.divider).map(a => [a.label, nameOf(a.icon)]));

test('every icon a module asks for exists', () => {
  const asked = files('static/js/', '.js').flatMap(f => [...read(f).matchAll(/\bicon(?:Label)?\('(\w+)'/g)].map(m => [f, m[1]]));
  assert.ok(asked.length > 40);
  assert.deepEqual(asked.filter(([, n]) => !ICON_NAMES.includes(n)), []);
  assert.equal(icon('nope'), '');
});

test('a partial carries the same drawing as the module', () => {
  let n = 0;
  for (const f of files('frontend/partials/', '.html')) {
    for (const [svg, name] of read(f).matchAll(/<svg class="hero-ico" data-ico="(\w+)"[^]*?<\/svg>/g)) { n++; assert.equal(svg, icon(name, 16, 'hero-ico'), `${f}: ${name}`); }
  }
  assert.ok(n >= 9, String(n));
});

test('menus take their icons from the set, never a glyph or an emoji', () => {
  for (const f of files('static/js/', '.js')) {
    assert.doesNotMatch(read(f), /\bicon: '(?:&|\+|[^\x00-\x7f])[^']*', *(?:onClick|danger|disabled|label)/, f);
    assert.doesNotMatch(read(f), /label: [^\n]*, icon: '/, f);
  }
});

test('queue and playlist never share an icon, in any menu', () => {
  store.playerQueue = [{ name: 'A', artist: 'X' }]; store.playerIndex = 0;
  const menus = [
    buildActionsFor({ name: 'T', artist: 'X', album: 'L' }, 'track'),
    buildActionsFor({ name: 'T', artist: 'X' }, 'recommendation', { recIndex: 0 }),
    buildActionsFor({ name: 'L', artist: 'X', type: 'album' }, 'album'),
    buildActionsFor({ name: 'P', type: 'playlist' }, 'playlist'),
  ].map(labelled);
  for (const m of menus) {
    assert.ok(Object.values(m).every(Boolean), JSON.stringify(m));
    for (const [label, ico] of Object.entries(m)) {
      assert.equal(ico === 'queueAdd', /to queue$/.test(label), label);
      assert.equal(ico === 'playlistAdd', /to playlist…$/.test(label), label);
    }
  }
  assert.equal(menus[0]['Go to artist'], 'artist');
  assert.equal(menus[0]['Go to album'], 'album');
});

test('following an artist is a person, liking a song is a heart', () => {
  const artist = { id: 'a1', name: 'X', type: 'artist' };
  store.favoritedArtistIds = new Set();
  const off = labelled(buildActionsFor(artist, 'artist'));
  store.favoritedArtistIds = new Set(['a1']);
  const on = labelled(buildActionsFor(artist, 'artist'));
  assert.equal(off.Follow, 'follow'); assert.equal(on.Unfollow, 'unfollow'); assert.ok(off['Go to artist']);
  assert.equal(labelled(buildActionsFor({ name: 'T', artist: 'X' }, 'track')).Like, 'heart');
});

test('a follow button says its state in words, title and class', () => {
  const cls = new Set(), attrs = {};
  const btn = { style: {}, classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) }, setAttribute: (k, v) => { attrs[k] = v; } };
  paintFollow(btn, true);
  assert.equal(btn.innerHTML, iconLabel('following', 'Following'));
  assert.equal(btn.title, 'Unfollow'); assert.ok(cls.has('following'));
  paintFollow(btn, false, { iconOnly: true });
  assert.equal(btn.innerHTML, icon('follow', 18));
  assert.equal(attrs['aria-label'], 'Follow this artist'); assert.ok(!cls.has('following')); assert.equal(btn.style.color, '');
  paintFollow(null, true);
});

test('one wording per action, in sentence case', () => {
  const text = [...files('frontend/partials/', '.html'), ...files('static/js/', '.js')].map(f => [f,
    read(f).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')]);
  for (const [f, s] of text) {
    assert.doesNotMatch(s, /(?:>|; ?|'|\+ )(?:Play All|Add All|Play Now|Add to Queue|Queue all|Download All|Delete from Library|Remove from Library|Show artist|Show album|Open artist)\b/, f);
  }
});

test('the search types say which one is on', () => {
  const types = [...read('frontend/partials/30-search.html').matchAll(/data-type="(\w+)" aria-pressed="(\w+)"/g)].map(m => [m[1], m[2]]);
  assert.equal(types.length, 7);
  assert.deepEqual(types.filter(([, on]) => on === 'true'), [['all', 'true']]);
});
