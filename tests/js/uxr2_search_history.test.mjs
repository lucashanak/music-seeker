// UX review 2026-12-29, SEARCH-4: a search opened from a name keeps every place Back should
// reach. The real contextmenu / router / search / spotify modules under a fake DOM and history.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const els = new Map();
function el(sel) {
  const own = { style: { display: 'none' }, dataset: {}, value: '', textContent: '', innerHTML: '', files: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelectorAll: () => [], querySelector: (s) => $(`${sel} ${s}`), closest: () => null, children: [], childNodes: [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }) };
  return new Proxy(own, {
    get(t, k) {
      if (k === 'offsetParent') return t.style.display === 'none' || (PAGE[sel] && $(PAGE[sel]).style.display === 'none') ? null : {};
      if (k === 'parentNode' || k === 'parentElement') return $(`parent of ${sel}`);
      if (k in t) return t[k];
      return typeof k === 'string' ? () => undefined : undefined;
    },
  });
}
const PAGE = { '#artistDetail': '#pageSearch', '#albumDetail': '#pageSearch', '#showDetail': '#pageSearch', '#searchResults': '#pageSearch', '#importBanner': '#pageSearch', '#tagDetailView': '#pageDiscover', '#tagCloudView': '#pageDiscover' };
const $ = (sel) => { if (!els.has(sel)) els.set(sel, el(sel)); return els.get(sel); };

const listeners = {};
const entries = [{ guard: true }];
let at = 0;
const go = (n) => setTimeout(() => { at = Math.max(0, at + n); (listeners.popstate || []).forEach((f) => f({ state: entries[at] })); }, 0);
globalThis.history = {
  get state() { return entries[at]; },
  pushState(s) { entries.splice(++at, Infinity, s); }, replaceState(s) { entries[at] = s; },
  back() { go(-1); }, forward() { go(1); }, go,
};
const on = (t, f) => { (listeners[t] ||= []).push(f); };
const win = { addEventListener: on, removeEventListener() {}, scrollY: 0, innerHeight: 800, innerWidth: 1200,
  scrollTo(x, y) { win.scrollY = y; }, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { origin: 'http://x', href: 'http://x/', search: '', hash: '' } };
globalThis.window = win;
Object.assign(globalThis, { scrollTo: win.scrollTo, matchMedia: win.matchMedia, location: win.location, requestAnimationFrame: (f) => setTimeout(f, 0),
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ results: [], tracks: [], albums: [], genres: [] }) }),
  IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} }, Audio: class { addEventListener() {} } });
globalThis.document = { querySelector: (s) => (s.startsWith('.modal-overlay') || s === '.ctx-menu' ? null : $(s)), querySelectorAll: () => [], getElementById: (i) => $(`#${i}`),
  addEventListener() {}, removeEventListener() {}, createElement: (t) => el(`new-${t}`), createDocumentFragment: () => el('frag'), body: el('body'), documentElement: el('html'), activeElement: null, visibilityState: 'visible' };

const { store } = await import('../../static/js/store.js');
const router = await import('../../static/js/router.js');
const search = await import('../../static/js/search.js');
const spotify = await import('../../static/js/spotify.js');
const cm = await import('../../static/js/contextmenu.js');
const imports = await import('../../static/js/playlistimport.js');
router.setCloseHandlers({ closeArtistDetail: spotify.closeArtistDetail, closeAlbumDetail: spotify.closeAlbumDetail, closeShowDetail: spotify.closeShowDetail,
  closeTagDetail: () => { $('#tagDetailView').style.display = 'none'; $('#tagCloudView').style.display = ''; } });
router.initRouter ? router.initRouter() : router.init();
imports.init();

const settle = () => new Promise((r) => setTimeout(r, 40));
const back = async () => { history.back(); await settle(); };
const shown = (s) => $(s).offsetParent !== null;
async function start(page) {
  entries.splice(0, Infinity, { guard: true }); at = 0;
  store.currentPage = ''; store.genreOpen = false; store.searchType = 'track';
  $('#searchInput').value = 'first'; $('#importBanner').style.display = 'none';
  router.switchPage('search'); if (page !== 'search') router.switchPage(page);
  await settle();
}
const ALBUM = { name: 'Fresh', id: '7', artist: 'A' };

test('an album opened from Discover, then a name search: one Back is Discover', async () => {
  await start('discover');
  await cm.showAlbum(ALBUM); await settle();
  assert.ok(shown('#albumDetail') && store.currentPage === 'search');
  await cm.showArtist({ name: 'A' }); await settle();
  assert.ok(!shown('#albumDetail') && shown('#searchResults'));
  assert.equal($('#searchInput').value, 'A');
  assert.deepEqual(entries.slice(1).map((e) => e.page), ['search', 'discover', 'search']);
  await back();
  assert.equal(store.currentPage, 'discover');
});

test('the same with a second page opened over the album: the lowest one knows where from', async () => {
  await start('discover');
  await cm.showAlbum(ALBUM); await settle();
  await cm.showArtist({ name: 'B', id: '3' }); await settle();
  await cm.showArtist({ name: 'A' }); await settle();
  await back();
  assert.equal(store.currentPage, 'discover');
});

test('from an album opened from a genre page: Back is that genre page again', async () => {
  await start('discover');
  $('#tagCloudView').style.display = 'none'; $('#tagDetailView').style.display = '';
  history.pushState({ layer: 'tagDetail' }, '');
  await cm.showAlbum(ALBUM); await settle();
  await cm.showArtist({ name: 'A' }); await settle();
  assert.equal(store.currentPage, 'search');
  await back();
  assert.equal(store.currentPage, 'discover');
  assert.ok(shown('#tagDetailView') && !shown('#tagCloudView'));
});

test('from an album over scrolled results: query, type and scroll come back', async () => {
  await start('search');
  win.scrollY = 640;
  await cm.showAlbum(ALBUM); await settle();
  await cm.showArtist({ name: 'A' }); await settle();
  assert.equal(store.searchType, 'artist');
  await back();
  assert.equal($('#searchInput').value, 'first');
  assert.equal(store.searchType, 'track');
  assert.equal(win.scrollY, 640);
});

test('from the genre chart: Back opens the chart again', async () => {
  await start('search');
  history.pushState({ layer: 'genre', genre: { id: 5, name: 'Pop' } }, '');
  store.genreOpen = true; $('#searchInput').value = '';
  await cm.showArtist({ name: 'A' }); await settle();
  assert.equal(store.genreOpen, false);
  await back();
  assert.equal(store.genreOpen, true);
  assert.equal(history.state.layer, 'genre');
});

test('a followed name takes the import banner away; Back to the link brings it back', async () => {
  await start('search');
  const link = 'https://www.deezer.com/playlist/908622995';
  $('#searchInput').value = link;
  assert.equal(imports.refreshBanner(), true);
  assert.ok(!shown('#searchResults'));
  await cm.showArtist({ name: 'A' }); await settle();
  assert.ok(!shown('#importBanner') && shown('#searchResults'));
  await cm.showArtist({ name: 'B', id: '3' }); await settle();
  await back();
  assert.ok(shown('#searchResults'), 'a later Back does not hide the results again');
  await back();
  assert.equal($('#searchInput').value, link);
  assert.ok(shown('#importBanner') && !shown('#searchResults'));
});
