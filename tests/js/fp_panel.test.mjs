// The side panel of the full player (fppanel.js): "Add all", paging and the search over
// slow or failing answers. The real panel, queue and classic engine under a small fake DOM.
//   node --test tests/js/fp_panel.test.mjs
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const byId = new Map();
class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.on = {}; this.dataset = {}; this.attrs = {};
    this.style = { setProperty() {} }; this.className = ''; this._text = ''; this.value = ''; this.hidden = false;
    this.scrollTop = 0; this.clientHeight = 300;
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = {
      contains: (c) => names().includes(c),
      add: (...c) => { this.className = [...new Set([...names(), ...c])].join(' '); },
      remove: (...c) => { this.className = names().filter((n) => !c.includes(n)).join(' '); },
      toggle: (c, on) => this.classList[on ? 'add' : 'remove'](c),
    };
  }
  get scrollHeight() { return this.children.length * 56; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children.at(-1) || null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(t) { this._text = t; this.children = []; }
  append(...els) { for (const e of els) { e.remove(); e.parent = this; this.children.push(e); } }
  appendChild(e) { this.append(e); }
  insertBefore(e) { this.append(e); }
  before(e) { e.remove(); e.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, e); }
  replaceChildren(...els) { this._text = ''; this.children = []; this.append(...els); }
  replaceWith(e) { this.before(e); this.remove(); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(s) { return /^\.[\w-]+$/.test(s) ? this.all().filter((e) => e.classList.contains(s.slice(1))) : []; }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  contains(e) { return e === this || this.all().includes(e); }
  closest() { return null; }
  addEventListener(t, f) { (this.on[t] ||= []).push(f); }
  removeEventListener() {} setAttribute(k, v) { this.attrs[k] = v; } removeAttribute(k) { delete this.attrs[k]; } getAttribute(k) { return this.attrs[k] ?? null; }
  getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; }
  focus() {} blur() {} play() { return Promise.resolve(); } pause() {} load() {}
  fire(type) { for (const f of this.on[type] || []) f({ type, target: this, stopPropagation() {}, preventDefault() {} }); }
  click() { this.fire('click'); }
}
for (const id of ['fullPlayer', 'fpQueueSide', 'fppTabs', 'fppQueue', 'fpQueueList', 'fppSearch', 'fppLibrary', 'fppInput', 'fppSearchList', 'fppSearchSub',
  'fppLibraryList', 'fppLibrarySub', 'toastMsg', 'audioElement']) byId.set(`#${id}`, new El());
const at = (id) => byId.get(`#${id}`);

let F, Q, store, answer;         // answer(url) -> body, or throws
const posts = [], gets = [];
const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const T = (n) => ({ id: `id-${n}`, name: `song ${n}`, artist: 'x', type: 'track' });
const queued = () => store.playerQueue.map((t) => t.name);
const batches = () => posts.filter((u) => /add-and-download-batch/.test(u));
const pageOf = (n, next) => ({ tracks: Array.from({ length: 50 }, (_, i) => T(n + i)), total: 100, next_offset: next });

before(async () => {
  globalThis.window = globalThis;
  Object.assign(globalThis, { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {} }), history: { pushState() {}, back() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, Audio: El, location: { href: 'http://x/', origin: 'http://x', search: '' } });
  globalThis.document = { hidden: false, activeElement: null, body: new El(), documentElement: new El(), addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    createElement: (t) => new El(t), getElementById: (id) => byId.get(`#${id}`) || null, querySelector: (s) => byId.get(s) || null, querySelectorAll: () => [] };
  globalThis.fetch = async (url, o = {}) => {
    const write = o.method && o.method !== 'GET';
    (write ? posts : gets).push(String(url));
    let body = {}, ok = true;
    if (!write) { try { body = await answer(String(url)); } catch { ok = false; } }
    return { ok, status: ok ? 200 : 502, statusText: '', headers: { get: () => null }, json: async () => body };
  };
  process.on('unhandledRejection', () => {});
  ({ store } = await import('../../static/js/store.js'));
  Q = await import('../../static/js/queue.js');
  F = await import('../../static/js/fppanel.js');
  Q.setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
  at('fullPlayer').dataset.fpLayout = 'tabs';
  store.fullPlayerOpen = true;
  F.init();
});

let tracks;                      // what opening the playlist P answers
beforeEach(async () => {
  Object.assign(store, { playerQueue: ['a', 'b', 'c'].map(T), playerIndex: 0, shuffleEnabled: false, remoteTarget: null, remoteQueue: null,
    remoteDevices: {}, playlistMode: null });
  tracks = () => ['a', 'b'].map(T);
  answer = (url) => {
    if (/\/playlists$/.test(url)) return { playlists: [{ id: 'P', name: 'My list', songCount: 2 }, { id: 'R', name: 'Other', songCount: 2 }] };
    if (/\/playlist\/[PR]$/.test(url)) return Promise.resolve(tracks()).then((t) => ({ tracks: t }));
    return { tracks: [] };
  };
  F.showTab('library');
  await flush();
  posts.length = gets.length = 0;
});
const row = (name) => at('fppLibraryList').children.find((r) => r.querySelector('.fpp-title')?.textContent === name);
const addAll = (name) => row(name).querySelector('.fpp-btn');
const toast = () => at('toastMsg').textContent;

test('Add all while a named playlist plays: queued here, nothing written to that playlist', async () => {
  store.playlistMode = { id: 'P', name: 'My list' };
  addAll('My list').click();
  await flush();
  assert.deepEqual(queued(), ['song a', 'song b', 'song c', 'song a', 'song b']);
  assert.deepEqual(batches(), []);
  assert.match(toast(), /Added 2 tracks to the queue/);
});

test('a second press while the tracks are loading adds nothing, however long it takes', async () => {
  let done;
  tracks = () => new Promise((r) => { done = () => r(['a', 'b'].map(T)); });
  const btn = addAll('Other');
  btn.click();
  await flush(1100);
  btn.click();
  assert.ok(btn.classList.contains('fpp-done'), 'still locked after the first second');
  assert.match(toast(), /Loading Other/);
  F.showTab('search'); F.showTab('library');
  btn.classList.remove('fpp-done');              // the row was redrawn: a new button, no lock
  btn.click();
  done();
  await flush(1100);
  assert.equal(queued().length, 5);
  assert.equal(gets.filter((u) => /playlist\/R$/.test(u)).length, 1);
  assert.equal(btn.classList.contains('fpp-done'), false, 'free again');
});

test('the controlled device changed while the tracks were loading: they go nowhere', async () => {
  let done;
  tracks = () => new Promise((r) => { done = () => r([T('z')]); });
  store.remoteTarget = 'kitchen';
  addAll('Other').click();
  await flush();
  store.remoteTarget = null;
  done();
  await flush();
  assert.equal(queued().length, 3);
  assert.match(toast(), /Nothing added/);
});

test('the other device plays a named playlist: Add all is refused', async () => {
  store.remoteTarget = 'kitchen';
  store.remoteQueue = { queue: [], playlist_mode: { id: 'other', name: 'Dinner' } };
  addAll('My list').click();
  await flush();
  assert.deepEqual(gets, []);
  assert.match(toast(), /would be written into it/);
});

test('the other device plays its temp queue: Add all goes there', async () => {
  await flush(1100);                             // the row's button is locked for a second after the last press
  store.remoteTarget = 'kitchen';
  store.remoteQueue = { queue: [], playlist_mode: { id: 'T', name: '__upnext_x' } };
  addAll('My list').click();
  await flush();
  assert.equal(gets.length, 1);
});

test('a page that fails does not end the list', async () => {
  let down = true;
  answer = (url) => {
    if (!/offset=50/.test(url)) return pageOf(0, 50);
    if (down) throw new Error('502');
    return pageOf(50, null);
  };
  row('Downloaded tracks').click();
  await flush();
  const list = at('fppLibraryList');
  list.scrollTop = list.scrollHeight - 300;
  list.fire('scroll');
  await flush();
  assert.equal(list.querySelectorAll('.fpp-title').length, 50);
  const again = list.querySelector('.fpp-retry');
  assert.ok(again, 'it says so');
  const asked = gets.length;
  list.fire('scroll');
  await flush();
  assert.equal(gets.length, asked, 'scrolling alone does not hammer the server');
  down = false;
  again.click();
  await flush();
  assert.equal(list.querySelectorAll('.fpp-title').length, 100);
  assert.equal(list.querySelector('.fpp-retry'), null);
  at('fppLibrarySub').children[0].click();       // back
  await flush();
});

test('closed before the typed text was searched: reopening searches it', async () => {
  answer = (url) => ({ tracks: [T(new URL(url, 'http://x').searchParams.get('q'))], total: 1, next_offset: null });
  F.showTab('search');
  const input = at('fppInput'), shown = () => at('fppSearchList').querySelector('.fpp-title')?.textContent;
  input.value = 'one'; input.fire('input');
  await flush(320);
  assert.equal(shown(), 'song one');
  input.value = 'one more'; input.fire('input');
  store.fullPlayerOpen = false; F.onClose();
  await flush(320);
  store.fullPlayerOpen = true; F.onOpen();
  F.showTab('search');
  await flush();
  assert.equal(shown(), 'song one more');
});

test('a cover that does not load leaves a plain square', async () => {
  answer = () => ({ tracks: [{ ...T('q'), image: '/nope' }], total: 1, next_offset: null });
  const input = at('fppInput');
  F.showTab('search');
  input.value = 'art'; input.fire('input');
  await flush(320);
  const art = () => at('fppSearchList').querySelector('.fpp-art');
  assert.equal(art().tagName, 'IMG');
  art().fire('error');
  assert.equal(art().tagName, 'SPAN');
});
