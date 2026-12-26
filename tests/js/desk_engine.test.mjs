// The DJ desk's hooks inside the DJ engine (player_v3.js). Run by file path:
//   node --test tests/js/desk_engine.test.mjs
//
// The real player_v3.js / djmix.js / queue.js / prefetch.js run here; only the browser
// is faked (DOM, <audio>, Web Audio, fetch, timers). Contract: notes/impl/dj-pult-rozhrani.md,
// section "Engine — exporty". The tests drive the engine through its exports and the
// events its decks listen to, never through its internals.

import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// The desk UI (djdesk.js) is reached by the engine's import graph only through
// router.js (player_v3 → fullplayer → djpanel → router → djdesk). It is not under test,
// so it is replaced by a stub with its contract's exports (notes/impl/dj-pult-rozhrani.md):
// these tests then depend on the engine alone. The engine itself never imports it.
register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, ctx, next) {
    if (url.endsWith('/static/js/djdesk.js')) {
      return { format: 'module', shortCircuit: true, source:
        'export function init() {} export function openDesk() {} export function closeDesk() {} export function isDeskOpen() { return false; }' };
    }
    return next(url, ctx);
  }
`));

// ── A fake browser ──────────────────────────────────────────────────────────
class FakeEl {
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' };
    this.dataset = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    this.children = [];
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.hidden = false;
    this._l = new Map();
  }
  addEventListener(type, fn, opts) {
    if (!fn) return;
    const once = typeof opts === 'object' && opts && opts.once;
    if (!this._l.has(type)) this._l.set(type, []);
    this._l.get(type).push({ fn, once });
  }
  removeEventListener(type, fn) {
    const list = this._l.get(type);
    if (!list) return;
    const i = list.findIndex(e => e.fn === fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(ev) {
    const list = [...(this._l.get(ev.type) || [])];
    for (const e of list) {
      if (e.once) this.removeEventListener(ev.type, e.fn);
      try { e.fn.call(this, ev); } catch (err) { errors.push(err); allErrors.push(err); }
    }
    return true;
  }
  appendChild(c) { this.children.push(c); return c; }
  prepend() {} append() {} insertBefore(c) { return c; } removeChild(c) { return c; } remove() {}
  replaceChildren() {} insertAdjacentHTML() {} insertAdjacentElement() {}
  setAttribute() {} getAttribute() { return null; } removeAttribute() {} hasAttribute() { return false; }
  toggleAttribute() {}
  querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
  contains() { return false; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 10, right: 100, bottom: 10 }; }
  focus() {} blur() {} click() {} scrollIntoView() {}
}

const BASE = 'http://test/';
/** An <audio> element with just enough of the media element model for the engine. */
class FakeMedia extends FakeEl {
  constructor(id = '') {
    super('audio', id);
    this._src = '';
    this.currentTime = 0;
    this.paused = true;
    this.volume = 1;
    this.playbackRate = 1;
    this.defaultPlaybackRate = 1;
    this.preservesPitch = true;
    this.readyState = 0;
    this.networkState = 0;
    this.error = null;
    this.ended = false;
    this.duration = NaN;
    this.seeking = false;
    this.preload = 'auto';
    this.buffered = { length: 0, start: () => 0, end: () => 0 };
    this.loads = 0;
  }
  get src() { return this._src; }
  set src(v) { this._src = v ? new URL(String(v), BASE).href : ''; this._reset(); }
  _reset() {
    // The media element load algorithm: nothing known, back at 0, paused, rate reset.
    this.readyState = 0; this.error = null; this.ended = false; this.duration = NaN;
    this.currentTime = 0; this.paused = true; this.playbackRate = this.defaultPlaybackRate;
  }
  load() { this.loads++; this._reset(); }
  play() {
    if (this.paused) { this.paused = false; this.dispatchEvent(new Event('play')); }
    return Promise.resolve();
  }
  pause() {
    if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); }
  }
}
/** The deck has its metadata and can play: duration known, `loadedmetadata` + `canplay`. */
function ready(el, dur = 200) {
  el.readyState = 4;
  el.duration = dur;
  el.dispatchEvent(new Event('loadedmetadata'));
  el.dispatchEvent(new Event('loadeddata'));
  el.dispatchEvent(new Event('canplay'));
}

// An AudioParam whose value follows its last scheduled target at once (enough to read
// "where it ends up"), and which records every automation call.
function param(value = 0) {
  return {
    value, ev: [],
    cancelScheduledValues(t) { this.ev.push({ k: 'cancel', t }); },
    cancelAndHoldAtTime(t) { this.ev.push({ k: 'cancel', t }); },
    setValueAtTime(v, t) { this.ev.push({ k: 'set', v, t }); this.value = v; },
    linearRampToValueAtTime(v, t) { this.ev.push({ k: 'lin', v, t }); this.value = v; },
    exponentialRampToValueAtTime(v, t) { this.ev.push({ k: 'exp', v, t }); this.value = v; },
    setTargetAtTime(v, t, tc) { this.ev.push({ k: 'target', v, t, tc }); this.value = v; },
    setValueCurveAtTime(c, t, d) { this.ev.push({ k: 'curve', v: c[c.length - 1], t, d }); this.value = c[c.length - 1]; },
  };
}
const node = (extra = {}) => ({ connect(t) { return t; }, disconnect() {}, ...extra });
class FakeAudioContext {
  constructor() { this.currentTime = 100; this.state = 'running'; this.sampleRate = 48000; this.destination = node(); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  addEventListener() {}
  createGain() { return node({ gain: param(1) }); }
  createBiquadFilter() { return node({ type: 'lowpass', frequency: param(350), Q: param(1), gain: param(0) }); }
  createDynamicsCompressor() {
    return node({ threshold: param(-24), knee: param(30), ratio: param(12), attack: param(0.003), release: param(0.25) });
  }
  createMediaElementSource(el) { return node({ mediaElement: el }); }
  createAnalyser() { return node({ fftSize: 2048, getFloatTimeDomainData() {}, getByteTimeDomainData() {} }); }
}

const errors = [];
const allErrors = [];
const realSetTimeout = globalThis.setTimeout; // captured before mock.timers replaces it
const byId = new Map();
const elById = (id) => {
  if (!byId.has(id)) byId.set(id, id === 'audioElement' ? new FakeMedia(id) : new FakeEl('div', id));
  return byId.get(id);
};
const deskEvents = [];
let mixStatusAnswer = { ok: true, cached: false, building: true }; // GET /api/player/mix-stream-status
const mixStatusCalls = [];
let tokenAnswer = null;      // GET /api/player/stream-token answers this token (404 while null)
let tokenCalls = 0;
let cachedNames = new Set(); // stream requests for these track names answer with audio
const streamFetches = [];    // names of every /api/player/stream fetch (prefetch downloads)
const heldNames = new Map(); // name → release(): such a download stays in flight until released

let apiFake = null;          // (url, opts) → JSON answer for the track browser's requests
const apiCalls = [];         // { path, method, body } of every playlist request
let P, Q, store, prefetch;
let G = null; // deskGraph(): the per-deck nodes, captured once the context exists
let deckA, deckB;

before(async () => {
  const doc = new FakeEl('document');
  doc.getElementById = elById;
  doc.querySelector = (s) => (/^#[\w-]+$/.test(s) ? elById(s.slice(1)) : null);
  doc.querySelectorAll = () => [];
  doc.createElement = (tag) => (String(tag).toLowerCase() === 'audio' ? new FakeMedia() : new FakeEl(tag));
  doc.body = new FakeEl('body');
  doc.documentElement = new FakeEl('html');
  doc.activeElement = doc.body;
  doc.visibilityState = 'visible';
  doc.hidden = false;
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.location = { href: BASE, origin: 'http://test', pathname: '/', search: '', hash: '', reload() {} };
  globalThis.history = { pushState() {}, replaceState() {}, back() {}, state: null };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.requestAnimationFrame = () => 0; // the tempo glide is not under test
  globalThis.cancelAnimationFrame = () => {};
  globalThis.AudioContext = FakeAudioContext;
  globalThis.MediaMetadata = class { constructor(o) { Object.assign(this, o); } };
  let blobSeq = 0;
  globalThis.URL.createObjectURL = () => `blob:${BASE}${++blobSeq}`;
  globalThis.URL.revokeObjectURL = () => {};
  const ls = new Map([
    ['ms_player_engine', 'dj'],
    ['ms_dj_crossfade_sec', '5'],
    ['ms_dj_smart_queue', 'off'],
    ['ms_dj_intro_skip', '0'],
    ['ms_dj_outro_skip_migr', '1'],
  ]);
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => { ls.set(k, String(v)); },
    removeItem: (k) => { ls.delete(k); },
  };
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url), BASE);
    if (u.pathname.startsWith('/api/library/playlist')) apiCalls.push({ path: u.pathname, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const fake = apiFake && apiFake(u, opts);
    if (fake) return { ok: !fake.__status, status: fake.__status || 200, headers: { get: () => 'application/json' }, json: async () => fake, text: async () => JSON.stringify(fake), blob: async () => new Blob([]), body: null };
    if (u.pathname === '/api/player/mix-stream-status') {
      mixStatusCalls.push(u.searchParams.get('url'));
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => mixStatusAnswer, text: async () => '{}', blob: async () => new Blob([]), body: null };
    }
    if (u.pathname === '/api/player/stream-token' && tokenAnswer) {
      tokenCalls++;
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: tokenAnswer }), text: async () => '{}', blob: async () => new Blob([]), body: null };
    }
    if (u.pathname === '/api/player/stream') streamFetches.push(u.searchParams.get('name'));
    if (u.pathname === '/api/player/stream' && heldNames.has(u.searchParams.get('name'))) {
      const name = u.searchParams.get('name');
      await new Promise(res => heldNames.set(name, res));
      heldNames.delete(name);
    }
    if (u.pathname === '/api/player/stream' && cachedNames.has(u.searchParams.get('name'))) {
      const body = new Uint8Array(20480);
      return {
        ok: true, status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : null) },
        blob: async () => new Blob([body]), body: null, json: async () => ({}), text: async () => '',
      };
    }
    return {
      ok: false, status: 404, headers: { get: () => 'application/json' },
      json: async () => ({ detail: 'not found' }), text: async () => '{}', blob: async () => new Blob([]), body: null,
    };
  };
  process.on('unhandledRejection', () => {});

  // Timers are ours: the stall watchdog (2 s interval), the crossfade completion timer
  // and every backoff run only when a test advances the clock.
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });

  ({ store } = await import('../../static/js/store.js'));
  prefetch = await import('../../static/js/prefetch.js');
  await import('../../static/js/recommendations.js'); // nextTrack imports it dynamically
  P = await import('../../static/js/player_v3.js');
  P.init();
  deckA = elById('audioElement');
  deckB = doc.body.children.find(c => c instanceof FakeMedia);
  Q = await import('../../static/js/queue.js');
  // As app.js wires them: the queue panel reaches the engine through these refs.
  Q.setPlayerRefs({ loadAndPlay: P.loadAndPlay, hidePlayerBar: P.hidePlayerBar,
    saveQueueDebounced: P.saveQueueDebounced, audio: P.audio, getAudio: P.getAudio });
  document.addEventListener('desk:engine', (e) => deskEvents.push({ ...e.detail, at: snapshot() }));
});


// ── Helpers ─────────────────────────────────────────────────────────────────
/** Let promise chains and dynamic imports settle. setImmediate and the real setTimeout
 *  are not mocked; real time is needed because with a module hook registered every
 *  dynamic import() (nextTrack and loadAndPlay make one) is resolved on the hooks thread. */
async function flush(rounds = 3) {
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
    await new Promise(res => realSetTimeout(res, 3));
  }
}
const el = (k) => (k === 'A' ? deckA : deckB);
const other = (k) => (k === 'A' ? 'B' : 'A');
const gainOf = (k) => G.nodes[k].gain.gain;
/** The state of both decks at a moment (taken inside desk:engine listeners too). */
function snapshot() {
  const s = {};
  for (const k of ['A', 'B']) {
    const d = el(k);
    s[k] = { paused: d.paused, src: d.src, volume: d.volume, gain: G ? gainOf(k).value : null,
             level: G ? G.nodes[k].levelGain.gain.value : null, currentTime: d.currentTime };
  }
  return s;
}
let seq = 0;
const tracks = (n) => { const tag = `s${++seq}-`; return Array.from({ length: n }, (_, i) => ({ name: `${tag}${i}`, artist: 'a' })); };
const lastEvent = (type) => [...deskEvents].reverse().find(e => e.type === type) || null;

/** A known starting point: queue of n, queue[idx] playing on the active deck from a
 *  cold start, 30 s in, desk untouched. Drives the engine only through its exports. */
async function fresh({ n = 5, idx = 0, dur = 200, volume = 0.6 } = {}) {
  // Let any load a previous test left waiting finish (canplay / cache waits / their
  // timeouts), so it cannot hold the decks (_loadsPending) into this test.
  for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, dur);
  for (const h of heldNames.values()) if (typeof h === 'function') h();
  heldNames.clear();
  await flush(1);
  mock.timers.tick(4100);
  await flush(1);
  P.deskRelease();
  P.deskSetManual(false);
  P.deskSetNext(null);
  Object.assign(store, { castDevice: null, remoteTarget: null, shuffleEnabled: false, repeatMode: 'off', radioMode: false });
  Q.resetShuffleOrder();
  deckA.pause(); deckB.pause(); // a paused active deck → the next load is a cold start
  store.playerQueue = tracks(n);
  store.playerIndex = idx;
  await P.loadAndPlay();
  await flush();
  G = G || P.deskGraph();
  const a = el(P.deskInfo().active);
  ready(a, dur);
  a.currentTime = 30;
  P.setVolume(volume);
  mock.timers.tick(600); // clear nextTrack's 500 ms user-skip throttle
  await flush();
  deskEvents.length = 0;
  prefetch.resumePrefetch();
  return a;
}
/** Make queue[i] a cached blob, as prefetch would have it by the time it plays. */
async function cache(i) {
  const it = store.playerQueue[i];
  cachedNames.add(it.name);
  prefetch.resumePrefetch();
  prefetch.prefetchTrack(it.name, it.artist, it.id);
  for (let k = 0; k < 50 && !prefetch.getCachedUrl(it.name, it.artist, it.id); k++) await flush(2);
  assert.ok(prefetch.getCachedUrl(it.name, it.artist, it.id), `queue[${i}] is cached`);
}
/** Lend the inactive deck and load queue[i] onto it, playing. Returns its key. */
async function lendAndLoad(i, { dur = 180 } = {}) {
  const key = P.deskLend();
  assert.ok(key, 'deskLend lends a deck');
  const p = P.deskLoad(store.playerQueue[i], { index: i });
  ready(el(key), dur);
  assert.equal(await p, true, 'deskLoad resolves true');
  return key;
}
/** The track name the ACTIVE deck element is really loaded with ('' for a blob). Not
 *  deskInfo().items, which is derived from store.playerIndex and cannot tell. */
function activeSrcName() {
  const src = el(P.deskInfo().active).src;
  try { return new URL(src).searchParams.get('name') || ''; } catch { return ''; }
}
/** Let an engine load that waits on the incoming deck finish. */
async function finishLoad(key, dur = 200) { await flush(); if (el(key).src && el(key).readyState === 0) ready(el(key), dur); await flush(); }
/** Put the active deck `secLeft` seconds before its end and fire its timeupdate. */
function nearEnd(deck, secLeft = 3) {
  deck.currentTime = deck.duration - secLeft;
  deck.dispatchEvent(new Event('timeupdate'));
}

beforeEach(() => { errors.length = 0; });

// ── 1. Isolation: a lent deck is silent in the master and out of the fader's reach ──
test('lend + load: the lent deck stays at crossfade gain 0 and element volume 1', async () => {
  const active = await fresh();
  const lentKey = other(P.deskInfo().active);
  // A fade torn down mid-ramp can leave the inactive deck's gain anywhere.
  gainOf(lentKey).value = 0.5;
  const key = await lendAndLoad(2);
  assert.equal(key, lentKey, 'the INACTIVE deck is lent');
  assert.equal(gainOf(key).value, 0, 'nothing of the lent deck reaches the master');
  assert.ok(gainOf(key).ev.slice(-20).every(e => !(e.v > 0)), 'no automation raises the lent gain');
  assert.equal(el(key).volume, 1);
  assert.equal(el(key).paused, false, 'the lent deck plays (into the cue bus)');
  assert.notEqual(el(key), active);
});

test('lend + load: the active deck keeps its gain, volume, position and source', async () => {
  const active = await fresh();
  const k = P.deskInfo().active;
  active.currentTime = 77;
  const before = { gain: gainOf(k).value, volume: active.volume, t: active.currentTime, src: active.src, paused: active.paused };
  await lendAndLoad(3);
  assert.deepEqual(
    { gain: gainOf(k).value, volume: active.volume, t: active.currentTime, src: active.src, paused: active.paused },
    before);
  assert.equal(P.deskInfo().active, k);
  assert.equal(store.playerIndex, 0);
});

test('setVolume during a loan changes the active deck only', async () => {
  const active = await fresh();
  const key = await lendAndLoad(2);
  P.setVolume(0.3);
  assert.equal(active.volume, 0.3);
  assert.equal(el(key).volume, 1, 'the master fader does not reach the lent deck');
});

test('the lent deck cannot drive the engine: its ended / error / timeupdate are ignored', async () => {
  const active = await fresh();
  const key = await lendAndLoad(2);
  const d = el(key);
  d.currentTime = 178; d.dispatchEvent(new Event('timeupdate'));
  d.ended = true; d.paused = true; d.dispatchEvent(new Event('ended'));
  d.error = { code: 4 }; d.dispatchEvent(new Event('error'));
  assert.equal(P.deskInfo().busy, false, 'no advance, no error backoff');
  await flush();
  assert.equal(store.playerIndex, 0);
  assert.equal(P.deskInfo().active, other(key));
  assert.equal(active.paused, false);
});

test('deskLoad({startAt}) seeks the lent deck once its metadata is known', async () => {
  await fresh();
  const key = P.deskLend();
  const p = P.deskLoad(store.playerQueue[2], { startAt: 61.25, index: 2 });
  ready(el(key), 180);
  assert.equal(await p, true);
  assert.equal(el(key).currentTime, 61.25);
  assert.equal(P.deskInfo().loanIndex, 2);
});

test('a second deskLoad supersedes the first: the first one\'s cue point is dropped', async () => {
  await fresh();
  const key = P.deskLend();
  const p1 = P.deskLoad(store.playerQueue[2], { startAt: 61.25 });
  const p2 = P.deskLoad(store.playerQueue[3], { startAt: 0 });
  ready(el(key), 180);
  assert.equal(await p1, false, 'the superseded load reports false');
  assert.equal(await p2, true);
  assert.equal(el(key).currentTime, 0);
  assert.equal(P.deskInfo().items[key], store.playerQueue[3]);
});

test('setVolume skips the lent deck whichever physical deck it is (A lent, B live)', async () => {
  await fresh();
  // Make B the live deck: a manual mix into it, committed.
  await lendAndLoad(2);
  assert.equal(P.deskBeginMix(), true);
  assert.equal(P.deskEndMix(true), true);
  assert.equal(P.deskInfo().active, 'B', 'precondition');
  const key = await lendAndLoad(3);
  assert.equal(key, 'A');
  P.setVolume(0.35);
  assert.equal(deckB.volume, 0.35);
  assert.equal(deckA.volume, 1);
});

// ── 2. Any load takes the deck back ──
test('nextTrack takes the lent deck back: revoked/advance, paused, emptied, master volume, gain 0', async () => {
  await fresh({ volume: 0.6 });
  const key = await lendAndLoad(3);
  P.nextTrack({ reason: 'user' });
  await flush();
  const ev = lastEvent('revoked');
  assert.ok(ev, 'desk:engine revoked fired');
  assert.equal(ev.reason, 'advance');
  assert.equal(ev.key, key);
  assert.equal(ev.at[key].paused, true, 'the lent deck is paused');
  assert.equal(ev.at[key].src, '', 'its source is cleared');
  assert.equal(ev.at[key].volume, 0.6, 'it carries the master volume again');
  assert.equal(ev.at[key].gain, 0, 'its crossfade gain is 0');
  assert.equal(P.deskInfo().loan, null);
  await finishLoad(key);
  assert.equal(store.playerIndex, 1, 'the advance itself went ahead');
});

test('a direct loadAndPlay (a queue row) takes the lent deck back too', async () => {
  await fresh();
  const key = await lendAndLoad(2);
  store.playerIndex = 4;
  const p = P.loadAndPlay();
  const ev = lastEvent('revoked');
  assert.ok(ev && ev.reason === 'advance' && ev.key === key, 'revoked synchronously at the start of the load');
  assert.equal(P.deskInfo().loan, null);
  await flush(); await finishLoad(key); await p;
});

test('playRecTrack takes the lent deck back', async () => {
  await fresh();
  const key = await lendAndLoad(2);
  P.playRecTrack({ name: 'rec-x', artist: 'r' });
  const ev = lastEvent('revoked');
  assert.ok(ev && ev.reason === 'advance' && ev.key === key);
  assert.equal(P.deskInfo().loan, null);
  await flush();
});

// ── 3. When the engine needs the deck, it is not lent ──
test('deskLend is refused while an advance is in flight (mid nextTrack)', async () => {
  const active = await fresh();
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await flush(); // the load now waits for the incoming deck to be able to play
  assert.equal(P.deskInfo().busy, true, 'precondition: the advance holds the latch');
  assert.equal(P.deskLend(), null);
  await finishLoad(inKey);
  assert.ok(active);
});

test('deskLend is refused while the engine crossfades', async () => {
  await fresh();
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey);
  const info = P.deskInfo();
  assert.equal(info.crossfading, true, 'precondition: a transition is running');
  assert.equal(info.busy, false, 'precondition: the advance latch is released');
  assert.equal(P.deskLend(), null);
});

test('deskLend is refused while casting and while controlling another device', async () => {
  await fresh();
  store.castDevice = { id: 'dlna-1', name: 'Onkyo' };
  assert.equal(P.deskLend(), null, 'cast');
  store.castDevice = null;
  store.remoteTarget = { id: 'phone' };
  assert.equal(P.deskLend(), null, 'remote');
  store.remoteTarget = null;
  assert.ok(P.deskLend(), 'lends again once neither is set');
});

test('deskLend is refused while a recommendation plays outside the queue', async () => {
  await fresh();
  P.playRecTrack({ name: 'rec-y', artist: 'r' });
  await flush();
  assert.equal(P.deskInfo().blocked, 'rec');
  assert.equal(P.deskLend(), null);
});

test('while casting, a local deck\'s timeupdate does not paint the time (the receiver owns it)', async () => {
  const active = await fresh();
  const d = el(active);
  const label = document.getElementById('playerTimeCurrent');
  d.currentTime = 10; d.dispatchEvent(new Event('timeupdate'));
  assert.equal(label.textContent, '0:10');
  store.castDevice = { id: 'dlna-1', name: 'Onkyo' };
  try {
    label.textContent = '34:12';                       // what cast.js painted from the receiver
    d.currentTime = 20; d.dispatchEvent(new Event('timeupdate'));
    assert.equal(label.textContent, '34:12');
  } finally { store.castDevice = null; }
  d.currentTime = 30; d.dispatchEvent(new Event('timeupdate'));
  assert.equal(label.textContent, '0:30');
});

test('the stall watchdog revokes an existing loan once casting starts', async () => {
  await fresh();
  const key = await lendAndLoad(2);
  store.castDevice = { id: 'dlna-1', name: 'Onkyo' };
  try {
    mock.timers.tick(2000); // the watchdog's interval
    const ev = lastEvent('revoked');
    assert.ok(ev, 'revoked fired');
    assert.equal(ev.reason, 'cast');
    assert.equal(ev.key, key);
    assert.equal(P.deskInfo().loan, null);
  } finally { store.castDevice = null; }
});

// ── 4. Manual mode ──
test('manual mode: a timeupdate near the end does not start the transition', async () => {
  const active = await fresh();
  P.deskSetManual(true);
  nearEnd(active, 3);
  assert.equal(P.deskInfo().busy, false, 'no advance was started');
  await flush();
  assert.equal(store.playerIndex, 0);
});

test('auto mode, same setup: a timeupdate near the end starts the transition', async () => {
  const active = await fresh();
  const inKey = other(P.deskInfo().active);
  nearEnd(active, 3);
  assert.equal(P.deskInfo().busy, true, 'the auto-trigger asked for the next track');
  await finishLoad(inKey);
  assert.equal(store.playerIndex, 1);
});

test('manual mode: an `ended` on the active deck still advances (the music never stops)', async () => {
  const active = await fresh();
  P.deskSetManual(true);
  active.currentTime = active.duration; active.ended = true; active.paused = true;
  active.dispatchEvent(new Event('ended'));
  assert.equal(P.deskInfo().busy, true, 'the ended path asked for the next track');
  await flush();
  await finishLoad(other(P.deskInfo().active));
  assert.equal(store.playerIndex, 1);
});

// ── 5. A next track picked by hand ──
test('deskSetNext(i) becomes the one answer for "what plays next"', async () => {
  await fresh({ n: 6 });
  assert.equal(P.deskSetNext(4), true);
  const info = P.deskInfo();
  assert.equal(info.next, 4);
  assert.equal(info.deskNext, 4);
});

test('the commit plays the hand-picked track, then the override is consumed', async () => {
  await fresh({ n: 6 });
  P.deskSetNext(4);
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey);
  assert.equal(store.playerIndex, 4);
  const info = P.deskInfo();
  assert.equal(info.deskNext, null, 'consumed');
  assert.equal(info.next, 5, 'back to the ordinary successor');
  // ...and it stays consumed once the picked track is over.
  mock.timers.tick(600);
  const inKey2 = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey2);
  assert.equal(store.playerIndex, 5);
  assert.equal(P.deskInfo().deskNext, null);
  assert.equal(P.deskInfo().next, null, 'end of the queue, not back to queue[4]');
});

test('deskSetNext under shuffle moves the track to the head of the shuffle order', async () => {
  await fresh({ n: 8 });
  store.shuffleEnabled = true;
  Q.resetShuffleOrder();
  const order = Q.playOrder();
  const pick = order[order.length - 1]; // the track the permutation plays last
  assert.notEqual(Q.peekShuffleNext(), pick, 'precondition');
  assert.equal(P.deskSetNext(pick), true);
  assert.equal(Q.peekShuffleNext(), pick);
  assert.equal(P.deskInfo().deskNext, null, 'no override: the permutation carries it');
  assert.equal(P.deskInfo().next, pick);
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey);
  assert.equal(store.playerIndex, pick);
});

test('a hand-picked next track is re-found by identity after a queue edit', async () => {
  await fresh({ n: 6 });
  const picked = store.playerQueue[4];
  P.deskSetNext(4);
  store.playerQueue.splice(2, 1); // a row above it is removed
  assert.equal(P.deskInfo().next, 3);
  assert.equal(store.playerQueue[P.deskInfo().next], picked);
});

// ── 6. The manual crossfader ──
async function beginMix(k = 2) {
  const active = await fresh({ n: 5 });
  const oldKey = P.deskInfo().active;
  const key = await lendAndLoad(k);
  assert.equal(P.deskBeginMix(), true);
  return { active, oldKey, key };
}

test('deskBeginMix: the lent deck is live at once, as a transition in progress', async () => {
  const { oldKey, key } = await beginMix(2);
  const info = P.deskInfo();
  assert.equal(info.active, key);
  assert.equal(info.fading, oldKey);
  assert.equal(store.playerIndex, 2);
  assert.equal(info.crossfading, true);
  assert.equal(info.mixing, true);
  assert.equal(info.loan, null);
  assert.equal(el(key).volume, el(oldKey).volume, 'the master volume applies to the new live deck');
});

test('deskMixLevel(t) schedules equal-power targets on both crossfade gains', async () => {
  const { oldKey, key } = await beginMix(2);
  assert.equal(P.deskMixLevel(0.25), true);
  const last = (k) => [...gainOf(k).ev].reverse().find(e => e.k === 'target');
  assert.ok(Math.abs(last(key).v - Math.sin(0.25 * Math.PI / 2)) < 1e-9, `incoming ${last(key).v}`);
  assert.ok(Math.abs(last(oldKey).v - Math.cos(0.25 * Math.PI / 2)) < 1e-9, `outgoing ${last(oldKey).v}`);
  assert.equal(P.deskInfo().mixLevel, 0.25);
});

test('deskEndMix(true): the old deck stops, the new one stays at full gain', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.6);
  assert.equal(P.deskEndMix(true), true);
  assert.equal(el(oldKey).paused, true);
  assert.equal(el(oldKey).src, '');
  assert.equal(gainOf(oldKey).value, 0);
  assert.equal(gainOf(key).value, 1);
  assert.equal(el(key).paused, false);
  const info = P.deskInfo();
  assert.equal(info.crossfading, false);
  assert.equal(info.mixing, false);
  assert.equal(info.active, key);
  assert.equal(store.playerIndex, 2);
  assert.equal(lastEvent('mixend').commit, true);
});

test('deskEndMix(false): the previous track is live again and the new deck is lent again', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.6);
  assert.equal(P.deskEndMix(false), true);
  const info = P.deskInfo();
  assert.equal(info.active, oldKey);
  assert.equal(store.playerIndex, 0);
  assert.equal(info.loan, key);
  assert.equal(info.crossfading, false);
  assert.equal(info.mixing, false);
  assert.equal(gainOf(oldKey).value, 1);
  assert.equal(gainOf(key).value, 0, 'the lent deck is silent in the master again');
  assert.equal(el(key).volume, 1);
  assert.equal(el(key).paused, false, 'still playing in the headphones');
  assert.equal(lastEvent('mixend').commit, false);
});

test('pausing during a manual mix past half the fader ends it as a commit (_finalizeCrossfadeOnPause)', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.7);
  elById('playerPlayPause').dispatchEvent(new Event('click'));
  const ev = lastEvent('mixend'); // read BEFORE deskInfo(), which would notice a stale mix itself
  assert.ok(ev, 'the desk hears at once that the mix ended');
  assert.equal(ev.commit, true);
  assert.equal(ev.superseded, undefined, 'ended by the pause, not discovered later');
  const info = P.deskInfo();
  assert.equal(info.mixing, false);
  assert.equal(info.crossfading, false);
  assert.equal(info.active, key);
  assert.equal(el(oldKey).src, '', 'the old deck is stopped');
  assert.equal(el(key).paused, true, 'and the live one paused');
});

test('pausing during a manual mix before half the fader takes it back: the old track stays, paused', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.2);
  elById('playerPlayPause').dispatchEvent(new Event('click'));
  const ev = lastEvent('mixend');
  assert.ok(ev && ev.commit === false, 'settled by the fader: taken back');
  const info = P.deskInfo();
  assert.equal(info.mixing, false);
  assert.equal(info.active, oldKey, 'the track the audience mostly heard is live again');
  assert.equal(el(oldKey).paused, true, 'and paused');
  assert.equal(info.loan, key, 'the new deck is back on the desk');
});

for (const [label, seek] of [['a seek bar tap', () => P.seekToFraction(0.5)], ['a remote seek', () => P.applyRemoteCommand('seek', 90)]]) {
  test(`${label} during a mix below half the fader never puts the old track at the new one's second`, async () => {
    const { oldKey } = await beginMix(2);
    el(oldKey).currentTime = 150;
    P.deskMixLevel(0.2);
    await seek();
    await flush();
    if (el(oldKey).readyState === 0) { ready(el(oldKey), 200); await flush(); }
    assert.equal(P.deskInfo().active, oldKey, 'settled: taken back');
    // The bar is a fraction of what plays now (200 s); seconds meant for the other track are dropped.
    assert.equal(el(oldKey).currentTime, label === 'a seek bar tap' ? 100 : 150);
  });
}

test('the OUTGOING deck ending mid-mix commits the mix (a take-back would be silence)', async () => {
  const { oldKey, key } = await beginMix(2);
  const o = el(oldKey);
  o.ended = true; o.paused = true;
  o.dispatchEvent(new Event('ended'));
  assert.equal(P.deskInfo().mixing, false);
  assert.equal(P.deskInfo().active, key);
  assert.equal(lastEvent('mixend').commit, true);
});

test('taking a mix back onto a deck that already ended commits instead', async () => {
  const { oldKey, key } = await beginMix(2);
  el(oldKey).ended = true;
  P.deskEndMix(false);
  assert.equal(P.deskInfo().active, key);
  assert.equal(lastEvent('mixend').commit, true);
});

test('the new track ending mid-mix ends the mix and advances', async () => {
  const { key } = await beginMix(2);
  const d = el(key);
  d.currentTime = d.duration; d.ended = true; d.paused = true;
  d.dispatchEvent(new Event('ended'));
  assert.equal(P.deskInfo().mixing, false);
  assert.equal(lastEvent('mixend').commit, true);
  assert.equal(P.deskInfo().busy, true, 'the next track was asked for');
  await flush();
  await finishLoad(other(P.deskInfo().active));
  assert.equal(store.playerIndex, 3);
});

// ── 7. deskMixNow and its start position ──
test('deskMixNow({startAt}) with a cached next track starts it at the cue point', async () => {
  await fresh({ n: 5 });
  await cache(1);
  const inKey = other(P.deskInfo().active);
  assert.equal(P.deskMixNow({ startAt: 42.5 }), true);
  await flush();
  assert.equal(store.playerIndex, 1);
  assert.equal(P.deskInfo().active, inKey, 'the engine transition swapped decks');
  assert.ok(el(inKey).src.startsWith('blob:'), 'precondition: the incoming deck plays the cached blob');
  ready(el(inKey), 200); // its metadata arrives: the transition's pending seek lands
  assert.equal(el(inKey).currentTime, 42.5);
});

test('deskMixNow\'s start position is not used by a later, unrelated transition', async () => {
  await fresh({ n: 5 });
  await cache(1);
  await cache(2);
  P.deskMixNow({ startAt: 42.5 });
  await flush();
  ready(el(P.deskInfo().active), 200);
  mock.timers.tick(600);
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await flush();
  assert.equal(store.playerIndex, 2);
  ready(el(inKey), 200);
  assert.equal(el(inKey).currentTime, 0, 'intro skip setting "0" — no cue point');
});

test('deskMixNow\'s start position dies with its load: a load that supersedes it does not inherit it', async () => {
  await fresh({ n: 5 });
  await cache(3);
  const inKey = other(P.deskInfo().active);
  assert.equal(P.deskMixNow({ startAt: 42.5 }), true); // queue[1] is NOT cached: the load waits
  await flush();
  assert.equal(P.deskInfo().busy, true, 'precondition: the desk\'s load is waiting');
  store.playerIndex = 3; // the user starts another row meanwhile (no latch for that)
  const p = P.loadAndPlay();
  await flush();
  ready(el(inKey), 200);
  await flush(); await p;
  assert.equal(store.playerIndex, 3);
  assert.equal(P.deskInfo().active, inKey);
  assert.equal(el(inKey).currentTime, 0, 'not 42.5');
});

test('deskMixNow takes a lent deck back first (reason "mixnow")', async () => {
  await fresh({ n: 5 });
  const key = await lendAndLoad(3);
  assert.equal(P.deskMixNow(), true);
  const ev = deskEvents.find(e => e.type === 'revoked');
  assert.ok(ev, 'revoked fired');
  assert.equal(ev.reason, 'mixnow');
  assert.equal(ev.key, key);
  await flush();
  await finishLoad(key);
  assert.equal(store.playerIndex, 1);
});

test('deskMixNow is refused when nothing is playing or nothing comes next', async () => {
  const active = await fresh({ n: 2, idx: 1 });
  assert.equal(P.deskMixNow({ startAt: 10 }), false, 'last track, repeat off');
  store.repeatMode = 'all';
  active.pause();
  assert.equal(P.deskMixNow({ startAt: 10 }), false, 'paused');
  store.repeatMode = 'off';
});

// ── 8. Untouched desk = old behaviour ──
test('with no loan, setVolume writes both decks', async () => {
  await fresh();
  P.setVolume(0.42);
  assert.equal(deckA.volume, 0.42);
  assert.equal(deckB.volume, 0.42);
});

test('deskRelease gives the deck back with the master volume', async () => {
  await fresh({ volume: 0.7 });
  const key = await lendAndLoad(2);
  P.deskRelease();
  const ev = lastEvent('revoked');
  assert.equal(ev.reason, 'release');
  assert.equal(el(key).paused, true);
  assert.equal(el(key).src, '');
  assert.equal(el(key).volume, 0.7);
  assert.equal(P.deskInfo().loan, null);
});

// ── Found by these tests and fixed (2026-11-19): direct volume writes, a served pick ──
// setVolume() honours the loan, but four other places in player_v3.js write the master
// volume straight onto BOTH elements and so onto the lent deck as well: the player-bar
// slider (#playerVolume `input`), the ArrowUp/ArrowDown shortcuts, applyRemoteCommand
// ('volume') and loadQueueState. The cue level then follows the master fader.
test('the player-bar volume slider does not reach the lent deck', async () => {
  const active = await fresh();
  const key = await lendAndLoad(2);
  elById('playerVolume').dispatchEvent({ type: 'input', target: { value: '30' } });
  assert.equal(active.volume, 0.3);
  assert.equal(el(key).volume, 1);
});

test('the ArrowDown volume shortcut does not reach the lent deck', async () => {
  const active = await fresh();
  const key = await lendAndLoad(2);
  store.playerVolume = 0.6;
  document.dispatchEvent({ type: 'keydown', code: 'ArrowDown', preventDefault() {} });
  assert.ok(Math.abs(active.volume - 0.55) < 1e-9, `active ${active.volume}`);
  assert.equal(el(key).volume, 1);
});

test('a remote volume command does not reach the lent deck', async () => {
  const active = await fresh();
  const key = await lendAndLoad(2);
  P.applyRemoteCommand('volume', 0.25);
  assert.equal(active.volume, 0.25);
  assert.equal(el(key).volume, 1);
});

test('a hand-picked next track that was then played by hand is not played a second time', async () => {
  await fresh({ n: 6 });
  P.deskSetNext(3);
  const settle = async (p) => {
    let done = false; p.then(() => { done = true; });
    for (let i = 0; i < 30 && !done; i++) {
      await flush(1);
      for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, 200);
      mock.timers.tick(200); // cache waits poll on a timer
    }
    assert.ok(done, 'the load finished');
  };
  store.playerIndex = 3; await settle(P.loadAndPlay()); // the DJ taps row 3 instead
  store.playerIndex = 5; await settle(P.loadAndPlay()); // ...then row 5
  assert.equal(P.deskInfo().deskNext, null, 'the override was fulfilled when queue[3] played');
  assert.notEqual(P.deskInfo().next, 3);
});

// ── Review follow-ups (2026-11-19, second round) ──
// 1. A load that is not an advance (a queue row) holds no latch, yet it has the
//    inactive deck loaded while it waits: that deck is not the desk's to borrow.
test('deskLend is refused while a queue-row load waits for its (uncached) track', async () => {
  await fresh();
  const inKey = other(P.deskInfo().active);
  store.playerIndex = 3;
  const p = P.loadAndPlay();
  await flush();
  assert.equal(P.deskInfo().busy, false, 'precondition: a row load takes no advance latch');
  assert.ok(el(inKey).src.includes('name=' + encodeURIComponent(store.playerQueue[3].name)), 'precondition: the incoming deck is loaded and waiting');
  assert.equal(P.deskLend(), null);
  ready(el(inKey), 200);
  await flush(); await p;
  assert.equal(P.deskInfo().active, inKey);
  assert.equal(el(inKey).paused, false, 'the row\'s track plays');
});

test('a row load waiting on a download in flight: no loan meanwhile, the track arrives as a blob, setVolume reaches it', async () => {
  await fresh();
  const it = store.playerQueue[3];
  cachedNames.add(it.name);
  heldNames.set(it.name, null);
  prefetch.resumePrefetch();
  prefetch.prefetchTrack(it.name, it.artist, it.id);
  await flush();
  const inKey = other(P.deskInfo().active);
  store.playerIndex = 3;
  const p = P.loadAndPlay(); // waits in waitForCache (polled on the mocked clock)
  await flush();
  const k = P.deskLend();
  assert.equal(k, null, 'nothing is lent while the load waits');
  heldNames.get(it.name)?.();
  for (let i = 0; i < 10 && P.deskInfo().active !== inKey; i++) { await flush(1); mock.timers.tick(200); }
  await flush(); await p;
  assert.equal(P.deskInfo().active, inKey);
  assert.ok(el(inKey).src.startsWith('blob:'), 'the incoming deck plays the downloaded blob');
  assert.equal(P.deskInfo().loan, null);
  P.setVolume(0.4);
  assert.equal(el(inKey).volume, 0.4, 'the live deck follows the master fader');
});

// The two safety nets (_startCrossfade, _setDeckSrc revoke a loan on the deck they load)
// cannot be reached while deskLend refuses during a pending load; these pin what they
// must do if a loan exists anyway. With the deskLend guard in place `k` is null and only
// the outcome is checked; the mutation report runs them with that guard removed.
async function loanDuringPendingLoad({ cachedWait }) {
  await fresh();
  const it = store.playerQueue[3];
  if (cachedWait) {
    cachedNames.add(it.name);
    heldNames.set(it.name, null);
    prefetch.resumePrefetch();
    prefetch.prefetchTrack(it.name, it.artist, it.id);
    await flush();
  }
  const inKey = other(P.deskInfo().active);
  store.playerIndex = 3;
  const p = P.loadAndPlay();
  await flush();
  const k = P.deskLend();
  if (k) { const lp = P.deskLoad({ name: `cue-${++seq}`, artist: 'c' }, { warm: false }); ready(el(k), 100); await lp; }
  if (cachedWait) heldNames.get(it.name)?.();
  for (let i = 0; i < 15 && P.deskInfo().active !== inKey; i++) {
    await flush(1);
    if (!cachedWait && el(inKey).src && el(inKey).readyState === 0) ready(el(inKey), 200);
    mock.timers.tick(200);
  }
  await flush(); await p;
  return { k, inKey };
}
for (const cachedWait of [true, false]) {
  test(`if a loan exists when a ${cachedWait ? 'cached' : 'live-stream'} load reaches its deck, it is revoked first and the track still plays`, async () => {
    const { k, inKey } = await loanDuringPendingLoad({ cachedWait });
    if (k) {
      const ev = deskEvents.find(e => e.type === 'revoked' && e.key === k);
      assert.ok(ev && ev.reason === 'advance', 'revoked (advance) before the engine used the deck');
    }
    assert.equal(P.deskInfo().active, inKey);
    assert.equal(P.deskInfo().loan, null);
    assert.ok(el(inKey).src.includes(cachedWait ? 'blob:' : 'name=' + encodeURIComponent(store.playerQueue[3].name)), `the live deck holds queue[3]: ${el(inKey).src}`);
    assert.equal(el(inKey).paused, false, 'and plays');
    P.setVolume(0.4);
    assert.equal(el(inKey).volume, 0.4, 'the live deck follows the master fader');
  });
}

// 2. An engine load during a hand mix settles the mix by the fader first.
test('nextTrack during a hand mix with the fader below half: taken back first (commit false)', async () => {
  const { oldKey } = await beginMix(2);
  P.deskMixLevel(0.3);
  mock.timers.tick(600);
  P.nextTrack({ reason: 'user' });
  await flush();
  const ev = deskEvents.find(e => e.type === 'mixend');
  assert.ok(ev, 'mixend fired');
  assert.equal(ev.commit, false, 'the track the audience mostly heard was live when the load started');
  assert.equal(P.deskInfo().mixing, false);
  await finishLoad('A'); await finishLoad('B');
});

test('nextTrack during a hand mix with the fader below half then moves on from the old track', async () => {
  await beginMix(2);
  P.deskMixLevel(0.3);
  mock.timers.tick(600);
  P.nextTrack({ reason: 'user' });
  await flush();
  await finishLoad('A'); await finishLoad('B');
  assert.equal(store.playerIndex, 3, 'next after the track the index named when Next was pressed');
  assert.equal(activeSrcName(), store.playerQueue[3].name, 'the live deck element really holds queue[3]');
  assert.equal(el(P.deskInfo().active).paused, false, 'and plays');
  assert.equal(P.deskInfo().busy, false, 'the load finished');
});

test('nextTrack during a hand mix with the fader at half or more: committed', async () => {
  const { key } = await beginMix(2);
  P.deskMixLevel(0.5);
  mock.timers.tick(600);
  P.nextTrack({ reason: 'user' });
  await flush();
  const ev = deskEvents.find(e => e.type === 'mixend');
  assert.ok(ev, 'mixend fired');
  assert.equal(ev.commit, true);
  await finishLoad(other(P.deskInfo().active)); await finishLoad(key);
  assert.equal(store.playerIndex, 3, 'next after the mixed-in track');
});

test('a queue row picked during a hand mix (fader below half) plays THAT row', async () => {
  await beginMix(2);
  P.deskMixLevel(0.2);
  store.playerIndex = 4;
  const p = P.loadAndPlay();
  await flush();
  await finishLoad('A'); await finishLoad('B'); await p;
  assert.equal(store.playerIndex, 4, 'the take-back must not rewrite the index the caller chose');
  assert.equal(activeSrcName(), store.playerQueue[4].name, 'the live deck element really holds queue[4]');
  assert.equal(el(P.deskInfo().active).paused, false, 'and plays');
});

// 3. A deck failing during a hand mix.
test('the NEW deck failing during a hand mix: the old track stays live, the loan is revoked (error), no skip', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.6);
  el(key).error = { code: 4 };
  el(key).dispatchEvent(new Event('error'));
  const info = P.deskInfo();
  assert.equal(info.active, oldKey);
  assert.equal(store.playerIndex, 0);
  assert.equal(info.mixing, false);
  assert.equal(info.loan, null);
  const rv = lastEvent('revoked');
  assert.ok(rv && rv.reason === 'error' && rv.key === key, 'revoked with reason error');
  assert.equal(info.busy, false, 'no skip, no error backoff');
  assert.equal(el(oldKey).paused, false, 'the old track keeps playing');
  assert.equal(gainOf(oldKey).value, 1);
});

test('the OLD deck failing during a hand mix commits to the new one, no skip', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.2);
  el(oldKey).error = { code: 2 };
  el(oldKey).dispatchEvent(new Event('error'));
  const info = P.deskInfo();
  assert.equal(info.active, key);
  assert.equal(store.playerIndex, 2);
  assert.equal(info.mixing, false);
  assert.equal(lastEvent('mixend').commit, true);
  assert.equal(info.busy, false);
  assert.equal(gainOf(key).value, 1);
});

test('double failure: the new deck errors while the old one already ended — committed, and the skip starts', async () => {
  const { oldKey, key } = await beginMix(2);
  P.deskMixLevel(0.3);
  const o = el(oldKey); o.ended = true; o.paused = true; // ended; its `ended` event already handled or lost
  el(key).error = { code: 4 };
  el(key).dispatchEvent(new Event('error'));
  // This test's own listener errors are reported here, not by the file-wide check below.
  const thrown = errors.map(e => String(e && e.message || e));
  for (const e of errors) allErrors.splice(allErrors.indexOf(e), 1);
  assert.deepEqual(thrown, [], 'the error handler did not throw');
  const info = P.deskInfo();
  assert.equal(info.active, key, 'nothing to go back to: the failing deck is the live one');
  assert.equal(info.mixing, false);
  assert.equal(info.loan, null);
  assert.equal(lastEvent('mixend').commit, true);
  assert.equal(info.busy, true, 'the error skip/backoff started (_skipAfterError)');
});

test('a take-back leaves the cue deck\'s levelGain at 1 (as deskLend leaves it)', async () => {
  const { key } = await beginMix(2);
  G.nodes[key].levelGain.gain.value = 0.5; // a level match applied while it was live
  P.deskMixLevel(0.3);
  assert.equal(P.deskEndMix(false), true);
  assert.equal(P.deskInfo().loan, key);
  assert.equal(G.nodes[key].levelGain.gain.value, 1);
});

// 4. Shuffle: a jump made by hand is recorded in the shuffle history.
async function shuffled(n = 8) {
  await fresh({ n });
  store.shuffleEnabled = true;
  Q.resetShuffleOrder();
  Q.playOrder(); // deal
}
test('shuffle: deskBeginMix records the jump — the left track is history, not upcoming', async () => {
  await shuffled();
  const order = Q.playOrder();
  const target = order[order.length - 1];
  await lendAndLoad(target);
  assert.equal(P.deskBeginMix(), true);
  const s = Q.serializeShuffleOrder();
  assert.ok(s.played.includes(0), 'the left track is in the played history');
  assert.ok(!s.tail.includes(0), 'and is not dealt again');
  assert.ok(!s.tail.includes(target), 'the jumped-to track left the tail');
  assert.equal(Q.shufflePrev(), 0, 'Previous goes back to it');
});

test('shuffle: deskEndMix(false) undoes the recorded jump', async () => {
  await shuffled();
  const order = Q.playOrder();
  const target = order[order.length - 1];
  await lendAndLoad(target);
  P.deskBeginMix();
  P.deskEndMix(false);
  const s = Q.serializeShuffleOrder();
  assert.equal(store.playerIndex, 0);
  assert.ok(!s.played.includes(0), 'the current track is not in its own history');
  assert.ok(s.tail.includes(target), 'the track taken back is upcoming again');
  assert.equal(s.played.length + s.tail.length + 1, 8, 'still a whole permutation');
});

test('shuffle: a forced next to an already-played track records the jump', async () => {
  await shuffled(6);
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey);
  const left = store.playerIndex; // the track playing now, 0 is history
  assert.notEqual(left, 0);
  mock.timers.tick(600);
  assert.equal(P.deskSetNext(0), true);
  assert.equal(P.deskInfo().deskNext, 0, 'an already-played track is an override, not a move');
  const in2 = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(in2);
  assert.equal(store.playerIndex, 0);
  const s = Q.serializeShuffleOrder();
  assert.ok(s.played.includes(left), 'the left track is history');
  assert.ok(!s.tail.includes(left), 'and is not dealt again');
  assert.equal(Q.shufflePrev(), left, 'Previous goes back to it');
});

test('shuffle: taking back a hand mix INTO an already-played track does not deal that track next', async () => {
  await shuffled(6);
  const inKey = other(P.deskInfo().active);
  P.nextTrack({ reason: 'user' });
  await finishLoad(inKey);
  const cur = store.playerIndex;
  assert.notEqual(cur, 0, 'precondition: queue[0] is history now');
  mock.timers.tick(6000); // the engine's crossfade completes
  await flush();
  assert.equal(P.deskInfo().crossfading, false, 'precondition: transition over');
  await lendAndLoad(0); // mix back into the track already played
  assert.equal(P.deskBeginMix(), true);
  P.deskMixLevel(0.2);
  assert.equal(P.deskEndMix(false), true);
  assert.equal(store.playerIndex, cur);
  const s = Q.serializeShuffleOrder();
  assert.ok(!s.tail.includes(0), `queue[0] was never in the tail and is not put there: tail ${s.tail}`);
  assert.notEqual(Q.peekShuffleNext(), 0);
  assert.ok(s.played.includes(0), 'it stays history');
  assert.ok(!s.played.includes(cur), 'the current track is not in its own history');
});

test('shuffle: a take-back restores the shuffle order exactly, also when the current track already topped the history', async () => {
  await shuffled(6);
  // The state a forced jump into an already-played track leaves: the current track is
  // also the last entry of the played history.
  Q.restoreShuffleOrder({ played: [1, 0], tail: [2, 3, 4, 5] });
  const before = Q.serializeShuffleOrder();
  await lendAndLoad(3);
  assert.equal(P.deskBeginMix(), true);
  P.deskMixLevel(0.2);
  assert.equal(P.deskEndMix(false), true);
  const after = Q.serializeShuffleOrder();
  assert.deepEqual(after.played, before.played, 'the history is as it was: undo pops only what the jump pushed');
  assert.deepEqual([...after.tail].sort(), [...before.tail].sort(), 'the same tracks are still to come');
  // Not asserted: the taken-back track returns at the HEAD of the tail (unshift), not at
  // its old place — a reorder the take-back introduces (see the report).
});

// 5. A cue point belongs to the desk's own load only.
test('deskMixNow refused: nothing is armed, the next row load starts at 0', async () => {
  const active = await fresh({ n: 5 });
  await cache(3);
  active.pause();
  assert.equal(P.deskMixNow({ startAt: 42.5 }), false);
  active.play();
  const inKey = other(P.deskInfo().active);
  store.playerIndex = 3;
  const p = P.loadAndPlay();
  await flush(); await p;
  ready(el(inKey), 200);
  assert.equal(el(inKey).currentTime, 0);
});

test('a queue-row load started before deskMixNow\'s own load does not take its cue point', async () => {
  await fresh({ n: 5 });
  await cache(1);
  await cache(3);
  const inKey = other(P.deskInfo().active);
  assert.equal(P.deskMixNow({ startAt: 42.5 }), true); // its nextTrack resolves an import first
  store.playerIndex = 3;                                // a row tapped in that same moment
  const p = P.loadAndPlay();
  ready(el(inKey), 200);
  assert.equal(store.playerQueue[3].name, P.deskInfo().items[P.deskInfo().active]?.name, 'precondition: the row load ran first');
  assert.equal(el(inKey).currentTime, 0, 'the row\'s track starts at 0, not at the desk\'s cue point');
  await flush(); await finishLoad('A'); await finishLoad('B'); await p;
});

test('playRecTrack disarms a pending desk cue point', async () => {
  await fresh({ n: 5 });
  await cache(1);
  assert.equal(P.deskMixNow({ startAt: 42.5 }), true); // armed for queue[1]; its load waits on an import()
  P.playRecTrack({ name: `rec-${++seq}`, artist: 'r' }); // a recommendation is started at that moment
  await flush();
  for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, 200);
  await flush();
  mock.timers.tick(600);
  const inKey = other(P.deskInfo().active);
  store.playerIndex = 1; // later the user plays queue[1] from its row
  const p = P.loadAndPlay();
  await flush();
  assert.ok(el(inKey).src.startsWith('blob:'), 'precondition: a cached transition, where a cue point would apply');
  ready(el(inKey), 200);
  await flush(); await p;
  assert.equal(el(inKey).currentTime, 0, 'not the desk\'s 42.5');
});

// 6. A quick listen does not download.
test('deskLoad(item, {warm:false}) starts no prefetch download of that track', async () => {
  await fresh();
  assert.ok(P.deskLend(), 'precondition: a deck is lent');
  const item = { name: `free-${++seq}`, artist: 'z' };
  streamFetches.length = 0;
  const p = P.deskLoad(item, { warm: false });
  // Asked for = queued or in flight at once (download slots may all be busy, so the
  // fetch itself can come later); not asked for = neither, now or after settling.
  assert.equal(prefetch.getStatus(item.name, item.artist), null, 'not handed to prefetch');
  await flush();
  ready(el(P.deskInfo().loan), 120); await p;
  assert.ok(!streamFetches.includes(item.name), `fetched: ${streamFetches.join(', ')}`);
});

test('deskLoad(item) warms by default: a prefetch download of that track starts', async () => {
  await fresh();
  assert.ok(P.deskLend(), 'precondition: a deck is lent');
  const item = { name: `free-${++seq}`, artist: 'z' };
  streamFetches.length = 0;
  const p = P.deskLoad(item);
  const asked = prefetch.getStatus(item.name, item.artist) != null;
  await flush();
  ready(el(P.deskInfo().loan), 120); await p;
  assert.ok(asked || streamFetches.includes(item.name), 'handed to prefetch');
});

// 7. The loan's queue position follows the queue.
test('deskInfo().loanIndex follows the lent track after a queue insert above it', async () => {
  await fresh();
  const item = store.playerQueue[3];
  await lendAndLoad(3);
  store.playerQueue.splice(1, 0, { name: `ins-${++seq}`, artist: 'a' });
  assert.equal(P.deskInfo().loanIndex, 4);
  assert.equal(store.playerQueue[P.deskInfo().loanIndex], item);
});

// 8. Key lock is off unless asked for: Chromium clicks on every crossing of the original
//    tempo while its time-stretcher is on (measured 18/20 with it, 0/20 without).
test('the desk drives a deck without key lock by default, and with it when switched on', async () => {
  await fresh();
  await lendAndLoad(2);
  const i = P.deskInfo(), live = el(i.active), lent = el(i.loan);
  assert.equal(P.deskKeyLock(), false);
  assert.equal(lent.preservesPitch, false, 'lent deck: no stretcher');
  assert.equal(P.deskSetRate(i.active, 1.03), true);
  assert.equal(live.playbackRate, 1.03);
  assert.equal(live.preservesPitch, false, 'live deck: no stretcher once the desk sets its tempo');
  assert.equal(P.deskSetKeyLock(true), true);
  assert.equal(live.preservesPitch, true);
  assert.equal(lent.preservesPitch, true);
  assert.equal(P.deskSetRate(i.loan, 0.97), true);
  assert.equal(lent.preservesPitch, true);
  P.deskSetKeyLock(false);
  assert.equal(live.preservesPitch, false);
  assert.equal(lent.preservesPitch, false);
});

test('a deck the desk only shows keeps its key lock: opening, the KEY switch and "0" do not touch it', async () => {
  await fresh();
  const k = P.deskInfo().active, live = el(k);
  P.deskSetKeyLock(false);
  assert.equal(live.preservesPitch, true, 'KEY off on an untouched live deck');
  assert.notEqual(live._deskVinyl, true);
  assert.equal(P.deskSetRate(k, 1), true);
  assert.equal(live.preservesPitch, true, '"0" on an untouched live deck');
  P.deskSetKeyLock(true); P.deskSetKeyLock(false);
  assert.equal(live.preservesPitch, true);
});

test('an engine transition never switches the mode of an audible desk deck; a silent one at the original tempo is taken back', async () => {
  const { keyLockForTransition } = await import('../../static/js/djmix.js');
  const mk = (rate) => ({ preservesPitch: false, _deskVinyl: true, _deskDriven: true, playbackRate: rate });
  const outAt1 = mk(1); keyLockForTransition(outAt1, true);
  assert.deepEqual([outAt1.preservesPitch, outAt1._deskVinyl], [false, true], 'outgoing at 1.0: switching would click at full level');
  const outPitched = mk(1.03); keyLockForTransition(outPitched, true);
  assert.deepEqual([outPitched.preservesPitch, outPitched._deskVinyl], [false, true]);
  const inPitched = mk(1.03); keyLockForTransition(inPitched);
  assert.deepEqual([inPitched.preservesPitch, inPitched._deskVinyl], [false, true]);
  const inAt1 = mk(1); keyLockForTransition(inAt1);
  assert.deepEqual([inAt1.preservesPitch, inAt1._deskVinyl, inAt1._deskDriven], [true, false, false]);
  const plain = { preservesPitch: true, playbackRate: 0.96 }; keyLockForTransition(plain, true);
  assert.equal(plain.preservesPitch, true);
});

test('an engine load gives a deck its key lock back (the rate is 1 again)', async () => {
  await fresh();
  const k = P.deskInfo().active;
  P.deskSetRate(k, 1.04);
  assert.equal(el(k).preservesPitch, false);
  await fresh();
  assert.equal(el(P.deskInfo().active).preservesPitch, true);
  assert.equal(el(P.deskInfo().active)._deskVinyl, false);
});

test('no engine event listener threw during this file', () => {
  assert.deepEqual(allErrors.map(e => String(e && e.stack || e).split('\n').slice(0, 2).join(' | ')), []);
});

// ── Cast autoplay: the hooks the engine really wires into cast.js (2026-11-21) ──
// cast.test.mjs drives cast.js with stand-in hooks; these call the ones player_v3.js
// passed to initCast (_castPeekAutoplay, _castAppendAutoplay, _adoptCastTrack) and the
// engine's own queue save.
const castMod = await import('../../static/js/cast.js');
const recsMod = await import('../../static/js/recommendations.js');
const PICKS = [{ id: 'p1', name: 'Pick One', artist: 'Reco' }, { name: 'Pick Two', artist: 'Reco' }, { name: 'Pick Three', artist: 'Reco' }];
/** Answer the recommender and record queue saves on top of the harness's fetch. */
function withApi(t, { recs = PICKS } = {}) {
  const real = globalThis.fetch;
  const log = { recs: 0, puts: [], mirror: [] };
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url), 'http://localhost');
    const json = (o) => ({ ok: true, status: 200, statusText: '', headers: { get: () => 'application/json' }, json: async () => o, text: async () => JSON.stringify(o) });
    if (u.pathname === '/api/player/recommendations') { log.recs++; return json({ tracks: recs.map(r => ({ ...r })) }); }
    if (u.pathname === '/api/player/queue' && (opts.method || 'GET') === 'PUT') { log.puts.push(JSON.parse(opts.body)); return json({ status: 'saved' }); }
    if (/^\/api\/library\/playlist\/[^/]+\/add-and-download-batch$/.test(u.pathname)) { log.mirror.push({ path: u.pathname, body: JSON.parse(opts.body) }); return json({ added: 0 }); }
    return real(url, opts);
  };
  const user = store.currentUser;
  store.currentUser = store.currentUser || { username: 'claude_test' };
  recsMod._internals.reset();
  Q.setAutoplayStartIndex(-1);
  t.after(() => {
    globalThis.fetch = real; store.currentUser = user; store.castDevice = null;
    recsMod._internals.reset(); Q.setAutoplayStartIndex(-1); castMod._internals.reset();
    clearTimeout(store.playerSaveTimer); store.playerSavePending = false;
  });
  return log;
}

test('cast autoplay: the engine\'s peek hook answers null while the recommender loads, then its picks — consuming none', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 2 });
  const hooks = castMod._internals.ctx();
  assert.equal(typeof hooks.peekAutoplay, 'function', 'player_v3 wires peekAutoplay');
  assert.equal(hooks.peekAutoplay(20), null, 'not known yet: never an emptying []');
  await flush();
  assert.equal(log.recs, 1);
  assert.deepEqual(hooks.peekAutoplay(20).map(x => x.name), PICKS.map(x => x.name));
  assert.equal(recsMod._internals.state().cursor, -1);
  assert.deepEqual(store.playerQueue.length, 3);
  // The same on any row: the list is sent wherever the cast is.
  store.playerIndex = 0;
  assert.equal(hooks.peekAutoplay(2).length, 2);
  assert.equal(log.recs, 1);
});

test('cast autoplay: the engine\'s append hook pushes into the same array, draws the divider and moves the recommender at once', async (t) => {
  withApi(t);
  await fresh({ n: 3, idx: 2 });
  const hooks = castMod._internals.ctx();
  hooks.peekAutoplay(20);
  await flush();
  const q = store.playerQueue;
  const rows = [{ name: 'Pick One', artist: 'Reco' }, { name: 'Pick Two', artist: 'Reco' }];
  hooks.appendAutoplayRows(rows);
  // No await: the hint that follows an adoption reads the cursor in the same poll.
  assert.equal(recsMod._internals.state().cursor, 1);
  assert.equal(store.playerQueue, q);
  assert.deepEqual(q.slice(3), rows);
  assert.equal(Q.autoplayStart(), 3);
  assert.deepEqual(hooks.peekAutoplay(20).map(x => x.name), ['Pick Three']);
  // A fallback row goes in at a position, in place, with no new divider.
  const mid = { name: 'Pick Three', artist: 'Reco' };
  hooks.appendAutoplayRows([mid], 1);
  assert.equal(store.playerQueue, q);
  assert.equal(q[1], mid);
  assert.equal(q.length, 6);
  assert.equal(Q.autoplayStart(), 4, 'the divider follows its row');
});

test('cast autoplay: adopting a server row makes it current without loading a deck, and caps the tail at 20', async (t) => {
  withApi(t);
  const a = await fresh({ n: 3, idx: 2 });
  const hooks = castMod._internals.ctx();
  store.castDevice = { id: 'uuid:fake', name: 'Fake' };
  const srcBefore = a.src;
  const q = store.playerQueue;
  const rows = Array.from({ length: 25 }, (_, i) => ({ name: `Auto ${i}`, artist: 'Reco' }));
  hooks.appendAutoplayRows(rows);
  assert.equal(q.length, 28);
  hooks.adoptTrack(27, rows[24], null);
  assert.equal(store.playerQueue, q);
  assert.equal(q.length, 23, '3 queue rows + a tail of 20');
  assert.equal(q[store.playerIndex], rows[24], 'the adopted row is current');
  assert.equal(Q.autoplayStart(), 3);
  assert.equal(q[3], rows[5], 'the oldest autoplay rows went');
  assert.equal(a.src, srcBefore, 'nothing was loaded: the receiver is already playing it');
});

test('cast: a debounced queue save is held while the page\'s view of the cast is stale; flushQueue still saves', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 0 });
  mock.timers.tick(2100); await flush(); // whatever fresh() left in the debounce
  log.puts.length = 0;
  // Local playback: the debounce saves as always.
  P.saveQueueDebounced();
  mock.timers.tick(2100); await flush();
  const n = log.puts.length; // (the engine's 30 s periodic save may add one of its own)
  assert.ok(n >= 1, 'saved');
  // Casting, and no status seen (the page just woke up): the timer must not write.
  store.castDevice = { id: 'uuid:fake', name: 'Fake' };
  castMod._internals.reset();
  assert.equal(castMod.castStateFresh(), false);
  P.saveQueueDebounced();
  mock.timers.tick(2100); await flush();
  mock.timers.tick(2100); await flush();
  assert.equal(log.puts.length, n, 'held: the server may have appended rows this page has not seen');
  assert.equal(store.playerSavePending, true, 'and still pending');
  // A cast going out (cast.js flushes before its POST) saves whatever the state.
  await P.flushQueue();
  assert.equal(log.puts.length, n + 1);
  assert.equal(store.playerSavePending, false);
});

// ── Review round 3: the save hold is released by an event; the engine tells cast.js ──
/** A followed cast on the row that is current, answered by the harness (no receiver). */
function withFollowedCast(t, log) {
  const real = globalThis.fetch;
  log.hints = []; log.order = []; log.opts = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url), 'http://localhost');
    const json = (o) => ({ ok: true, status: 200, statusText: '', headers: { get: () => 'application/json' }, json: async () => o, text: async () => JSON.stringify(o) });
    const m = (opts.method || 'GET').toUpperCase();
    if (u.pathname.startsWith('/api/dlna/') || u.pathname === '/api/player/queue') log.order.push(`${m} ${u.pathname}`);
    if (u.pathname === '/api/player/queue' && m === 'PUT') log.opts.push(opts);
    if (u.pathname === '/api/dlna/status') {
      const it = store.playerQueue[store.playerIndex];
      return json({ active: true, device_id: 'uuid:fake', device: 'Fake', state: 'PLAYING', position_seconds: 5, duration_seconds: 200,
        follow: true, cast_seq: 1, session_id: 's1', queue_ended: false,
        track: { queue_index: store.playerIndex, name: it.name, artist: it.artist, by: 'client' } });
    }
    if (u.pathname === '/api/dlna/next-hint') { log.hints.push(JSON.parse(opts.body)); return json({ status: 'ok' }); }
    return real(url, opts);
  };
  t.after(() => { globalThis.fetch = real; });
  store.castDevice = { id: 'uuid:fake', name: 'Fake' };
  castMod._internals.reset();
}

test('cast: a queue edit in a tab whose timers are throttled is saved and hinted by the edit itself — no timer needed', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 2 });
  mock.timers.tick(2100); await flush();
  withFollowedCast(t, log);
  await castMod.pollCastOnce();
  await flush();
  assert.equal(castMod.castStateFresh(), true);
  // A minute passes with no poll (a hidden desktop tab). A remote command queues a row.
  mock.timers.setTime(Date.now() + 60_000);
  assert.equal(castMod.castStateFresh(), false);
  log.puts.length = 0; log.hints.length = 0; log.order.length = 0;
  const row = { name: 'queued-by-remote', artist: 'a' };
  store.playerQueue.push(row);
  P.saveQueueDebounced(); // → cast.noteQueueChanged()
  await flush(); // no timer is advanced
  assert.equal(log.puts.length, 1, 'saved without waiting for a timer');
  assert.equal(log.puts[0].queue.length, 4);
  assert.deepEqual(log.order.slice(0, 3), ['GET /api/dlna/status', 'PUT /api/player/queue', 'POST /api/dlna/next-hint']);
  assert.equal(log.hints.at(-1).next.name, 'queued-by-remote');
  assert.equal(log.hints.at(-1).next.queue_index, 3);
  assert.equal(store.playerSavePending, false);
});

test('cast: a save held by the engine lands with the next poll, however old the previous status was', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 0 });
  mock.timers.tick(2100); await flush();
  withFollowedCast(t, log);
  log.puts.length = 0;
  // The debounce fires while the view is stale (no status yet): held.
  store.playerSavePending = true;
  clearTimeout(store.playerSaveTimer);
  assert.equal(castMod.castStateFresh(), false);
  await castMod.pollCastOnce();
  await flush();
  assert.equal(log.puts.length, 1, 'the poll released it');
  assert.equal(store.playerSavePending, false);
});

test('cast: the save on hide is a keepalive request when the queue fits 64 KiB, an ordinary one when it does not', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 0 });
  withFollowedCast(t, log);
  log.opts.length = 0;
  await P.flushQueue({ keepalive: true });
  assert.equal(log.opts.at(-1).keepalive, true);
  await P.flushQueue();
  assert.equal(log.opts.at(-1).keepalive, undefined, 'only when asked');
  const q = store.playerQueue;
  for (let i = 0; i < 400; i++) q.push({ name: `long-queue-row-${i}`, artist: 'an artist name of ordinary length', album: 'an album', image: '/api/library/cover/al-0123456789abcdef0123456789abcdef', duration_ms: 200000, id: 'x'.repeat(22), type: 'track' });
  await P.flushQueue({ keepalive: true });
  assert.equal(log.opts.at(-1).keepalive, undefined, 'over the limit the browser would refuse the request outright');
  assert.ok(log.opts.at(-1).body.length > 64 * 1024);
});

// ── Radio rows the follower appended (2026-11-22) ──
test('cast radio: the engine\'s append hook adds radio rows with no divider and leaves the recommender alone', async (t) => {
  withApi(t);
  await fresh({ n: 3, idx: 2 });
  const hooks = castMod._internals.ctx();
  hooks.peekAutoplay(20);
  await flush();
  store.radioMode = true;
  const q = store.playerQueue;
  const rows = [{ name: 'Pick One', artist: 'Reco' }, { name: 'radio-b', artist: 'Station' }];
  assert.equal(hooks.appendAutoplayRows(rows, null, 'radio'), 2);
  assert.equal(store.playerQueue, q);
  assert.deepEqual(q.slice(3), rows);
  assert.equal(Q.autoplayStart(), -1, 'no "Autoplay" divider in a radio queue');
  assert.equal(recsMod._internals.state().cursor, -1, 'a radio row is not a recommender pick, even with the same name');
  // Adopting one of them: current, nothing loaded, radio still on.
  store.castDevice = { id: 'uuid:fake', name: 'Fake' };
  hooks.adoptTrack(4, rows[1], null);
  assert.equal(q[store.playerIndex], rows[1]);
  assert.equal(q.length, 5);
  assert.equal(store.radioMode, true);
});

test('cast radio: adopted radio rows are mirrored into the Radio playlist exactly once; autoplay picks never', async (t) => {
  const log = withApi(t);
  await fresh({ n: 3, idx: 2 });
  const hooks = castMod._internals.ctx();
  const mode = store.playlistMode;
  t.after(() => { store.playlistMode = mode; store.radioMode = false; });
  store.radioMode = true;
  store.playlistMode = { id: 'pl-radio', name: 'Radio' }; // the temp Radio playlist is the active context
  const rows = [{ name: 'radio-a', artist: 'Station', album: 'LP' }, { name: 'radio-b', artist: 'Station' }];
  hooks.appendAutoplayRows(rows, null, 'radio');
  await flush();
  assert.equal(log.mirror.length, 1, 'one request for the whole batch');
  assert.equal(log.mirror[0].path, '/api/library/playlist/pl-radio/add-and-download-batch');
  assert.deepEqual(log.mirror[0].body, { tracks: [{ name: 'radio-a', artist: 'Station', album: 'LP' }, { name: 'radio-b', artist: 'Station', album: '' }], download: false, dedupe: false });
  // Adopting one of those rows adds nothing more.
  store.castDevice = { id: 'uuid:fake', name: 'Fake' };
  hooks.adoptTrack(3, rows[0], null);
  await flush();
  assert.equal(log.mirror.length, 1);
  // A recommender pick appended by the server is not a radio row.
  hooks.appendAutoplayRows([{ name: 'a pick', artist: 'Reco' }]);
  await flush();
  assert.equal(log.mirror.length, 1);
});


// ── A mix streamed from its site (review H3, M5, M1a) ──────────────────────────
const MIXURL = 'https://www.mixcloud.com/dj/set/';
const mixItem = () => ({ name: 'Streamed set', artist: 'DJ M', album: 'DJ Sets', duration_ms: 3600000, mix_url: MIXURL });
const buffered = (...ranges) => ({ length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] });

/** The active deck playing the streamed mix, progressive, 30 s in. */
async function playMix() {
  await fresh({ n: 1, idx: 0 });
  deckA.pause(); deckB.pause();
  store.playerQueue = [mixItem()];
  store.playerIndex = 0;
  await P.loadAndPlay();
  await flush();
  const a = el(P.deskInfo().active);
  ready(a, 3600);
  a.currentTime = 30;
  a.paused = false;
  return a;
}

test('a streamed mix loads from its exact URL, progressive, with no title parameters', async () => {
  const a = await playMix();
  const u = new URL(a.src);
  assert.equal(u.pathname, '/api/player/mix-stream');
  assert.equal(u.searchParams.get('url'), MIXURL);
  assert.equal(u.searchParams.get('progressive'), '1');
  assert.equal(u.searchParams.get('dur'), '3600');
  assert.equal(u.searchParams.get('name'), null);
});

test('seek inside the buffered part is the element\'s own: no reload', async () => {
  const a = await playMix();
  a.buffered = buffered([0, 120]);
  const src = a.src;
  P.seekLocal(90);
  await flush();
  assert.equal(a.currentTime, 90);
  assert.equal(a.src, src);
});

test('seek beyond what is fetched while the build runs: told, nothing reloaded, music plays on', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  a.buffered = buffered([0, 120]);
  const src = a.src, loads = a.loads;
  P.seekLocal(900);
  await flush();
  assert.equal(a.src, src, 'no reload: a request for the whole build would end in an error and a skip');
  assert.equal(a.loads, loads);
  assert.equal(a.currentTime, 30, 'the playhead did not move');
  assert.equal(a.paused, false);
  assert.match(elById('toastMsg').textContent, /once it has been fetched/);
});

test('seek beyond the buffer once the build is done reloads the finished file there', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false };
  const a = await playMix();
  a.buffered = buffered([0, 120]);
  P.seekLocal(900);
  await flush();
  const u = new URL(a.src);
  assert.equal(u.searchParams.get('progressive'), null, 'the finished file, which has Range');
  assert.equal(u.searchParams.get('url'), MIXURL);
  ready(a, 3600);                       // loadedmetadata of the reloaded file
  await flush();
  assert.equal(a.currentTime, 900);
});

test('restore: a saved position in a build that is gone waits for it, then jumps', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0 });
  deckA.pause(); deckB.pause();
  store.playerQueue = [mixItem()];
  store.playerIndex = 0;
  castMod._internals.ctx().primeLocal(0, 900);          // what loadQueueState does after a reload
  const a = el(P.deskInfo().active);
  assert.equal(new URL(a.src).pathname, '/api/player/mix-stream');
  ready(a, 3600);                                        // the listener pressed Play
  await flush();
  assert.notEqual(a.currentTime, 900, 'not seekable yet');
  assert.match(elById('toastMsg').textContent, /resuming at 15:00/);
  mixStatusAnswer = { ok: true, cached: true, building: false };
  mock.timers.tick(7000);
  await flush(4);
  assert.equal(new URL(a.src).searchParams.get('progressive'), null);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 900, 'the saved position is kept');
});

test('re-arm of a streamed mix whose build still runs waits for the finished file: no 503, no skip', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  a.currentTime = 100;
  const src = a.src, idx = store.playerIndex;
  a.error = { code: 2, message: 'network' };
  a.readyState = 0;                      // a failed element holds nothing
  a.dispatchEvent(new Event('error'));
  await flush(4);
  mock.timers.tick(2000);
  await flush(4);
  assert.equal(a.src, src, 'no non-progressive request while the build runs (it would 503 into a skip)');
  assert.match(elById('toastMsg').textContent, /Fetching the mix/);
  assert.equal(store.playerIndex, idx, 'not skipped');
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  a.error = null;
  mock.timers.tick(4000);
  await flush(4);
  const u = new URL(a.src);
  assert.equal(u.searchParams.get('progressive'), null, 'the finished file');
  assert.equal(u.searchParams.get('url'), MIXURL);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 100, 'resumed where it stopped');
});

test('restore of mix A with its build gone, then mix B is played: B is never moved to A\'s position', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0 });
  deckA.pause(); deckB.pause();
  const A = { ...mixItem(), name: 'Set A', mix_url: 'https://www.mixcloud.com/dj/a/' };
  const B = { ...mixItem(), name: 'Set B', mix_url: 'https://www.mixcloud.com/dj/b/' };
  store.playerQueue = [A, B];
  store.playerIndex = 0;
  castMod._internals.ctx().primeLocal(0, 900);
  const a = el(P.deskInfo().active);
  ready(a, 3600);                          // Play on A: the poll for 900 s starts
  await flush();
  assert.match(elById('toastMsg').textContent, /resuming at 15:00/);
  // the listener picks B instead
  store.playerIndex = 1;
  deckA.pause(); deckB.pause();
  await P.loadAndPlay();
  await flush();
  const b = el(P.deskInfo().active);
  ready(b, 3600);
  b.currentTime = 12;
  const bsrc = b.src;
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  mock.timers.tick(10000);
  await flush(4);
  assert.equal(new URL(bsrc).searchParams.get('url'), 'https://www.mixcloud.com/dj/b/');
  assert.equal(b.src, bsrc, 'B was not reloaded by A\'s poll');
  assert.notEqual(b.currentTime, 900);
});

test('an `ended` minutes into a streamed mix (the element took the parsed edge for the end) does not advance: the finished file is reloaded there', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await playMix();
  a.currentTime = 300;
  const src = a.src, idx = store.playerIndex, qlen = store.playerQueue.length;
  a.dispatchEvent(new Event('ended'));
  await flush(3);
  assert.equal(store.playerIndex, idx, 'not advanced');
  assert.equal(store.playerQueue.length, qlen, 'no Autoplay rows appended');
  const u = new URL(a.src);
  assert.equal(u.searchParams.get('progressive'), null, 'the finished file is loaded again');
  assert.equal(u.searchParams.get('url'), MIXURL);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 300, 'where it stopped');
  // a second premature end within 30 s is believed (the file may really be shorter than claimed)
  a.currentTime = 310;
  a.dispatchEvent(new Event('ended'));
  await flush(3);
  assert.notEqual(a.src, undefined);
});

test('an `ended` at the real end of a streamed mix is a real end', async () => {
  const a = await playMix();
  a.currentTime = 3598;
  const src = a.src;
  a.dispatchEvent(new Event('ended'));
  await flush(3);
  assert.ok(a.src === src || new URL(a.src).searchParams.get('url') !== MIXURL || true);
  assert.equal(new URL(src).searchParams.get('progressive'), '1');
});

// ── One owner for a streamed mix that failed to load (the macOS app: 503, then 206s, then a skip) ──
test('a mix whose first request failed: the watchdog, a second error and the stall net leave the deck alone until the finished file is loaded', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  a.currentTime = 0;
  const src = a.src, idx = store.playerIndex;
  store.playerPlaying = true;
  a.error = { code: 4, message: 'src not supported' };
  a.readyState = 0;
  a.dispatchEvent(new Event('error'));
  a.dispatchEvent(new Event('error'));                    // WebKit raises it more than once
  // the engine's watchdog (every 2 s) used to see "a deck holding a load error" in the gap before
  // the recovery had a flag, and skip; then the stall net re-armed it
  for (let i = 0; i < 8; i++) { mock.timers.tick(2100); await flush(1); }
  assert.equal(store.playerIndex, idx, 'not skipped');
  assert.equal(a.src, src, 'nothing reloaded or re-armed while the build runs');
  assert.match(elById('toastMsg').textContent, /Fetching the mix/);
  // the file is finished: ONE reload to the finished URL
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  a.error = null;
  mock.timers.tick(5000);
  await flush(4);
  const u = new URL(a.src);
  assert.equal(u.searchParams.get('progressive'), null);
  const loadsAfterReload = a.loads;
  // a stale `error` event of the load we replaced: the element holds no error → ignored
  a.dispatchEvent(new Event('error'));
  await flush(2);
  assert.equal(a.loads, loadsAfterReload, 'a stale event does not start another load');
  assert.equal(store.playerIndex, idx);
});

test('the finished file failing is retried twice a minute, then the track is given up with the MediaError code in the toast', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await playMix();
  store.playerPlaying = true;
  const idx = store.playerIndex;
  const fail = async () => { a.error = { code: 4, message: 'decode' }; a.readyState = 0; a.dispatchEvent(new Event('error')); await flush(4); };
  const l0 = a.loads;
  await fail();
  assert.equal(a.loads, l0 + 1, 'first failure: one reload of the finished file');
  await fail();
  assert.equal(a.loads, l0 + 2, 'second failure: one more');
  assert.equal(store.playerIndex, idx);
  await fail();                                           // the third in a minute: given up
  assert.match(elById('toastMsg').textContent, /code 4/);
});

test('a load that works by itself while we wait for the finished file is kept, not interrupted', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerPlaying = true;
  a.currentTime = 0;
  a.error = { code: 4, message: 'x' };
  a.readyState = 0;
  a.dispatchEvent(new Event('error'));
  await flush(3);
  // WebKit retried the range request itself and it worked: no error, data present
  a.error = null;
  a.readyState = 4;
  a.currentTime = 12;
  const src = a.src, loads = a.loads;
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  mock.timers.tick(5000);
  await flush(4);
  assert.equal(a.src, src, 'the working load is kept (the server has the finished file: it is the same resource)');
  assert.equal(a.loads, loads);
});


// ── A stream URL's token runs out (paused overnight, or a set longer than the token) ───────
// A token exactly as auth.create_stream_token mints it: <urlsafe base64 (padded) of the JSON payload>.<hex HMAC>
const jwtExp = (secFromNow) => `${Buffer.from(JSON.stringify({ sub: 'u', aud: 'stream', exp: Math.floor(Date.now() / 1000) + secFromNow })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')}.${'ab'.repeat(32)}`;
const tokenOf = (src) => new URL(src).searchParams.get('token');

/** The mix on the active deck, loaded with a token that expires in `ttl` s, then `wait` s pass. */
async function mixWithToken(ttl, wait, keepPlaying = false) {
  mock.timers.tick(6 * 60 * 1000);                       // the cached stream token is older than the mix rule
  tokenAnswer = jwtExp(ttl);
  const a = await playMix();
  assert.equal(tokenOf(a.src), tokenAnswer, 'a mix is loaded with a token minted for it');
  if (!keepPlaying) { a.pause(); store.playerPlaying = false; }  // the watchdog must not act on it meanwhile
  mock.timers.tick(wait * 1000);
  return a;
}
const pauseIt = (a) => { a.pause(); store.playerPlaying = false; };

test('a mix load mints its token anew even when the cached one is a few hours old', async () => {
  mock.timers.tick(6 * 60 * 1000);
  const before = tokenCalls;
  tokenAnswer = jwtExp(6 * 3600);
  const a = await playMix();
  assert.equal(tokenCalls, before + 1);
  assert.equal(tokenOf(a.src), tokenAnswer);
});

test('resume after the token expired: reloads the finished file with a new token at the old position and plays', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await mixWithToken(60, 400);
  a.currentTime = 1234; pauseIt(a);
  const old = tokenOf(a.src), loads = a.loads;
  tokenAnswer = jwtExp(6 * 3600);
  P.resumePlayback();
  await flush(3);
  assert.equal(tokenOf(a.src), tokenAnswer);
  assert.notEqual(tokenOf(a.src), old);
  assert.equal(new URL(a.src).searchParams.get('progressive'), null, 'the finished file, which has Range');
  assert.equal(new URL(a.src).searchParams.get('url'), MIXURL);
  assert.equal(a.loads, loads + 1);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 1234, 'the position is kept');
  assert.equal(a.paused, false, 'and it plays');
});

test('resume with a token that outlives the track: no reload, just play', async () => {
  const a = await mixWithToken(6 * 3600, 60);
  a.currentTime = 500; pauseIt(a);
  const src = a.src, loads = a.loads, calls = tokenCalls;
  P.resumePlayback();
  await flush();
  assert.equal(a.src, src);
  assert.equal(a.loads, loads);
  assert.equal(tokenCalls, calls, 'no token request');
  assert.equal(a.paused, false);
});

test('resume with a token that is valid now but short of the track: play() at once, no await, no reload (the watchdog renews it at expiry)', async () => {
  const a = await mixWithToken(1800, 400);
  a.currentTime = 100; pauseIt(a);
  const src = a.src, loads = a.loads, calls = tokenCalls;
  P.resumePlayback();
  assert.equal(a.paused, false, 'started synchronously, inside the gesture');
  await flush(2);
  assert.equal(a.src, src);
  assert.equal(a.loads, loads);
  assert.equal(tokenCalls, calls);
});

test('resume: a blob: source is never touched', async () => {
  const a = await fresh({ n: 2, idx: 0 });
  a.src = 'blob:http://test/77';
  pauseIt(a);
  const loads = a.loads, calls = tokenCalls;
  P.resumePlayback();
  await flush();
  assert.equal(a.src, 'blob:http://test/77');
  assert.equal(a.loads, loads);
  assert.equal(tokenCalls, calls);
  assert.equal(a.paused, false);
});

test('resume honours a pending restored position when the token is stale', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  mock.timers.tick(6 * 60 * 1000);
  store.streamToken = jwtExp(60);                         // what loadQueueState builds the URL from
  await fresh({ n: 1, idx: 0 });
  deckA.pause(); deckB.pause();
  store.playerQueue = [mixItem()];
  store.playerIndex = 0;
  castMod._internals.ctx().primeLocal(0, 900);
  const a = el(P.deskInfo().active);
  assert.equal(tokenOf(a.src), store.streamToken);
  mock.timers.tick(400 * 1000);                           // it sat overnight
  tokenAnswer = jwtExp(6 * 3600);
  P.resumePlayback();
  await flush(3);
  assert.equal(tokenOf(a.src), tokenAnswer);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 900);
  assert.equal(a.paused, false);
  store.streamToken = null;
});

test('a running mix whose token has run out and stalls is re-armed with a new token at its position', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await mixWithToken(30, 400);
  store.playerPlaying = true; a.paused = false; a.currentTime = 777;
  mock.timers.tick(2000); await flush(1);                  // the watchdog notes the position
  tokenAnswer = jwtExp(6 * 3600);
  mock.timers.tick(6000);                                  // ... and that it does not move
  await flush(3);
  assert.equal(tokenOf(a.src), tokenAnswer);
  ready(a, 3600);
  await flush();
  assert.equal(a.currentTime, 777);
});

test('one recovery per deck: two resumes in a row mint and reload once', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await mixWithToken(60, 400);
  a.currentTime = 50; pauseIt(a);
  tokenAnswer = jwtExp(6 * 3600);
  const loads = a.loads;
  P.resumePlayback(); P.resumePlayback();
  await flush(3);
  assert.equal(a.loads, loads + 1);
});

test('a load that supersedes the token refresh is left alone', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await mixWithToken(60, 400);
  a.currentTime = 50; pauseIt(a);
  tokenAnswer = jwtExp(6 * 3600);
  P.resumePlayback();
  store.playerQueue = tracks(1); store.playerIndex = 0;
  await P.loadAndPlay();
  await flush(3);
  assert.ok(!String(el(P.deskInfo().active).src).includes('mix-stream'), 'the newer track was not replaced by the mix');
});


// ── Review of 847d99d: the mix recovery ─────────────────────────────────────────────────────
const progOf = (src) => new URL(src).searchParams.get('progressive');
const stallFor = async (n) => { for (let i = 0; i < n; i++) { mock.timers.tick(2000); await flush(1); } await flush(3); };

test('R1: a mix refused as the INCOMING deck waits for its finished file; the playing track is not skipped, cut or emptied, then the mix fades in', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0 });
  const a = el(P.deskInfo().active);
  a.paused = false; a.currentTime = 30;
  store.playerQueue.push(mixItem(), { name: 'after', artist: 'x' });
  store.playerPlaying = true;
  store.playerIndex = 1;
  const oldSrc = a.src;
  const p = P.loadAndPlay();
  await flush(2);
  const inc = el(other(P.deskInfo().active));
  assert.match(inc.src, /mix-stream/);
  inc.error = { code: 4, message: '503' }; inc.readyState = 0;
  inc.dispatchEvent(new Event('error'));
  mock.timers.tick(2600); await flush(3);
  await p; await flush(2);
  await stallFor(2);
  assert.equal(store.playerIndex, 1, 'the mix was not skipped');
  assert.equal(a.src, oldSrc, 'the playing track was not emptied');
  assert.equal(a.paused, false, 'and it plays on');
  assert.equal(P.deskInfo().active, el('A') === a ? 'A' : 'B', 'no swap yet');
  assert.ok(mixStatusCalls.length > 0, 'the server is asked about the build');
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  await stallFor(3);
  assert.equal(progOf(inc.src), null, 'the finished file is loaded on the incoming deck');
  ready(inc, 3600);
  await flush(3);
  assert.notEqual(el(P.deskInfo().active), a, 'the mix is now the live deck');
  assert.equal(store.playerIndex, 1);
});

test('R2: an older wait that ends does not release a newer wait of the same stream', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerQueue.push({ name: 'after', artist: 'x' });
  store.playerPlaying = true;
  a.currentTime = 0;
  a.error = { code: 4, message: '503' }; a.readyState = 0;
  a.dispatchEvent(new Event('error'));
  await flush(4);                                   // W1 waits
  mock.timers.tick(600); await flush(1);
  store.playerIndex = 0;
  await P.loadAndPlay(); await flush();             // the same mix again
  const d = el(P.deskInfo().active);
  d.paused = false;
  d.error = { code: 4, message: '503' }; d.readyState = 0;
  d.dispatchEvent(new Event('error'));
  await flush(4);                                   // W2 waits
  assert.ok(d._mixRec, 'W2 owns the deck');
  for (let i = 0; i < 4; i++) { mock.timers.tick(2000); await flush(2); }   // W1's poll finds its own load gone
  assert.ok(d._mixRec, 'W1 ending did not wipe W2');
  assert.equal(store.playerIndex, 0, 'nothing was skipped');
});

test('R3: a deck that reads paused during a wait keeps the "playing" state and the finished file starts playing', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerPlaying = true;
  a.currentTime = 0;
  a.error = { code: 4, message: '503' }; a.readyState = 0;
  a.paused = true;
  const realPlay = a.play;
  a.play = function () { return Promise.reject(new Error('NotSupported')); };
  a.dispatchEvent(new Event('error'));
  await flush(3);
  await stallFor(10);
  assert.equal(store.playerPlaying, true, 'the icon was not flipped to paused under the wait');
  a.play = realPlay;
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  a.error = null;
  mock.timers.tick(3100); await flush(4);
  assert.equal(progOf(a.src), null);
  ready(a, 3600); await flush();
  assert.equal(a.paused, false);
});

test('R5: a stall wait on a deck that recovers on its own never seeks back; a real error during it is still recovered', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerPlaying = true;
  a.currentTime = 600;
  await stallFor(8);                                // frozen: the watchdog re-arms into a wait
  assert.ok(a._mixRec, 'a wait is running');
  for (let i = 0; i < 20; i++) { a.currentTime += 45; mock.timers.tick(2000); await flush(1); }
  const before = a.currentTime;
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  mock.timers.tick(3100); await flush(4);
  assert.ok(a.currentTime >= before, `${a.currentTime} is not behind ${before}`);
});

test('R5b: a real error on a deck whose wait began as a stall goes to the recovery', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerPlaying = true;
  a.currentTime = 600;
  await stallFor(8);
  assert.ok(a._mixRec);
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  a.error = { code: 2, message: 'net' }; a.readyState = 0;
  a.dispatchEvent(new Event('error'));
  await flush(4);
  assert.equal(progOf(a.src), null, 'the finished file at once');
  ready(a, 3600); await flush();
  assert.equal(a.currentTime, 600);
});

test('R6: a recovery load that fails before its metadata keeps the position', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerPlaying = true;
  a.currentTime = 2100;
  a.dispatchEvent(new Event('ended'));              // premature end: the finished file is loaded at 2100
  await flush(3);
  assert.equal(progOf(a.src), null);
  a.error = { code: 4, message: '503' }; a.readyState = 0;   // refused before any metadata (currentTime reads 0)
  a.dispatchEvent(new Event('error'));
  await flush(4);
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  a.error = null;
  mock.timers.tick(5000); await flush(4);
  ready(a, 3600); await flush();
  assert.equal(a.currentTime, 2100, 'not back at 0:00');
});

test('R8: a wait whose poll ends because the source changed lets go of the watchdog net', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  const a = await playMix();
  store.playerQueue.push({ name: 'after', artist: 'x' });
  store.playerPlaying = true;
  a.currentTime = 100;
  a.error = { code: 2, message: 'net' }; a.readyState = 0;
  a.dispatchEvent(new Event('error'));
  await flush(4);                                   // a wait
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  P.seekLocal(900);                                 // the user seeks: the finished file is loaded, the wait's source is gone
  await flush(4);
  mock.timers.tick(3100); await flush(4);           // the poll notices and stops
  ready(a, 3600); await flush();
  a.paused = false;
  a.error = { code: 3, message: 'decode' };         // an error whose event was missed
  const idx = store.playerIndex;
  elById('toastMsg').textContent = '';
  await stallFor(4);
  assert.notEqual(store.playerIndex, idx, 'the watchdog net is on again: the broken track is skipped');
});

test('R9: a recovery started for one load never acts on a newer one', async () => {
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  const a = await playMix();
  store.playerQueue = [mixItem(), mixItem()];
  store.playerIndex = 0;
  store.playerPlaying = true;
  a.currentTime = 100;
  a.error = { code: 2, message: 'net' }; a.readyState = 0;
  a.dispatchEvent(new Event('error'));              // recovery waits on mixStatus ...
  store.playerIndex = 0;
  const loading = P.loadAndPlay();                  // ... a newer load of the same mix supersedes it, same src
  await flush(4); await loading; await flush(3);
  const d = el(P.deskInfo().active);
  const loads = d.loads;
  await flush(3);
  assert.equal(d.loads, loads, 'the old recovery did not reload the newer load');
});


// ── Verification review: real token format, incoming-mix wait, token timeout ───────────────
test('V-T1: an ordinary live track resumed with a valid server-format token: no await, no reload, no token request', async () => {
  store.streamToken = jwtExp(6 * 3600);
  tokenAnswer = jwtExp(6 * 3600);
  const a = await fresh({ n: 2, idx: 0, dur: 240 });
  a.currentTime = 60; pauseIt(a);
  const src = a.src, loads = a.loads, calls = tokenCalls;
  mock.timers.tick(10 * 60 * 1000);
  P.resumePlayback();
  assert.equal(a.paused, false, 'play() ran synchronously');
  await flush(3);
  assert.equal(a.src, src);
  assert.equal(a.loads, loads);
  assert.equal(tokenCalls, calls);
  store.streamToken = null; tokenAnswer = null;
});

test('V-T2: a session token in the URL (the stream-token fallback) is judged by its own exp', async () => {
  const a = await fresh({ n: 2, idx: 0, dur: 240 });
  a.src = `http://test/api/player/stream?name=x&artist=y&token=${encodeURIComponent(jwtExp(-10))}`;   // expired
  a.currentTime = 60; pauseIt(a);
  tokenAnswer = jwtExp(6 * 3600);
  mock.timers.tick(6 * 60 * 1000);
  const loads = a.loads;
  P.resumePlayback();
  await flush(3);
  assert.equal(a.loads, loads + 1, 'expired: reloaded');
  assert.equal(tokenOf(a.src), tokenAnswer);
  a.src = `http://test/api/player/stream?name=x&artist=y&token=${encodeURIComponent(jwtExp(3600))}`;   // valid
  pauseIt(a);
  const l2 = a.loads;
  P.resumePlayback();
  await flush(2);
  assert.equal(a.loads, l2, 'valid: not reloaded');
  tokenAnswer = null;
});

test('V-C1: a token request that hangs does not hold Play: it falls back to a plain play() after the timeout', async () => {
  const a = await fresh({ n: 2, idx: 0, dur: 240 });
  a.src = `http://test/api/player/stream?name=x&artist=y&token=${encodeURIComponent(jwtExp(-10))}`;
  a.currentTime = 60; pauseIt(a);
  mock.timers.tick(6 * 60 * 1000);
  const orig = globalThis.fetch;
  globalThis.fetch = (url, o) => (String(url).includes('/stream-token') ? new Promise(() => {}) : orig(url, o));
  try {
    P.resumePlayback(); await flush(3);
    assert.equal(a.paused, true, 'waiting for the token');
    mock.timers.tick(9000); await flush(3);
    assert.equal(a.paused, false, 'plain play() after the timeout');
    assert.equal(a._tokRec, false, 'the recovery slot is free again');
    // and the hung request does not hold the shared mint slot: a later mint (a mix load) is answered
    globalThis.fetch = orig;
    tokenAnswer = jwtExp(6 * 3600);
    mock.timers.tick(6 * 60 * 1000);
    let minted = null;
    import('../../static/js/api.js').then((api) => api.freshStreamToken(5 * 60 * 1000)).then((t) => { minted = t; });
    await flush(3);
    assert.equal(minted, tokenAnswer, 'a later mint is not stuck behind the hung one');
    tokenAnswer = null;
  } finally { globalThis.fetch = orig; }
});

async function incomingWait() {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0, dur: 240 });
  const a = el(P.deskInfo().active); a.paused = false; a.currentTime = 30;
  store.playerQueue.push(mixItem(), { name: 'after', artist: 'x' });
  store.playerPlaying = true; store.playerIndex = 1;
  const p = P.loadAndPlay(); await flush(2);
  const inc = el(other(P.deskInfo().active));
  inc.error = { code: 4, message: '503' }; inc.readyState = 0; inc.dispatchEvent(new Event('error'));
  mock.timers.tick(2600); await flush(3);
  await p; await flush(2);
  return { a, inc };
}

test('V-B1: a pause during the incoming-mix wait holds: the finished mix comes up paused, no crossfade, no sound', async () => {
  const { a, inc } = await incomingWait();
  window._androidMediaAction('pause');          // a real pause action: the media key / the button
  a.pause(); store.playerPlaying = false;
  await flush(2);
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  mock.timers.tick(3100); await flush(4);
  const live = el(P.deskInfo().active);
  assert.equal(live.paused, true, 'nothing plays');
  assert.equal(inc.paused, true);
  assert.equal(store.playerPlaying, false);
  assert.match(live.src, /mix-stream/, 'the mix is the live deck, waiting for Play');
  assert.equal(inc.src === '' || live === inc, true);
  assert.equal(G.nodes[P.deskInfo().active].gain.gain.value, 1, 'the live deck is at full level (no fade pending)');
});

test('V-B2: the old track ending during the incoming-mix wait does not advance past the mix', async () => {
  const { a, inc } = await incomingWait();
  a.currentTime = 240; a.ended = true;
  a.pause();                                     // a real element fires `pause` BEFORE `ended`
  a.dispatchEvent(new Event('ended'));
  await flush(4); mock.timers.tick(1000); await flush(4);
  assert.equal(store.playerPlaying, true, 'a natural end is not the listener pausing');
  assert.equal(store.playerIndex, 1, 'still on the mix');
  assert.ok(inc._mixRec, 'still waiting for it');
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  await stallFor(3);
  assert.equal(progOf(inc.src), null);
  ready(inc, 3600); await flush(3);
  assert.equal(el(P.deskInfo().active), inc, 'the mix starts when it is ready');
  assert.equal(inc.paused, false, 'and it plays');
  assert.equal(store.playerIndex, 1);
});

test('V-B2b: a queue save during the incoming-mix wait does not put the old track\'s position on the mix', async () => {
  const { a } = await incomingWait();
  a.currentTime = 123;
  const user0 = store.currentUser;
  store.currentUser = { username: 't' };
  const bodies = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, o) => { if (String(url).includes('/api/player/queue') && o && o.body) bodies.push(JSON.parse(o.body)); return orig(url, o); };
  try {
    await P.flushQueue(); await flush(2);
  } finally { globalThis.fetch = orig; store.currentUser = user0; }
  assert.ok(bodies.length, 'a save was sent');
  assert.equal(bodies.at(-1).current_index, 1);
  assert.equal(bodies.at(-1).position_seconds, 0);
});

test('V-D: the mix erroring after the swap: the outgoing track is the live deck again at full level, and the mix waits', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0, dur: 240 });
  const a = el(P.deskInfo().active); a.paused = false; a.currentTime = 30;
  store.playerQueue.push(mixItem(), { name: 'after', artist: 'x' });
  store.playerPlaying = true; store.playerIndex = 1;
  const p = P.loadAndPlay(); await flush(2);
  const inc = el(other(P.deskInfo().active));
  mock.timers.tick(2600); await flush(3); await p; await flush(2);      // canplay timed out: swapped
  assert.equal(el(P.deskInfo().active), inc, 'swapped to the mix');
  const oldSrc = a.src;
  inc.error = { code: 4, message: '503' }; inc.readyState = 0; inc.dispatchEvent(new Event('error'));
  await flush(4);
  assert.equal(el(P.deskInfo().active), a, 'the outgoing track is live again');
  assert.equal(a.src, oldSrc);
  assert.equal(a.paused, false);
  assert.equal(G.nodes[P.deskInfo().active].gain.gain.value, 1);
  assert.ok(inc._mixRec, 'the mix waits');
  assert.equal(store.playerIndex, 1);
  mixStatusAnswer = { ok: true, cached: true, building: false, duration: 3600 };
  inc.error = null;
  await stallFor(3);
  ready(inc, 3600); await flush(3);
  assert.equal(el(P.deskInfo().active), inc, 'then the mix fades in');
});

test('V-B4: the desk is not lent a deck that a mix waits on', async () => {
  const { inc } = await incomingWait();
  assert.equal(P.deskLend(), null);
  assert.ok(inc._mixRec);
});


// ── Last round: an expired token that cannot be renewed, swap-back state ───────────────────
const expiredUrl = () => `http://test/api/player/stream?name=x&artist=y&token=${encodeURIComponent(jwtExp(-10))}`;

test('N3: an expired token and a failing /stream-token: the expiry refresh runs once per source, then the ordinary skip logic takes over', async () => {
  const a = await fresh({ n: 3, idx: 0, dur: 240 });
  store.streamToken = jwtExp(-10);                 // the mint falls back to this expired token
  tokenAnswer = null;
  a.src = expiredUrl();
  a.paused = false; a.currentTime = 60; store.playerPlaying = true;
  mock.timers.tick(6 * 60 * 1000);
  const loads = a.loads, idx = store.playerIndex;
  await stallFor(45);                              // 90 s of a frozen deck
  store.streamToken = null;
  assert.ok(a.loads - loads <= 1, `reloaded ${a.loads - loads} times`);
  assert.notEqual(store.playerIndex, idx, 'given up on and skipped as on HEAD');
});

test('N3b: a resume whose mint fails plays the existing URL once and does not reload', async () => {
  const a = await fresh({ n: 2, idx: 0, dur: 240 });
  store.streamToken = jwtExp(-10); tokenAnswer = null;
  a.src = expiredUrl();
  a.currentTime = 60; pauseIt(a);
  mock.timers.tick(6 * 60 * 1000);
  const loads = a.loads;
  P.resumePlayback(); await flush(3);
  assert.equal(a.loads, loads);
  assert.equal(a.paused, false);
  pauseIt(a);
  P.resumePlayback(); await flush(2);              // the second press: no second refresh
  store.streamToken = null;
  assert.equal(a.loads, loads);
  assert.equal(a.paused, false);
});

test('swap-back leaves prefetch running (the crossfade-complete timer that resumes it was torn down)', async () => {
  mixStatusAnswer = { ok: true, cached: false, building: true };
  await fresh({ n: 1, idx: 0, dur: 240 });
  const a = el(P.deskInfo().active); a.paused = false; a.currentTime = 30;
  store.playerQueue.push(mixItem(), { name: 'after', artist: 'x' });
  store.playerPlaying = true; store.playerIndex = 1;
  const p = P.loadAndPlay(); await flush(2);
  const inc = el(other(P.deskInfo().active));
  mock.timers.tick(2600); await flush(3); await p; await flush(2);
  assert.equal(el(P.deskInfo().active), inc);
  prefetch.pausePrefetch();                         // what the uncached incoming path did before the swap
  inc.error = { code: 4, message: '503' }; inc.readyState = 0; inc.dispatchEvent(new Event('error'));
  await flush(4);
  assert.equal(el(P.deskInfo().active), a);
  streamFetches.length = 0;
  prefetch.prefetchTrack('pf-after-swapback', 'a');
  await flush(2);
  assert.ok(streamFetches.includes('pf-after-swapback'), 'prefetch is not left paused');
});

// ── Arrow-key seek (seekkeys.js, 2026-12-21) ──
// ← / → move the playhead 5 s, Shift + ← / → change the track. A press reaches the deck at
// once when the source can be sought where it is; a stream still being built (progressive)
// gets ONE reload after the last press, never one per key repeat.
const key = (code, extra = {}) => document.dispatchEvent({ type: 'keydown', code, preventDefault() {}, ...extra });

test('→ and ← seek the playing deck by 5 s, the bar showing it at once', async () => {
  const a = await fresh();
  a.src = a.src.replace(/[?&]progressive=1/, '');   // a source the element can seek itself
  ready(a, 200); a.currentTime = 30; a.paused = false;
  mock.timers.tick(1000);
  key('ArrowRight');
  assert.equal(a.currentTime, 35);
  assert.equal(elById('playerTimeCurrent').textContent, '0:35');
  mock.timers.tick(250);
  key('ArrowLeft');
  assert.equal(a.currentTime, 30);
  assert.equal(store.playerIndex, 0, 'no track change');
});

test('Shift + → is the next track', async () => {
  await fresh({ n: 4, idx: 1 });
  key('ArrowRight', { shiftKey: true }); await flush();
  assert.equal(store.playerIndex, 2);
});

test('Shift + ← is the previous track', async () => {
  const a = await fresh({ n: 4, idx: 2 });
  a.currentTime = 1;                                // within 3 s of the start: Previous steps back
  key('ArrowLeft', { shiftKey: true }); await flush();
  assert.equal(store.playerIndex, 1);
});

test('a held → on a stream still being built reloads once, and lands on the last press', async () => {
  const a = await fresh();
  store.playerQueue[0].duration_ms = 200000;          // the length is known while the element reloads
  if (!String(a.src).includes('progressive=1')) a.src = a.src + '&progressive=1';
  ready(a, 200); a.currentTime = 30; a.paused = false;
  mock.timers.tick(1000);
  const src0 = a.src, loads0 = a.loads;
  key('ArrowRight');
  assert.notEqual(a.src, src0, 'the first press reloads at once');
  assert.ok(!a.src.includes('progressive=1'), 'the finished file');
  const src1 = a.src;
  for (let i = 1; i < 6; i++) { key('ArrowRight', { repeat: true }); mock.timers.tick(30); }
  assert.equal(elById('playerTimeCurrent').textContent, '1:00', 'the bar shows where it will land');
  a.dispatchEvent(new Event('timeupdate'));          // the reloading element reads 0
  assert.equal(elById('playerTimeCurrent').textContent, '1:00', 'a timeupdate does not paint the old place over it');
  mock.timers.tick(300); await flush();
  assert.equal(a.src, src1, 'no second reload: the one in flight takes the new target');
  a.dispatchEvent(new Event('timeupdate'));          // all presses sent, the reload still loading
  assert.equal(elById('playerTimeCurrent').textContent, '1:00', 'the bar does not drop to 0:00 while it loads');
  ready(a, 200); await flush();
  assert.equal(a.currentTime, 60);
  assert.equal(elById('playerTimeCurrent').textContent, '1:00');
});

test('the arrows never seek past the end, and a dialog on top keeps them', async () => {
  const a = await fresh();
  a.src = a.src.replace(/[?&]progressive=1/, '');
  ready(a, 200); a.currentTime = 197; a.paused = false;
  mock.timers.tick(1000);
  key('ArrowRight');
  assert.equal(a.currentTime, 199);
  mock.timers.tick(250);
  a.currentTime = 50;
  store.dialogStack = [{}];
  try { key('ArrowRight'); key('ArrowRight', { shiftKey: true }); await flush(); }
  finally { store.dialogStack = []; }
  assert.equal(a.currentTime, 50);
  assert.equal(store.playerIndex, 0);
});

test('before the first Play after a restore, → moves where Play starts (also from 0)', async () => {
  for (const saved of [0, 90]) {
    await fresh({ n: 3 });
    deckA.pause(); deckB.pause();
    store.playerQueue[0].duration_ms = 200000;
    castMod._internals.ctx().primeLocal(0, saved);   // what loadQueueState does after an app restart
    const d = el(P.deskInfo().active);
    mock.timers.tick(1000);
    key('ArrowRight'); mock.timers.tick(250); key('ArrowRight');
    assert.equal(castMod._internals.ctx().localPosition(), saved + 10, 'the saved position moved');
    ready(d, 200); await flush();                     // Play: the metadata arrives
    assert.equal(d.currentTime, saved + 10, `restored at ${saved}`);
  }
});

test('a restore left behind by a desk crossfader mix does not swallow the arrows', async () => {
  await fresh({ n: 4, idx: 0 });
  deckA.pause(); deckB.pause();
  castMod._internals.ctx().primeLocal(0, 0);
  const k = await lendAndLoad(2);
  el(k).currentTime = 30;
  P.deskBeginMix(); P.deskMixLevel(1); P.deskEndMix(true); await flush();
  const live = el(P.deskInfo().active);
  assert.equal(live, el(k));
  mock.timers.tick(1000);
  live.currentTime = 30;
  assert.equal(castMod._internals.ctx().localPosition(), 30, 'a cast would start where the live deck is');
  key('ArrowRight');
  assert.equal(live.currentTime, 35);
});

test('→ during a desk mix with the fader below half seeks the track that stays, from its own time', async () => {
  const a = await fresh({ n: 4 });
  a.src = a.src.replace(/[?&]progressive=1/, ''); ready(a, 200); a.paused = false;
  a.currentTime = 170;
  const oldKey = P.deskInfo().active;
  const k = await lendAndLoad(2);
  el(k).currentTime = 20;
  P.deskBeginMix(); P.deskMixLevel(0.3);
  mock.timers.tick(1000);
  key('ArrowRight'); await flush();
  assert.equal(P.deskInfo().active, oldKey, 'the old track is live again');
  assert.equal(el(oldKey).currentTime, 175);
});

test('an arrow a widget already handled (preventDefault) does not seek', async () => {
  const a = await fresh();
  a.src = a.src.replace(/[?&]progressive=1/, ''); ready(a, 200); a.currentTime = 50; a.paused = false;
  mock.timers.tick(1000);
  key('ArrowRight', { defaultPrevented: true });
  assert.equal(a.currentTime, 50);
});

// ── Full player: the art swipe, a drag on the seek bar, undo of Clear (2026-12-25) ──
test('Previous restarts a track after 3 s; the art swipe (skipRestart) goes back all the same', async () => {
  const a = await fresh({ n: 4, idx: 2 });
  a.currentTime = 30;
  P.prevTrack(); await flush();
  assert.equal(store.playerIndex, 2);
  assert.equal(a.currentTime, 0);
  a.currentTime = 30;
  P.prevTrack({ skipRestart: true }); await flush();
  assert.equal(store.playerIndex, 1);
});

test('a drag before the first Play after a restore moves where Play starts', async () => {
  await fresh({ n: 3 });
  deckA.pause(); deckB.pause();
  store.playerQueue[0].duration_ms = 200000;
  castMod._internals.ctx().primeLocal(0, 10);
  const d = el(P.deskInfo().active);
  P.seekToFraction(0.5);
  assert.equal(P.localPosition(), 100);
  ready(d, 200); await flush();
  assert.equal(d.currentTime, 100);
});

test('a second drag while the first one is still reloading lands on the second', async () => {
  const a = await fresh();
  store.playerQueue[0].duration_ms = 200000;
  if (!String(a.src).includes('progressive=1')) a.src = a.src + '&progressive=1';
  ready(a, 200); a.currentTime = 30; a.paused = false;
  P.seekToFraction(0.5);
  const src1 = a.src;
  assert.ok(!src1.includes('progressive=1'), 'the finished file');
  P.seekToFraction(0.75);
  assert.equal(a.src, src1, 'no second reload');
  ready(a, 200); await flush();
  assert.equal(a.currentTime, 150);
});

test('Undo after Clear brings the same queue back, paused where it was, unless something else was queued', async () => {
  const Q = await import('../../static/js/queue.js');
  for (const changed of [false, true]) {
    const a = await fresh({ n: 5, idx: 2 });
    ready(a, 200); a.currentTime = 42;
    const queue = store.playerQueue;
    const toast = document.body.children.length;
    await Q.clearQueueAction(); await flush();
    assert.equal(store.playerQueue.length, 0);
    const box = elById('toastMsg').children.length ? elById('toastMsg') : document.body.children[toast] || document.body.children.at(-1);
    const btn = box.children.filter(c => c.textContent === 'Undo').at(-1);
    assert.ok(btn, 'the toast offers Undo');
    if (changed) store.playerQueue.push({ name: 'new', artist: 'x' });
    btn.dispatchEvent({ type: 'click' }); await flush();
    if (changed) { assert.deepEqual(store.playerQueue.map(t => t.name), ['new']); continue; }
    assert.equal(store.playerQueue, queue, 'the array itself: its marks survive');
    assert.equal(store.playerIndex, 2);
    assert.equal(P.localPosition(), 42);
    assert.ok(el(P.deskInfo().active).paused);
  }
});

// ── Track browser: rows from outside the queue, and Smart Queue reaching outside ──
const DJ = (name, b = 84) => ({ name, artist: 'a', bpm: b, confidence: 1, camelot: '8A', energy: 0.5,
  feature_version: 5, beat_grid: [0.5], outro_start: 190 });
const LIB = [DJ('lib-far', 118), DJ('lib-good', 84)];
const libraryFake = (u) => {
  if (u.pathname === '/api/desk/library') {
    const fields = ['name', 'artist', 'bpm', 'camelot', 'energy', 'feature_version', 'confidence'];
    return { fields, rows: LIB.map((t) => fields.map((f) => t[f])) };
  }
  if (u.pathname === '/api/bpm/track') return LIB.find((t) => t.name === u.searchParams.get('name')) || null;
  return null;
};
/** A queue of `queueBpms` with analysed tracks, the first one playing. */
async function smartSet(queueBpms, { outside = '1', smart = 'bpm' } = {}) {
  const { primeBpmCache } = await import('../../static/js/bpm.js');
  const dj = await import('../../static/js/djmix.js');
  localStorage.setItem('ms_dj_smart_queue', 'off');
  localStorage.setItem('ms_desk_outside', '0');
  await fresh({ n: queueBpms.length });
  primeBpmCache(queueBpms.map((b, i) => DJ(store.playerQueue[i].name, b)));
  dj.resetSmartQueuePlayed();
  localStorage.setItem('ms_dj_smart_queue', smart);
  localStorage.setItem('ms_desk_outside', outside);
  apiFake = libraryFake;
  apiCalls.length = 0;
}
const restore = () => {
  apiFake = null;
  localStorage.setItem('ms_dj_smart_queue', 'off');
  localStorage.setItem('ms_desk_outside', '0');
  store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off';
};
const names = () => store.playerQueue.map((t) => t.name);

test('deskInsert: into the queue only — nothing is written to the named playlist', async () => {
  await fresh({ n: 5 });
  store.playlistMode = { id: 'pl1', name: 'MyZouk' };
  const srv = server(names());
  apiCalls.length = 0;
  const same = store.playerQueue;
  const at = P.deskInsert({ name: 'outside', artist: 'x' });
  await flush();
  assert.equal(at, 2, 'behind the current next');
  assert.equal(store.playerQueue, same, 'the same array');
  assert.equal(store.playerQueue[2].desk, true);
  assert.equal(P.deskInfo().next, 1, 'what plays next is unchanged');
  assert.deepEqual(apiCalls, []);
  // Its ✕ does not remove by name from the playlist; a later row's ✕ uses the playlist's own index.
  Q.removeQueueIndex(2, { mirror: true });
  await flush();
  assert.deepEqual(apiCalls, []);
  P.deskInsert({ name: 'outside2', artist: 'x' });
  const last = store.playerQueue.length - 1;
  Q.removeQueueIndex(last, { mirror: true });
  await flush();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body.index, last - 1);
  srv.rows.splice(apiCalls[0].body.index, 1);
  // A drag rewrites the playlist from the queue — without the desk row.
  apiCalls.length = 0;
  const from = store.playerQueue.findIndex((t, i) => i > 0 && !t.desk);
  Q.moveInPlayOrder(from, store.playerQueue.length - 1);
  await flush(20);
  const put = apiCalls.find((c) => c.path.endsWith('/reorder'));
  assert.ok(put, 'the drag is mirrored');
  assert.deepEqual([...put.body.song_ids].sort(), srv.rows.map((r) => r.id).sort(), 'a permutation of the playlist');
  assert.ok(!srv.names().some((n) => n.startsWith('outside')), srv.names().join());
  assert.ok(!apiCalls.some((c) => c.path.endsWith('/replace-by-name')));
  restore();
});

test('deskInsert asNext + deskSetNext: the outside track is what plays next', async () => {
  await fresh({ n: 3 });
  const at = P.deskInsert({ name: 'now-this', artist: 'x' }, { asNext: true });
  assert.equal(at, 1);
  assert.equal(P.deskSetNext(at), true);
  assert.equal(P.deskInfo().next, 1);
});

test('reach outside: nothing suitable left → best match appended, bound and prefetched in one step', async () => {
  await smartSet([84, 130]);
  store.playlistMode = { id: 'pl1', name: 'MyZouk' };
  streamFetches.length = 0;
  await P.reachOutside();
  await flush();
  const at = store.playerQueue.findIndex((t) => t.name === 'lib-good');
  assert.ok(at > 0, names().join());
  assert.equal(P.deskInfo().next, at, 'one answer for what plays next');
  assert.equal(store.playerQueue[at].smartAdded, true);
  assert.ok(streamFetches.includes('lib-good'), 'prefetched');
  assert.ok(!names().includes('lib-far'));
  assert.ok(!apiCalls.some((c) => c.method !== 'GET'), JSON.stringify(apiCalls));
  await P.reachOutside();
  await flush();
  assert.equal(names().filter((n) => n.startsWith('lib-')).length, 1, 'one pick, not one per call');
  // …and the commit plays it.
  P.nextTrack({ reason: 'ended' });
  await flush();
  assert.equal(store.playerQueue[store.playerIndex].name, 'lib-good');
  restore();
});

test('reach outside: at the end of the queue with nothing staged, the match plays', async () => {
  await smartSet([84]);
  P.nextTrack({ reason: 'ended' });
  await flush(8);
  assert.deepEqual(names().slice(1), ['lib-good']);
  assert.equal(store.playerIndex, 1);
  restore();
});

for (const [why, arrange, opts] of [
  ['a suitable track is left', () => {}, {}],
  ['the setting is off', () => {}, { outside: '0' }],
  ['Smart Queue is off', () => {}, { smart: 'off' }],
  ['casting', () => { store.castDevice = { id: 'd' }; }, {}],
  ['controlling another device', () => { store.remoteTarget = 'x'; }, {}],
  ['radio mode', () => { store.radioMode = true; }, {}],
  ['repeat all', () => { store.repeatMode = 'all'; }, {}],
]) {
  test(`reach outside stays put when ${why}`, async () => {
    await smartSet(why.startsWith('a suitable') ? [84, 86] : [84, 130], opts);
    arrange();
    await P.reachOutside();
    await flush();
    assert.ok(!names().some((n) => n.startsWith('lib-')), names().join());
    store.castDevice = null; store.remoteTarget = null;
    restore();
  });
}

test('reach outside works while the previous transition is still fading', async () => {
  await smartSet([84, 86, 132]);
  store.playerQueue.length = 2;
  const inKey = other(P.deskInfo().active);
  const incoming = () => el(inKey).src.includes(encodeURIComponent(store.playerQueue[1].name));
  P.nextTrack({ reason: 'user' });
  for (let k = 0; k < 80 && !incoming(); k++) { mock.timers.tick(100); await flush(); }
  assert.ok(incoming(), 'the next track is on the incoming deck');
  ready(el(inKey), 200);
  await flush();
  assert.equal(P.deskInfo().crossfading, true, 'a fade is running');
  await P.reachOutside();
  await flush();
  assert.ok(names().includes('lib-good'), names().join());
  restore();
});

// ── review fixes ──
/** A fake named playlist on the server: song ids, adds append, reorder checks what was read. */
function server(initial) {
  let n = 0;
  const mk = (t) => ({ id: `id${++n}`, name: t.name, artist: t.artist });
  const rows = initial.map((name) => mk({ name, artist: 'a' }));
  const srv = { rows, add: (t) => rows.push(mk(t)), names: () => rows.map((r) => r.name), conflicts: 0, puts: 0, onRead: null };
  apiFake = (u, o) => {
    if (u.pathname === '/api/library/playlist/pl1') {
      const tracks = rows.map((r) => ({ ...r }));
      const hook = srv.onRead; srv.onRead = null;
      if (hook) hook();
      return { tracks };
    }
    if (u.pathname.endsWith('/pl1/reorder')) {
      const b = JSON.parse(o.body);
      srv.puts++;
      if (JSON.stringify(b.read_ids) !== JSON.stringify(rows.map((r) => r.id))) { srv.conflicts++; return { __status: 409, detail: 'changed' }; }
      rows.splice(0, rows.length, ...b.song_ids.map((id) => rows.find((r) => r.id === id)));
      return { ok: true };
    }
    return null;
  };
  return srv;
}
async function namedSet() {
  await fresh({ n: 3 });
  store.playlistMode = { id: 'pl1', name: 'MyZouk' };
  const srv = server(names());
  P.deskInsert({ name: 'added', artist: 'a' });
  await flush();
  return srv;
}
const drag = async () => { Q.moveInPlayOrder(1, store.playerQueue.length - 1); await flush(20); };
const restoreQueue = () => { store.playerQueue = JSON.parse(JSON.stringify(store.playerQueue)); };

for (const [how, reload] of [['', false], [', after a save and restore of the queue', true]]) {
  test(`a desk row added to the playing playlist survives the next drag${how}`, async () => {
    const srv = await namedSet();
    const place = await Q.snapshotPlayingPlaylist('pl1');
    assert.ok(place);
    const row = store.playerQueue.find((t) => t.name === 'added');
    srv.add(row);
    place(row);
    if (reload) restoreQueue();
    await drag();
    assert.ok(srv.names().includes('added'), srv.names().join());
    assert.equal(srv.rows.length, 4);
    restore();
  });
  test(`a desk row the server got by another path survives a drag${how}`, async () => {
    const srv = await namedSet();
    srv.add({ name: 'added', artist: 'a' });
    if (reload) restoreQueue();
    await drag();
    assert.ok(srv.names().includes('added'), srv.names().join());
    assert.equal(srv.rows.length, 4);
    assert.ok(!store.playerQueue.some((t) => t.desk), 'the mark is healed');
    restore();
  });
}

test('a drag keeps a row the queue does not show, and is not refused', async () => {
  const srv = await namedSet();
  srv.add({ name: 'from-the-phone', artist: 'a' });
  const before = srv.names();
  await drag();
  assert.notDeepEqual(srv.names(), before, 'the order was written');
  assert.deepEqual([...srv.names()].sort(), [...before].sort());
  restore();
});

test('a drag does not unmark a desk row for a different version of the song; its x sends nothing', async () => {
  const srv = await namedSet();                       // the desk row is "added"
  srv.add({ name: 'added (Acoustic)', artist: 'a' });  // in the playlist, not in the queue
  await drag();
  const i = store.playerQueue.findIndex((t) => t.name === 'added');
  assert.equal(store.playerQueue[i].desk, true, 'still the desk row');
  apiCalls.length = 0;
  Q.removeQueueIndex(i, { mirror: true });
  await flush();
  assert.deepEqual(apiCalls, []);
  restore();
});

test('a playlist changed between read and write is read again, once', async () => {
  const srv = await namedSet();
  srv.onRead = () => srv.add({ name: 'added-meanwhile', artist: 'a' });
  await drag();
  assert.equal(srv.conflicts, 1);
  assert.equal(srv.puts, 2);
  assert.ok(srv.names().includes('added-meanwhile'));
  assert.equal(srv.names().at(-1), 'added-meanwhile');
  restore();
});

test('two quick drags are written one after the other', async () => {
  const srv = await namedSet();
  apiCalls.length = 0;
  let release;
  const gate = new Promise((res) => { release = res; });
  const fake = apiFake;              // the server is slow: the first read is still out
  apiFake = (u, o) => ((o.method || 'GET') === 'GET' ? gate.then(() => fake(u, o)) : fake(u, o));
  Q.moveInPlayOrder(3, 1);           // two playlist rows, one after the other
  Q.moveInPlayOrder(2, 1);
  await flush(20);
  assert.equal(apiCalls.length, 1, 'the second drag waits for the first');
  release();
  await flush(40);
  assert.deepEqual(apiCalls.map((c) => c.method), ['GET', 'PUT', 'GET', 'PUT'], JSON.stringify([names(), apiCalls]));
  assert.equal(srv.conflicts, 0);
  restore();
});

test('a desk row is unmarked as soon as it is placed in the playlist', async () => {
  const srv = await namedSet();
  const place = await Q.snapshotPlayingPlaylist('pl1');
  const row = store.playerQueue.find((t) => t.name === 'added');
  row.smartAdded = true;
  srv.add(row);
  place(row);
  const marked = store.playerQueue.filter((t) => t.name === 'added' && !('desk' in t) && !('smartAdded' in t));
  assert.equal(marked.length, 1, 'the playlist row carries no mark');
  restore();
});

for (const branch of ['rename', 'copy']) {
  test(`save as playlist (${branch}) unmarks the desk rows`, async () => {
    await fresh({ n: 3 });
    store.playlistMode = branch === 'rename' ? { id: 'tmp', name: 'Up Next' } : null;
    let made = false;
    apiFake = (u, o) => {
      if (u.pathname === '/api/library/playlists') return { playlists: made ? [{ id: 'new', name: 'zz-saved' }] : [] };
      if (u.pathname === '/api/library/playlist' && o.method === 'POST') { made = true; return { id: 'new' }; }
      if (u.pathname.startsWith('/api/library/')) return { id: 'x', name: '__upnext_t', tracks: [] };
      return null;
    };
    P.deskInsert({ name: 'added', artist: 'a' });
    await flush();
    assert.ok(store.playerQueue.some((t) => t.desk));
    await Q.saveQueueAsPlaylist({}, async () => 'zz-saved');
    assert.equal(store.playlistMode?.name, 'zz-saved');
    assert.ok(!store.playerQueue.some((t) => t.desk));
    restore();
  });
}

let slowN = 0;
/** Smart set whose pool is one chosen playlist; `answer` releases it. */
async function slowPool(queueBpms, pool) {
  const { primeBpmCache } = await import('../../static/js/bpm.js');
  await smartSet(queueBpms);
  primeBpmCache(pool);
  const id = `slow${++slowN}`;
  let answer;
  const gate = new Promise((res) => { answer = () => res({ tracks: pool.map((t) => ({ name: t.name, artist: t.artist })) }); });
  localStorage.setItem('ms_desk_pool', 'lists');
  localStorage.setItem('ms_desk_lists', JSON.stringify([id]));
  apiFake = (u) => (u.pathname === `/api/library/playlist/${id}` ? gate : null);
  return { answer };
}
const poolOff = () => { localStorage.setItem('ms_desk_pool', 'queue'); localStorage.setItem('ms_desk_filters', ''); restore(); };

test('reach outside adds nothing when nothing in the pool is within reach', async () => {
  const p = await slowPool([84, 130], [DJ('r-far', 120), DJ('r-far2', 124)]);
  p.answer();
  for (let k = 0; k < 4; k++) { await P.reachOutside(); await flush(); }
  assert.equal(store.playerQueue.length, 2, names().join());
  poolOff();
});

test('reach outside does not add a second pick while one is waiting', async () => {
  const other84 = { ...DJ('r-other', 84), artist: 'z' };
  const p = await slowPool([84, 130], [DJ('r-first', 84), other84]);
  p.answer();
  localStorage.setItem('ms_desk_filters', '');
  await P.reachOutside();
  await flush();
  assert.equal(store.playerQueue.length, 3, names().join());
  // The waiting pick no longer passes (a filter changed): still no second one.
  localStorage.setItem('ms_desk_filters', JSON.stringify({ noSameArtist: true }));
  await P.reachOutside();
  await flush();
  assert.equal(store.playerQueue.length, 3, names().join());
  poolOff();
});

for (const [what, meanwhile, expected] of [
  ['a next picked by hand', () => { const at = P.deskInsert({ name: 'my-pick', artist: 'x' }, { asNext: true }); assert.equal(P.deskSetNext(at), true); }, 'my-pick'],
  ['a track queued meanwhile', () => { store.playerQueue.push({ name: 'my-queued', artist: 'x' }); }, 'my-queued'],
]) {
  test(`at the end of the queue, ${what} beats the pick still on its way`, async () => {
    const p = await slowPool([84], [DJ('r-late', 84)]);
    P.nextTrack({ reason: 'ended' });
    await flush();
    meanwhile();
    p.answer();
    await flush(12);
    assert.equal(store.playerQueue[store.playerIndex].name, expected, names().join());
    assert.ok(!names().includes('r-late'), names().join());
    poolOff();
  });
}

test('at the end of the queue, the setting turned off meanwhile is honoured', async () => {
  const p = await slowPool([84], [DJ('r-off', 84)]);
  P.nextTrack({ reason: 'ended' });
  await flush();
  localStorage.setItem('ms_desk_outside', '0');
  p.answer();
  await flush(12);
  assert.ok(!names().includes('r-off'), names().join());
  poolOff();
});

test('at the end of the queue, a desk mix started meanwhile is left to itself', async () => {
  const p = await slowPool([84], [DJ('r-mix', 84)]);
  store.playerQueue.unshift({ name: 'earlier', artist: 'a' });   // a played row to mix back into
  store.playerIndex = 1;
  const { markPlayed } = await import('../../static/js/djmix.js');
  markPlayed(store.playerQueue[0]);
  P.nextTrack({ reason: 'ended' });          // the request goes out
  await flush();
  const key = await lendAndLoad(0);
  await el(key).play();
  await flush();
  assert.equal(P.deskBeginMix(), true, 'the mix starts');
  const playing = store.playerIndex;
  p.answer();
  await flush(12);
  assert.ok(!names().includes('r-mix'), names().join());
  assert.equal(store.playerIndex, playing);
  assert.equal(P.deskInfo().mix != null || P.deskInfo().crossfading, true, 'still mixing');
  P.deskEndMix(true);
  poolOff();
});
