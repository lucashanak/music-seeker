// Liked Songs with the tempo bar: what its play buttons start, and that a like does not
// reset a chosen tempo. The real library.js, bpm.js and upnext.js over a small fake DOM.
// Run: node --test tests/js/liked_tempo.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const isClass = (q) => /^(?::scope > )?\.([\w-]+)$/.exec(q)?.[1];
class El {
  constructor() {
    this.kids = []; this.dataset = {}; this.style = { setProperty() {}, removeProperty() {} }; this.attrs = {}; this.on = {}; this.found = new Map(); this.className = ''; this.checked = true; this.value = '';
    this.classList = {
      list: () => this.className.split(' ').filter(Boolean),
      contains: (c) => this.classList.list().includes(c),
      add: (c) => { if (!this.classList.contains(c)) this.className += ` ${c}`; },
      remove: (c) => { this.className = this.classList.list().filter(x => x !== c).join(' '); },
      toggle: (c, v) => (v ? this.classList.add(c) : this.classList.remove(c)),
    };
  }
  set innerHTML(v) { this.html = v; this.kids = []; this.found.clear(); }
  get innerHTML() { return this.html || ''; }
  get isConnected() { return !!this.parentNode; }
  _put(k, i = this.kids.length) { this.kids.splice(i, 0, k); k.parentNode = this; return k; }
  appendChild(k) { return this._put(k); }
  append(...k) { k.forEach(x => this._put(x)); }
  prepend(k) { this._put(k, 0); }
  insertBefore(k, ref) { return this._put(k, Math.max(0, this.kids.indexOf(ref))); }
  after(k) { this.parentNode._put(k, this.parentNode.kids.indexOf(this) + 1); }
  remove() { if (this.parentNode) { this.parentNode.kids.splice(this.parentNode.kids.indexOf(this), 1); this.parentNode = null; } }
  walk() { return this.kids.flatMap(k => (k instanceof El ? [k, ...k.walk()] : [])); }
  play() { return Promise.resolve(); } pause() {} load() {}
  querySelectorAll(q) {
    const in_ = /^(#[\w-]+) (\.[\w-]+)$/.exec(q);
    if (in_) return this.querySelector(in_[1]).querySelectorAll(in_[2]);
    const cls = q.split(',').map(x => isClass(x.trim()));
    if (cls.some(c => !c)) return [];
    return this.walk().filter(e => cls.some(c => e.classList.contains(c)));
  }
  // Parts written as innerHTML are made up on demand; what a test asks "is it there?" is looked up.
  querySelector(q) {
    const hit = this.querySelectorAll(q)[0];
    if (hit || /bpm-filter|bpm-badge|energy-badge/.test(q)) return hit || null;
    if (!this.found.has(q)) { const e = new El(); e.parentNode = this; this.found.set(q, e); }
    return this.found.get(q);
  }
  addEventListener(t, f) { (this.on[t] ||= []).push(f); }
  removeEventListener() {}
  dispatchEvent(e) { (this.on[e.type] || []).forEach(f => f(e)); }
  setAttribute(a, v) { this.attrs[a] = v; }
  getAttribute(a) { return this.attrs[a] ?? null; }
  removeAttribute(a) { delete this.attrs[a]; }
  hasAttribute(a) { return a in this.attrs; }
  closest() { return null; } contains() { return false; } focus() {} matches() { return false; }
  click() { this.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {}, target: this }); }
}

const doc = new El();
Object.assign(doc, { body: new El(), documentElement: new El(), createElement: () => new El(), createTextNode: () => new El(), createDocumentFragment: () => new El() });
doc.getElementById = (id) => doc.querySelector('#' + id);
const win = new El();
globalThis.document = doc;
globalThis.window = globalThis;
globalThis.addEventListener = (t, f) => win.addEventListener(t, f);
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = (e) => win.dispatchEvent(e);
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.history = { pushState() {}, replaceState() {}, state: null };
globalThis.location = { href: 'http://test/', origin: 'http://test', hash: '', search: '', pathname: '/' };
globalThis.scrollTo = () => {};
globalThis.IntersectionObserver = class { observe() {} disconnect() {} };

const song = (n) => ({ name: n, artist: 'A', id: n, type: 'track' });
const BPM = { one: 60, two: 100, three: 70, four: 65, five: 110 };
let likes = ['one', 'two', 'three'].map(song);
const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url), m = opts.method || 'GET';
  calls.push(`${m} ${u}`);
  let body = {};
  if (u.includes('/library/likes')) body = { tracks: likes };
  else if (u.includes('/bpm/lookup-by-name')) body = { tracks: JSON.parse(opts.body).tracks.map(t => ({ ...t, bpm: BPM[t.name], confidence: 0.9 })) };
  else if (u.includes('/library/check')) body = { results: [] };
  else if (u.includes('/library/upnext')) body = { id: 'UP', name: '__upnext_t', tracks: [] };
  return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
};

const { store } = await import('../../static/js/store.js');
const active = await import('../../static/js/player_active.js');
const lib = await import('../../static/js/library.js');
const { loadLikes } = await import('../../static/js/likes.js');
const settle = () => new Promise(r => setTimeout(r, 30));

lib.init();
await lib.openLikedSongs();
await settle();
const box = doc.querySelector('#likedSongsTracks');
const bar = () => box.parentNode.querySelector(':scope > .bpm-filter');
const shown = () => box.querySelectorAll('.card').filter(c => c.style.display !== 'none').map(c => JSON.parse(c.dataset.item).name);
const choose = (min, max) => {
  bar().querySelector('#bpmMin').value = String(min); bar().querySelector('#bpmMax').value = String(max);
  bar().querySelector('#bpmMin').dispatchEvent({ type: 'input' });
};

test('the bar is there and filters', () => {
  assert.ok(bar());
  choose(0, 75);
  assert.deepEqual(shown(), ['one', 'three']);
});

for (const [what, press, want] of [
  ['Play filtered', () => bar().querySelector('#bpmPlayFiltered').click(), ['one', 'three']],
  ['Play slow to fast', () => bar().querySelector('#bpmPlayRamp').click(), ['one', 'three']],
  ['Shuffle', () => doc.querySelector('#shuffleLikedSongs').click(), ['one', 'three']],
  ['Play All', () => doc.querySelector('#playLikedSongs').click(), ['one', 'three']],
]) {
  test(`${what} does not leave a playlist played before bound to the queue`, async () => {
    store.playlistMode = { id: 'X', name: 'My playlist' };
    store.playerQueue = []; calls.length = 0;
    press();
    await settle();
    assert.deepEqual(store.playerQueue.map(t => t.name).sort(), want);
    assert.equal(store.playlistMode?.id, 'UP');   // "Add to queue" writes into this one
    assert.ok(!calls.some(c => c.includes('/playlist/X')), calls.join('\n'));
  });
}

test('Queue all and a selection\'s Add to queue never write into the saved playlist that plays', async () => {
  (await import('../../static/js/queue.js')).setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
  const list = doc.querySelector('#libraryTracks');
  for (const n of ['one', 'two']) { const c = new El(); c.className = 'card'; c.dataset.item = JSON.stringify(song(n)); list.appendChild(c); }
  Object.assign(store, { playlistMode: { id: 'X', name: 'My playlist' }, playerQueue: [song('five')], playerIndex: 0 });
  calls.length = 0;
  doc.querySelector('#queueLibPlaylist').click();
  await settle();
  assert.deepEqual(store.playerQueue.map(t => t.name), ['five', 'one', 'two']);
  assert.ok(store.playerQueue.slice(1).every(t => t.desk), 'marked: not rows of that playlist');
  assert.ok(!calls.some(c => c.includes('/playlist/X')), calls.join('\n'));
  // A controlled device writes what it is sent into the saved playlist it plays: refused.
  const sent = [];
  const send = doc.dispatchEvent;
  doc.dispatchEvent = (e) => { sent.push(e.type); };
  try {
    store.remoteTarget = 'kitchen';
    store.remoteQueue = { playlist_mode: { id: 'Y', name: 'Party' } };
    doc.querySelector('#queueLibPlaylist').click();
    await settle();
    assert.ok(!sent.includes('remote:enqueue'));
    store.remoteQueue = { playlist_mode: { id: 'Z', name: '__upnext_x' } };
    doc.querySelector('#queueLibPlaylist').click();
    await settle();
    assert.ok(sent.includes('remote:enqueue'));
  } finally { doc.dispatchEvent = send; Object.assign(store, { remoteTarget: null, remoteQueue: null, playlistMode: null }); }
});

test('saving or deleting a clip tells the open Library; reading clips does not', async () => {
  const { apiJson } = await import('../../static/js/api.js');
  let n = 0;
  window.addEventListener('librarychange', () => { n++; });
  await apiJson('/api/clips');
  await apiJson('/api/clips/source?name=a');
  assert.equal(n, 0);
  await apiJson('/api/clips', { method: 'POST', body: {} });
  await apiJson('/api/clips', { method: 'DELETE', body: {} });
  assert.equal(n, 2);
});

test('a like while a tempo is chosen keeps the tempo, and takes the new song in by its BPM', async () => {
  const before = bar();
  likes = ['five', 'four', 'one', 'two', 'three'].map(song);
  await loadLikes(true);
  window.dispatchEvent({ type: 'likeschange' });
  assert.deepEqual(shown(), ['one', 'three']);   // at once; the new songs' BPM is not known yet
  await settle();
  assert.equal(bar(), before);
  assert.deepEqual(shown(), ['four', 'one', 'three']);
});

test('opening Liked Songs again starts at All', async () => {
  const before = bar();
  await lib.openLikedSongs();
  await settle();
  assert.notEqual(bar(), before);
  assert.equal(shown().length, 5);
});
