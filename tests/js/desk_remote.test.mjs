// The DJ desk controlled from another device: the real engine and the real djdesk.js
// (the HOST) under the fake DOM of desk_engine.test.mjs, one or two real controllers of
// deskremote.js, and an in-process relay standing where the server is. The server's own
// rules (auth, age, limits) are tests/test_desk_remote.py. Run by file path:
//   node --test tests/js/desk_remote.test.mjs

import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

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
  createChannelMerger() { return node(); }
  createChannelSplitter() { return node(); }
  createStereoPanner() { return node({ pan: param(0) }); }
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
let mixStatusAnswer = { ok: true, cached: false, building: true }; // GET /api/player/mix-stream-status
const mixStatusCalls = [];
let tokenAnswer = null;      // GET /api/player/stream-token answers this token (404 while null)
let tokenCalls = 0;
let cachedNames = new Set(); // stream requests for these track names answer with audio
const streamFetches = [];    // names of every /api/player/stream fetch (prefetch downloads)
const heldNames = new Map(); // name → release(): such a download stays in flight until released

let apiFake = null;          // (url, opts) → JSON answer for the track browser's requests
const apiCalls = [];         // { path, method, body } of every playlist request
let P, Q, D, L, store, prefetch;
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
  globalThis.history = { pushState() {}, replaceState() {}, back() {}, go() {}, state: null };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const winEvents = new FakeEl('window');
  globalThis.addEventListener = (...a) => winEvents.addEventListener(...a);
  globalThis.removeEventListener = (...a) => winEvents.removeEventListener(...a);
  globalThis.dispatchEvent = (e) => winEvents.dispatchEvent(e);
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
    if (u.pathname === '/api/remote/desk') return relay.hostPost(JSON.parse(opts.body));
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
  elById('ddDeckTpl').content = { cloneNode: () => new FakeEl() };
  for (const id of ['ddDeckA', 'ddDeckB']) {
    const kids = new Map();
    elById(id).querySelector = (s) => (kids.has(s) ? kids.get(s) : kids.set(s, new FakeEl('button')).get(s));
    elById(id).querySelectorAll = () => [];
  }
  elById('ddXfGains').children.push(new FakeEl('i'), new FakeEl('i'));
  D = await import('../../static/js/djdesk.js');
  D.init();
  L = await import('../../static/js/deskremote.js');
  deckA = elById('audioElement');
  deckB = doc.body.children.find(c => c instanceof FakeMedia);
  Q = await import('../../static/js/queue.js');
  // As app.js wires them: the queue panel reaches the engine through these refs.
  Q.setPlayerRefs({ loadAndPlay: P.loadAndPlay, hidePlayerBar: P.hidePlayerBar,
    saveQueueDebounced: P.saveQueueDebounced, audio: P.audio, getAudio: P.getAudio });
});


// ── The relay ──
const HOST = 'host-dev';
const relay = {
  posts: [],
  rev: 0,
  cut: false,          // everything the host sent
  ctl: new Map(),     // device → { link, down, sent: [] }
  hostGone: false,
  down: new Set(),
  answer(extra) { return { ok: true, status: 202, headers: { get: () => 'application/json' }, json: async () => ({ server_time: Date.now() / 1000, ...extra }), text: async () => '{}', blob: async () => new Blob([]), body: null }; },
  fake: null,          // stands in for the HOST when this page is the controller
  got: [],             // what that fake host was sent
  hostPost(body) {
    if (this.fake && body.kind !== 'state' && body.kind !== 'end') {
      if (this.cut) return Promise.reject(new TypeError('network'));
      this.got.push(body);
      if (['attach', 'ping', 'sync'].includes(body.kind)) this.deliver({ kind: 'state', sid: body.sid, host_sid: 'h1', from: 'other', from_tab: 'tab-o', data: { rev: ++this.rev, full: true, sections: this.fake, acks: [] } });
      return this.answer({ host_tab: 'tab-o' });
    }
    this.posts.push(body);
    for (const t of body.to) {
      const c = this.ctl.get(t.device);
      if (!c || this.down.has(t.device)) continue;
      c.link.receive(JSON.parse(JSON.stringify({ kind: body.kind, sid: t.sid, host_sid: body.host_sid, from: HOST, from_tab: 'tab-h', data: body.data })));
    }
    return this.answer({ sent: body.to.length });
  },
  deliver(msg) { document.dispatchEvent(new CustomEvent('remote:desk', { detail: msg })); },
  add(device, name = device) {
    const rec = { sent: [], states: [], status: [], fails: [], mirror: null };
    rec.link = L.createController({
      hostId: HOST,
      post: async (body) => {
        if (this.down.has(device)) throw new TypeError('network');
        if (this.hostGone) throw Object.assign(new Error('Device offline'), { status: 404 });
        const msg = JSON.parse(JSON.stringify({ ...body, from: device, from_tab: 'tab-' + device, from_name: name }));
        if (body.kind === 'ctl') msg.expires = body.t + 0.3;
        if (body.kind === 'act') msg.expires = body.t + 2;
        rec.sent.push(msg);
        this.deliver(msg);
        return { server_time: Date.now() / 1000, host_tab: 'tab-h' };
      },
      onState: (m) => { rec.mirror = m; },
      onStatus: (s, reason) => rec.status.push(reason ? `${s}:${reason}` : s),
      onFail: (m) => { if (m) rec.fails.push(m); },
    });
    this.ctl.set(device, rec);
    rec.link.start();
    return rec;
  },
};

// ── Helpers ──
async function flush(rounds = 2) {
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
    await new Promise(res => realSetTimeout(res, 3));
  }
}
/** Advance the clock in small steps, letting the messages travel. */
async function run(ms) {
  for (let t = 0; t < ms; t += 100) { mock.timers.tick(100); await flush(1); }
}
const el = (k) => (k === 'A' ? deckA : deckB);
const gainOf = (k) => G.nodes[k].gain.gain.value;
let seq = 0;
const tracks = (n) => { const tag = `r${++seq}-`; return Array.from({ length: n }, (_, i) => ({ name: `${tag}${i}`, artist: 'a' })); };

async function fresh() {
  if (D.isDeskOpen()) D.closeDesk();
  Object.assign(relay, { fake: null, got: [], cut: false });
  store.deskControlling = false;
  for (const c of relay.ctl.values()) c.link.stop();
  relay.ctl.clear(); relay.down.clear(); relay.hostGone = false;
  if (D.isDeskOpen()) D.closeDesk();
  for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, 200);
  // The previous test's decks stop first: left playing with a frozen clock, the 9 s below
  // fired the stall watchdog, whose skip then landed in THIS test's loads.
  deckA.pause(); deckB.pause();
  await flush(); mock.timers.tick(9000); await flush();
  P.deskRelease(); P.deskSetManual(false); P.deskSetNext(null);
  Object.assign(store, { castDevice: null, remoteTarget: null, shuffleEnabled: false, repeatMode: 'off', radioMode: false, deviceId: HOST, tabId: 'tab-h' });
  Q.resetShuffleOrder();
  deckA.pause(); deckB.pause();
  store.playerQueue = tracks(5);
  store.playerIndex = 0;
  await P.loadAndPlay();
  await flush();
  G = G || P.deskGraph();
  const a = el(P.deskInfo().active);
  ready(a, 200);
  a.currentTime = 30;
  mock.timers.tick(600); await flush();
  relay.posts.length = 0;
}
async function connect(device = 'phone') {
  const c = relay.add(device);
  await flush(); await run(400);
  assert.equal(c.link.status, 'live', 'controller is live');
  return c;
}
const hostSidOf = (c) => c.sent.map((m) => m.host_sid).filter(Boolean).at(-1);
const liveKey = () => P.deskInfo().active;
const otherKey = () => (liveKey() === 'A' ? 'B' : 'A');
/** The controller loads queue row `i` onto the free deck. */
async function load(c, i) {
  const done = c.link.act('load', { item: { ...store.playerQueue[i] }, qi: i });
  await flush();
  await run(200);
  const k = P.deskInfo().loan;
  assert.ok(k, `a deck is lent ${JSON.stringify([c.fails, relay.posts.flatMap((p) => p.data?.acks || []), P.deskInfo().blocked, P.deskInfo().busy, P.deskInfo().crossfading])}`);
  ready(el(k), 180);
  await run(400);
  assert.deepEqual(await done, { ok: true, msg: '' });
  return k;
}

beforeEach(async () => { errors.length = 0; });

// ── Tests ──
test('without a controller the desk sends nothing', async () => {
  await fresh();
  await D.openDesk({ here: true });
  await run(3000);
  assert.equal(relay.posts.length, 0);
});

test('attach opens the desk on the host and mirrors both decks', async () => {
  await fresh();
  assert.equal(D.isDeskOpen(), false);
  const c = await connect();
  assert.equal(D.isDeskOpen(), true);
  const m = c.mirror;
  assert.equal(m.decks[m.info.active].item.name, store.playerQueue[0].name);
  assert.equal(m.pos[m.info.active].paused, false);
  assert.equal(m.queue.rows.length, 5);
});

test('the host names an unnamed controller by its reported label, never the raw id (DJMIX-11)', async () => {
  await fresh();
  const id = 'c0ffee12-3456-7890-abcd-ef0123456789';
  store.remoteDevices = { [id]: { name: '', label: 'Chrome on Android', online: true } };
  try {
    const c = relay.add(id, '');
    await flush(); await run(400);
    assert.equal(c.link.status, 'live');
    assert.equal(document.getElementById('ddRemoteBadge').textContent, 'Controlled by Chrome on Android');
    c.link.stop();
  } finally { store.remoteDevices = {}; }
});

test('a load is applied once, however often it arrives', async () => {
  await fresh();
  const c = await connect();
  const item = { name: 'from-library', artist: 'z' };
  const done = c.link.act('add', { item });
  await flush(); await run(300);
  assert.equal((await done).ok, true);
  const msg = c.sent.find((m) => m.kind === 'act');
  relay.deliver(msg); relay.deliver(msg);
  await run(300);
  assert.equal(store.playerQueue.filter((t) => t.name === 'from-library').length, 1);
  assert.equal(store.playerQueue.length, 6);
});

test('an action that arrives late is refused and not applied', async () => {
  await fresh();
  const c = await connect();
  await run(2500);
  relay.deliver({ kind: 'act', sid: c.link.link, from: 'phone', from_tab: 'tab-phone', host_sid: hostSidOf(c),
    id: 'late:1', name: 'manual', args: { on: true }, expires: Date.now() / 1000 - 1 });
  await run(300);
  assert.equal(P.deskInfo().manual, false);
  const acks = relay.posts.flatMap((p) => p.data?.acks || []);
  assert.deepEqual(acks.find((a) => a.id === 'late:1'), { sid: c.link.link, id: 'late:1', ok: false, msg: 'Too late — not applied' });
});

test('crossfader from the controller drives the real gains; an older value never wins', async () => {
  await fresh();
  const c = await connect();
  const from = liveKey();
  const to = await load(c, 2);
  const x = (t) => (from === 'A' ? t : 1 - t);      // slider position for a mix amount
  c.link.move('fader', x(0.3));
  await run(300);
  assert.equal(P.deskInfo().mixing, true);
  assert.ok(Math.abs(gainOf(to) - Math.sin(0.3 * Math.PI / 2)) < 1e-9, `gain ${gainOf(to)}`);
  assert.equal(c.link.holds('fader'), true, 'a dragged control is held against echoes');
  const first = c.sent.find((m) => m.kind === 'ctl');
  const done = c.link.release('fader', x(0.6));
  await flush(); await run(300);
  assert.equal((await done).ok, true);
  assert.equal(c.link.holds('fader'), false);
  relay.deliver(first);                              // overtaken on the way
  await run(300);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.6) < 1e-9);
  assert.ok(Math.abs(c.mirror.mix.t - 0.6) < 1e-9, 'the controller sees the host value');
});

test('link loss mid-mix: the host keeps playing where it is, the controller is inert, nothing jumps back', async () => {
  await fresh();
  const c = await connect();
  const from = liveKey();
  const to = await load(c, 2);
  const x = (t) => (from === 'A' ? t : 1 - t);
  c.link.move('fader', x(0.4));
  await run(300);
  relay.down.add('phone');
  c.link.move('fader', x(0.9));                      // never arrives
  await run(5000);
  assert.equal(c.link.status, 'lost');
  assert.equal(P.deskInfo().mixing, true);
  assert.equal(el(from).paused, false);
  assert.equal(el(to).paused, false);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.4) < 1e-9);
  assert.equal(c.link.move('fader', x(0.95)), false);
  assert.equal((await c.link.act('mixNow')).ok, false);
  const sentBefore = c.sent.length;
  relay.down.delete('phone');
  await run(5000);
  assert.equal(c.link.status, 'live');
  assert.ok(!c.sent.slice(sentBefore).some((m) => m.kind === 'ctl' || m.kind === 'act'), 'nothing is replayed');
  c.link.move('fader', x(0.99));                     // the finger is still down from before
  await run(300);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.4) < 1e-9, 'the old gesture moves nothing');
  c.link.release('fader', x(0.99));
  await run(100);
  c.link.release('fader', x(0.5));                   // a new one does
  await flush(); await run(300);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.5) < 1e-9);
});

test('a nudge whose release is lost ends by itself', async () => {
  await fresh();
  const c = await connect();
  const k = liveKey();
  const base = el(k).playbackRate;
  c.link.move('nudge_' + k, 1);
  await run(100);
  assert.ok(el(k).playbackRate > base);
  relay.down.add('phone');
  await run(1500);
  assert.equal(el(k).playbackRate, base);
});

test('two controllers: the last move wins and both see it', async () => {
  await fresh();
  const a = await connect('phone');
  const b = await connect('tablet');
  const done = a.link.act('manual', { on: true });
  await flush(); await run(300);
  await done;
  assert.equal(b.mirror.info.manual, true);
  b.link.act('manual', { on: false });
  await flush(); await run(300);
  assert.equal(P.deskInfo().manual, false);
  assert.equal(a.mirror.info.manual, false);
});

test('host tab gone: the controller says so instead of sending into nothing', async () => {
  await fresh();
  const c = await connect();
  relay.hostGone = true;
  await run(3000);
  assert.equal(c.link.status, 'lost');
  await run(16000);
  assert.equal(c.link.status, 'ended');
  assert.equal(c.status.at(-1), 'ended:gone');
});

test('closing the desk on the host ends the session, and a re-attach does not reopen it', async () => {
  await fresh();
  const c = await connect();
  await run(2500);
  const hostSid = hostSidOf(c);
  relay.down.add('phone');                           // the goodbye is lost
  D.closeDesk();
  await run(5000);
  relay.down.delete('phone');
  await run(5000);
  assert.equal(D.isDeskOpen(), false);
  assert.equal(c.status.at(-1), 'ended:closed');
  assert.ok(c.sent.some((m) => m.kind === 'attach' && m.host_sid === hostSid), 'the re-attach names the desk it had');
});

test('casting on the host ends the session', async () => {
  await fresh();
  const c = await connect();
  store.castDevice = { id: 'x', name: 'Receiver' };
  await run(1000);
  assert.equal(c.status.at(-1), 'ended:cast');
  store.castDevice = null;
});

test('the engine stays the only writer of volume: a controller never lifts the lent deck', async () => {
  await fresh();
  const c = await connect();
  P.setVolume(0.4);
  const k = await load(c, 1);
  assert.equal(el(k).volume, 1);
  assert.equal(el(liveKey()).volume, 0.4);
});

test('transport, seek and pitch from the controller act on the host deck', async () => {
  await fresh();
  const c = await connect();
  const k = await load(c, 2);
  const press = async (name, args) => {
    const done = c.link.act(name, args);
    await flush(); await run(400);
    assert.deepEqual(await done, { ok: true, msg: '' }, name);
  };
  await press('play', { key: k, on: false });
  assert.equal(el(k).paused, true);
  await press('play', { key: k, on: true });
  assert.equal(el(k).paused, false);
  await press('seek', { key: k, frac: 0.5 });
  assert.ok(Math.abs(el(k).currentTime - 90) < 1, `position ${el(k).currentTime}`);
  const done = c.link.release('rate_' + k, 1.04);
  await flush(); await run(300);
  assert.equal((await done).ok, true);
  assert.ok(Math.abs(el(k).playbackRate - 1.04) < 1e-9);
  assert.equal(errors.length, 0, errors.map((e) => e?.stack || String(e)).join('\n'));
});

/** The host plays queue row `i` (a real row load, settled). A row load the previous test
 *  left in flight (its advance lands late) is let through first, readied like any other. */
async function playRow(i) {
  for (let n = 0; n < 3; n++) {
    for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, 200);
    await run(1000);
  }
  deckA.pause(); deckB.pause();
  store.playerIndex = i;
  const done = P.loadAndPlay();
  await flush();
  for (let n = 0; n < 4; n++) {
    for (const d of [deckA, deckB]) if (d.src && d.readyState === 0) ready(d, 200);
    await run(1000);
  }
  await done;
  assert.equal(P.deskInfo().index, i, 'the host plays row ' + i);
  assert.equal(P.deskInfo().deskNext, null);
}

test('Load binds a row still to come as next; the deck given back unused restores the old next', async () => {
  await fresh();
  await playRow(0);
  const c = await connect();
  await load(c, 3);
  assert.equal(P.deskInfo().deskNext, 3, 'the loaded row plays next');
  P.deskRelease(); await flush(); await run(200);
  assert.equal(P.deskInfo().deskNext, null, 'released unused: the next it replaced (none) is back');
});

test('Load of an already-played row (History tab) never binds it: the player is not sent back', async () => {
  await fresh();
  await playRow(3);
  const c = await connect();
  await load(c, 1);
  assert.equal(P.deskInfo().deskNext, null, 'a played row is not what plays next');
  assert.equal(P.deskInfo().next, 4, 'Auto still goes on to the row after the playing one');
});

test('Load of a played song that also sits later in the queue binds the later copy', async () => {
  await fresh();
  store.playerQueue.push({ ...store.playerQueue[1] });   // row 5 = the same song as row 1
  await playRow(3);
  const c = await connect();
  await load(c, 1);
  assert.equal(P.deskInfo().deskNext, 5, 'the copy still to come is bound, not the played row');
});

test('under shuffle Load leaves the permutation and the next alone', async () => {
  await fresh();
  await playRow(0);
  store.shuffleEnabled = true;
  Q.resetShuffleOrder();
  await run(300);
  const c = await connect();
  const order = JSON.stringify(Q.playOrder());
  const next = P.deskInfo().next;
  await load(c, 3);
  assert.equal(P.deskInfo().deskNext, null);
  assert.equal(JSON.stringify(Q.playOrder()), order, 'the saved shuffle order is untouched');
  assert.equal(P.deskInfo().next, next);
});

// ── This page as the CONTROLLER (a fake host answers) ──
/** Opens another device's desk here, fed with a real host snapshot. */
async function control() {
  await fresh();
  const c = await connect();
  const sections = JSON.parse(JSON.stringify(c.mirror));
  c.link.stop(); relay.ctl.clear();
  D.closeDesk();
  await flush();
  relay.fake = sections;
  await D.openRemoteDesk('other');
  await flush(); await run(300);
}
const moves = (name) => relay.got.filter((m) => m.kind === 'ctl').flatMap((m) => m.items).filter((i) => i.c === name);
const ev = (target, type, extra = {}) => { const e = Object.assign(new Event(type, { cancelable: true }), extra); target.dispatchEvent(e); return e; };
async function outage() {
  relay.cut = true;
  ev(window, 'offline');
  await flush();
}
async function reconnect() {
  relay.cut = false;
  await run(2600);
  relay.got.length = 0;
}

test('a drag cut by the link does not swallow the next one', async () => {
  await control();
  const f = elById('ddXfader');
  const drag = async (v) => { ev(f, 'pointerdown'); f.value = v; ev(f, 'input'); await run(200); };
  await drag('300');
  assert.equal(moves('fader').at(-1).v, 0.3);
  await outage();
  ev(f, 'pointerup'); ev(f, 'change');
  await reconnect();
  await drag('700');
  assert.equal(moves('fader').at(-1)?.v, 0.7);
  ev(f, 'pointerup');
});

test('a nudge cut by the link does not swallow the next one', async () => {
  await control();
  const key = (type) => ev(window, type, { key: 's', code: 'KeyS' });
  key('keydown'); await run(200);
  const name = moves('nudge_A').length ? 'nudge_A' : 'nudge_B';
  assert.equal(moves(name).at(-1).v, 1);
  await outage();
  key('keyup');
  await reconnect();
  key('keydown'); await run(200);
  assert.equal(moves(name).at(-1)?.v, 1);
  key('keyup');
});

test('a controller that was playing is silent, and nothing starts it until it leaves', async () => {
  await fresh();
  const c = await connect();
  const sections = JSON.parse(JSON.stringify(c.mirror));
  c.link.stop(); relay.ctl.clear(); D.closeDesk(); await flush();
  assert.equal(el(liveKey()).paused, false, 'playing before');
  const queue = JSON.stringify(store.playerQueue), index = store.playerIndex;
  relay.fake = sections;
  await D.openRemoteDesk('other');
  await flush(); await run(300);
  const silent = (what) => assert.ok(deckA.paused && deckB.paused, `${what}: a deck plays`);
  silent('on entry');
  const loads = deckA.loads + deckB.loads;
  for (const [what, press] of [
    ['play', () => P.resumePlayback()], ['next', () => P.nextTrack()], ['previous', () => P.prevTrack()],
    ['load and play', () => P.loadAndPlay()], ['a direct play()', () => { deckA.play(); deckB.play(); }],
  ]) {
    await press(); await flush(); await run(300);
    silent(what);
  }
  await run(30_000);
  silent('watchdogs');
  assert.equal(JSON.stringify(store.playerQueue), queue);
  assert.equal(store.playerIndex, index);
  assert.equal(deckA.loads + deckB.loads, loads, 'no load');
  D.closeDesk();
  await run(3000);
  silent('after leaving');
  P.resumePlayback(); await flush();
  assert.equal(el(liveKey()).paused, false, 'the player is the user’s again');
});

test('Space on the controller does not reach its own player', async () => {
  await control();
  assert.equal(ev(window, 'keydown', { key: ' ', code: 'Space' }).defaultPrevented, true);
});

test('the help sheet leaves Enter and Space to the desk and gives focus back where it was (DJMIX-8)', async () => {
  await fresh();
  const ids = ['ddHelp', 'ddHelpShade', 'ddHelpBtn', 'ddHelpClose', 'ddMixNow', 'ddMixPhrase'];
  const [help, shade, helpBtn, , mixNow, phrase] = ids.map(elById);
  const desk = elById('djDesk');
  for (const id of ids) {
    const e = elById(id);
    Object.assign(e, { isConnected: true, getClientRects: () => [{}], focus() { document.activeElement = e; } });
    if (id !== 'ddHelp' && id !== 'ddHelpShade') e.tagName = 'BUTTON';
  }
  help.contains = (e) => e === help || e === elById('ddHelpClose');
  desk.contains = (e) => ids.some((id) => elById(id) === e);
  help.hidden = shade.hidden = true;
  const key = (k, code = k) => ev(window, 'keydown', { key: k, code });
  const click = (e) => ev(e, 'click');
  try {
    await D.openDesk({ here: true }); await run(200);
    assert.equal(document.activeElement, mixNow, 'the desk opens on Mix now');

    key('?', 'Slash');
    assert.deepEqual([help.hidden, shade.hidden], [false, false]);
    assert.equal(document.activeElement, help, 'no button takes Enter while the sheet is read');
    key('Escape');
    assert.deepEqual([help.hidden, shade.hidden, D.isDeskOpen()], [true, true, true]);
    assert.equal(document.activeElement, mixNow, '? then Esc: Enter still means Mix now');

    phrase.focus(); key('?', 'Slash'); key('Escape');
    assert.equal(document.activeElement, phrase);

    document.activeElement = document.body;   // WebKit: a clicked button is not focused
    click(helpBtn); key('Escape');
    assert.equal(document.activeElement, helpBtn, 'opened by its button, focus goes back to it');

    phrase.focus(); key('?', 'Slash'); phrase.isConnected = false;
    document.activeElement = document.body;   // the tap on the shade took focus off the sheet
    click(shade);
    assert.equal(help.hidden, true);
    assert.equal(document.activeElement, mixNow, 'the old place is gone: the default');

    key('?', 'Slash');
    const at = store.playerIndex;
    const enter = key('Enter'); await flush();
    assert.equal(help.hidden, false, 'Enter does not close the sheet');
    assert.equal(enter.defaultPrevented, true, 'the desk took Enter');
    assert.equal(store.playerIndex, at + 1, 'and it mixed');
  } finally {
    D.closeDesk();
    document.activeElement = document.body;
    await flush();
  }
});

// ── Host guards ──
const raw = (c, extra) => relay.deliver({ sid: c.link.link, from: 'phone', from_tab: 'tab-phone', host_sid: hostSidOf(c), expires: Date.now() / 1000 + 1, ...extra });

test('one action id is applied once', async () => {
  await fresh();
  const c = await connect();
  await run(2500);
  const k = await load(c, 2);
  assert.equal(el(k).paused, false);
  const msg = { kind: 'act', id: 'dup:1', name: 'play', args: { key: k } };      // a toggle
  raw(c, msg); raw(c, msg);
  await run(500);
  assert.equal(el(k).paused, true);
});

test('the host ignores an overtaken value, and one addressed to another desk', async () => {
  await fresh();
  const c = await connect();
  await run(2500);
  const k = await load(c, 2);
  const x = (t) => (k === 'B' ? t : 1 - t);
  raw(c, { kind: 'ctl', items: [{ c: 'fader', seq: 9, v: x(0.3) }] });
  await run(300);
  raw(c, { kind: 'ctl', items: [{ c: 'fader', seq: 8, v: x(0.8) }] });
  await run(300);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.3) < 1e-9, 'older sequence');
  raw(c, { kind: 'ctl', host_sid: 'someoldsid', items: [{ c: 'fader', seq: 10, v: x(0.8) }] });
  await run(300);
  assert.ok(Math.abs(P.deskInfo().mixLevel - 0.3) < 1e-9, 'another desk');
});

test('a press on a deck that changed track is refused', async () => {
  await fresh();
  const c = await connect();
  const done = c.link.act('play', { key: liveKey(), track: 'something else' });
  await flush(); await run(400);
  assert.deepEqual(await done, { ok: false, msg: 'The deck changed — try again' });
  assert.equal(el(liveKey()).paused, false);
});

test('a nudge that changes sign restarts on the host', async () => {
  await fresh();
  const c = await connect();
  const k = liveKey();
  const base = el(k).playbackRate;
  c.link.move('nudge_' + k, 1);
  await run(100);
  assert.ok(el(k).playbackRate > base);
  c.link.move('cuevol', 0.5);               // a message has just left: the next ones wait
  c.link.release('nudge_' + k, 0);          // released and pressed the other way before
  c.link.move('nudge_' + k, -1);            // the 40 ms flush
  await run(200);
  assert.ok(el(k).playbackRate < base, `rate ${el(k).playbackRate}`);
});

test('a final value overtaken before it was sent is not reported as lost', async () => {
  await fresh();
  const c = await connect();
  c.link.move('cuevol', 0.1);
  const results = [c.link.release('cuevol', 0.2), c.link.release('cuevol', 0.3), c.link.release('cuevol', 0.4)];
  await flush(); await run(2000);
  assert.deepEqual((await Promise.all(results)).map((r) => r.ok), [true, true, true]);
  assert.deepEqual(c.fails, []);
});

test('an error of a press on the host is not the answer to a pending load', async () => {
  await fresh();
  const c = await connect();
  const done = c.link.act('load', { item: { ...store.playerQueue[2] }, qi: 2 });
  await flush(); await run(200);
  const k = P.deskInfo().loan;
  assert.ok(k && el(k).readyState === 0, 'the load is pending');
  ev(window, 'keydown', { key: 'e', code: 'KeyE' });      // Sync: refused here, with a toast of its own
  ready(el(k), 180);
  await run(600);
  assert.deepEqual(await done, { ok: true, msg: '' });
});

test('cue on a row that is not in the queue switches off again', async () => {
  await fresh();
  const cue = await import('../../static/js/cuebus.js');
  cue.setCueSettings({ mode: 'split' });
  const c = await connect();
  const press = async () => {
    const done = c.link.act('cueRow', { item: { name: 'not-queued', artist: 'z' } });
    await flush(); await run(200);
    const k = P.deskInfo().loan;
    if (k && el(k).readyState === 0 && el(k).src) ready(el(k), 180);
    await run(600);
    await done;
  };
  try {
    await press();
    assert.equal(cue.previewState()?.item?.name, 'not-queued', 'previewing');
    await press();
    assert.equal(cue.previewState(), null);
  } finally {
    cue.stopPreview();
    cue.setCueSettings({ mode: 'off' });
  }
});

test('the state of a 2000-row queue with long titles fits a message', async () => {
  await fresh();
  const c = await connect();
  const long = 'Příliš žluťoučký kůň úpěl ďábelské ódy '.repeat(4);
  for (let i = 0; i < 2000; i++) store.playerQueue.push({ name: `${long}${i}`, artist: long });
  relay.posts.length = 0;
  await run(1500);
  const sizes = relay.posts.map((p) => new TextEncoder().encode(JSON.stringify(p)).length);
  assert.ok(Math.max(...sizes) < 512 * 1024, `${Math.max(...sizes)} bytes`);
  assert.ok(c.mirror.queue.rows.length > 300);
  // Deep in the queue the window moves with the playing row.
  store.playerIndex = 1800;
  relay.posts.length = 0;
  await run(1500);
  const { off, rows } = c.mirror.queue;
  assert.ok(off <= 1800 && off + rows.length > 1900, `rows ${off}..${off + rows.length}`);
  assert.equal(rows[1800 - off].name, store.playerQueue[1800].name);
});

test('the host posts at most every 40 ms and backs off after a refusal', async () => {
  let refuse = false, n = 0;
  const at = [];
  const host = L.createHost({
    post: async () => { at.push(Date.now()); if (refuse) throw Object.assign(new Error('429'), { status: 429 }); return {}; },
    snapshot: () => ({ info: { n: ++n } }), apply: async () => ({ ok: true }), move: () => ({ ok: true }), onControllers: () => {},
  });
  const flood = async (ms) => { for (let t = 0; t < ms; t += 5) { host.publish(); mock.timers.tick(5); await flush(1); } };
  host.receive({ kind: 'attach', sid: 'x', from: 'p', from_tab: 't' });
  await flood(400);
  const gap = (list) => Math.min(...list.slice(1).map((t, i) => t - list[i]));
  assert.ok(at.length > 5 && gap(at) >= 40, `gap ${gap(at)}`);
  refuse = true; at.length = 0;
  await flood(1500);
  assert.ok(at.length <= 4, `${at.length} posts while refused`);
  host.end('closed');
});

test('one stalled request does not move the clock estimate', () => {
  const clock = L.serverClock(() => 0);
  clock.sample(0, 10, 0.005);
  clock.sample(1000, 2450, 2.445);          // the answer was made 1.4 s after the request left
  assert.ok(Math.abs(clock.now()) < 0.05, `offset ${clock.now()}`);
  clock.sample(3000, 3010, 8.005);          // the clock really jumped
  assert.ok(Math.abs(clock.now() - 5) < 0.05, `offset ${clock.now()}`);
});

test('Next pressed just before the desk opens leaves no latch: the player works afterwards', async () => {
  await control();                        // a host snapshot to open with
  const sections = relay.fake;
  D.closeDesk(); await flush();
  await fresh();
  relay.fake = sections;
  mock.timers.tick(1000);                 // past the Next throttle
  P.nextTrack();                          // loads after an import: still pending
  await D.openRemoteDesk('other');
  await flush(); await run(1000);
  assert.equal(store.playerIndex, 0, 'the queue did not move under desk control');
  D.closeDesk(); await run(1000);
  P.nextTrack(); await flush(); await run(300);
  assert.equal(store.playerIndex, 1, 'Next works');
});

test('the queue sent names only rows that were sent, shuffle on', async () => {
  await fresh();
  const c = await connect();
  const long = 'Příliš žluťoučký kůň úpěl ďábelské ódy '.repeat(4);
  for (let i = 0; i < 2600; i++) store.playerQueue.push({ name: `${long}${i}`, artist: long });
  store.playerIndex = 1800;
  store.shuffleEnabled = true;
  Q.resetShuffleOrder();
  await run(1500);
  const { off, rows, order } = c.mirror.queue;
  assert.ok(off > 0 && off + rows.length < store.playerQueue.length, `window ${off}..${off + rows.length}`);
  assert.ok(order.includes(1800));
  assert.deepEqual(order.filter((i) => i < off || i >= off + rows.length), []);
});

test('the guard goes when the link has ended, with the end screen still open', async () => {
  await control();
  relay.deliver({ kind: 'end', sid: relay.got[0].sid, host_sid: 'h1', from: 'other', from_tab: 'tab-o', data: { reason: 'closed' } });
  await flush();
  assert.ok(D.isDeskOpen(), 'the end screen is up');
  P.resumePlayback(); await flush();
  assert.equal(el(liveKey()).paused, false);
});

test('a radio refill in flight when control begins adds nothing', async () => {
  await control();
  const sections = relay.fake;
  D.closeDesk(); await flush();
  await fresh();
  relay.fake = sections;
  let answer;
  apiFake = (u) => (u.pathname === '/api/radio' ? new Promise((res) => { answer = res; }) : null);
  try {
    store.radioMode = true;
    store.playerIndex = store.playerQueue.length - 1;
    mock.timers.tick(1000);
    P.nextTrack(); await flush(); await run(300);
    assert.ok(answer, 'the refill is on its way');
    const queue = JSON.stringify(store.playerQueue), index = store.playerIndex;
    await D.openRemoteDesk('other');
    await flush();
    answer({ tracks: tracks(3) });
    await flush(); await run(300);
    assert.equal(JSON.stringify(store.playerQueue), queue);
    assert.equal(store.playerIndex, index);
  } finally { apiFake = null; store.radioMode = false; store.radioLoading = false; }
});

test('the cast toggle of a desk controller does not start the speaker', async () => {
  await control();
  const sections = relay.fake;
  D.closeDesk(); await flush();
  await fresh();
  relay.fake = sections;
  const posts = [];
  apiFake = (u) => (u.pathname.startsWith('/api/dlna/') ? (posts.push(u.pathname), { ok: true }) : null);
  try {
    const cast = await import('../../static/js/cast.js');
    store.castDevice = { id: 'r', name: 'R' };
    await D.openRemoteDesk('other');
    await flush(); await run(300);
    await cast.castToggle(); await flush();
    assert.deepEqual(posts.filter((p) => p === '/api/dlna/play'), []);
  } finally { apiFake = null; D.closeDesk(); store.castDevice = null; }
});
