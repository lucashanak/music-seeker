// The effect code of "headphones on another device": cuesignal.js (the wire), cuesend.js
// (the desk's end) and cuelisten.js (the listening end), over a fake network, a fake
// RTCPeerConnection and a fake DOM. Run: node --test tests/js/desk_peer.test.mjs
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let sig, snd, lst, store;
let posts = [];              // every /api/remote/signal body, in order, delivered or not
let logs = [];               // every client-log body
let net = () => 202;         // body → status, or 'offline' (fetch rejects)
let pcs = [];
let audios = [];
let bar = null;

const sdpText = (n) => `v=0\r\ns=${n}\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n`;

function emitter() {
  const ls = {};
  return {
    addEventListener(t, f) { (ls[t] ||= new Set()).add(f); },
    removeEventListener(t, f) { ls[t]?.delete(f); },
    dispatchEvent(e) { for (const f of [...(ls[e.type] || [])]) f(e); return true; },
    fire(t, ev = {}) { for (const f of [...(ls[t] || [])]) f({ type: t, ...ev }); },
  };
}

class FakePC {
  constructor() {
    this.connectionState = 'new'; this.iceConnectionState = 'new';
    this.localDescription = null; this.remoteDescription = null;
    this.candidates = []; this.closed = false; this.remoteCalls = 0;
    this.gate = null;                       // a test holds setRemoteDescription / createAnswer
    pcs.push(this);
  }
  addTransceiver() {}
  getSenders() { return []; }
  async getStats() { return new Map(); }
  async createOffer() { return { type: 'offer', sdp: sdpText('offer') }; }
  async createAnswer() { if (this.gate) await this.gate; return { type: 'answer', sdp: sdpText('answer') }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) { this.remoteCalls++; if (this.gate && d.type === 'answer') await this.gate; this.remoteDescription = d; }
  async addIceCandidate(c) { this.candidates.push(c.candidate); }
  close() { this.closed = true; }
  state(s) { this.connectionState = s; this.onconnectionstatechange?.(); }
}

function element(tag) {
  const kids = {};
  const e = {
    ...emitter(), tagName: tag, style: { setProperty() {} }, dataset: {}, hidden: false, textContent: '', value: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    offsetHeight: 40, setAttribute() {}, appendChild() {},
    remove() { if (e === bar) bar = null; e.removed = true; },
    querySelector(sel) { return (kids[sel] ||= element('child')); },
    querySelectorAll: () => [],
    set innerHTML(v) { bar = e; }, get innerHTML() { return ''; },
  };
  if (tag === 'audio') {
    Object.assign(e, {
      paused: true, ended: false, volume: 1, srcObject: null,
      play() { e.paused = false; return Promise.resolve(); },
      // The element reports a pause later, as a browser does.
      pause() { if (!e.paused) { e.paused = true; queueMicrotask(() => e.fire('pause')); } },
    });
    audios.push(e);
  }
  return e;
}

before(async () => {
  const ls = new Map();
  globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) };
  const body = element('body');
  body.style.setProperty = () => {};
  globalThis.document = {
    ...emitter(), body, activeElement: null,
    createElement: element, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  };
  globalThis.window = { ...emitter() };
  globalThis.history = { pushState() {}, back() {} };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'test', onLine: true }, configurable: true });
  globalThis.RTCPeerConnection = FakePC;
  globalThis.MediaStream = class { constructor(t = []) { this.t = t; } };
  globalThis.fetch = async (url, opts = {}) => {
    const answer = (status, data = {}) => ({ status, ok: status < 300, statusText: String(status), headers: { get: () => null }, json: async () => data });
    if (url.endsWith('/api/remote/ice')) return answer(200, { ice_servers: [] });
    if (url.endsWith('/api/player/client-log')) { logs.push(JSON.parse(opts.body)); return answer(204); }
    const b = JSON.parse(opts.body);
    posts.push({ ...b, auth: opts.headers?.Authorization || null });
    const s = net(b);
    if (s === 'offline') throw new TypeError('Failed to fetch');
    return answer(s, {});
  };
  sig = await import('../../static/js/cuesignal.js');
  snd = await import('../../static/js/cuesend.js');
  lst = await import('../../static/js/cuelisten.js');
  ({ store } = await import('../../static/js/store.js'));
  store.tabId = 'mytab'; store.authToken = 'tok';
  lst.init();
});

let clock = 0;
function reset(t) {
  clock += 3600_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() + clock });
  posts = []; logs = []; pcs = []; audios = []; net = () => 202;
  navigator.onLine = true;
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
async function run(t, ms = 0) {
  await flush();
  for (let left = ms; left > 0; left -= 500) { t.mock.timers.tick(Math.min(500, left)); await flush(); }
}
const kinds = () => posts.map((p) => p.kind);
const signal = async (t, msg) => { document.fire('remote:signal', { detail: msg }); await run(t); };

// ── cuesignal ──
for (const [what, failure] of [['a network error', 'offline'], ['429', 429], ['503', 503]]) {
  test(`wire: ${what} is retried while the attempt is alive`, async (t) => {
    reset(t);
    let n = 0;
    net = () => (++n < 3 ? failure : 202);
    const p = sig.sendSignal('dev', 'tab', 's1', 'offer', {});
    await run(t, 4000);
    assert.equal(await p, true);
    assert.equal(posts.length, 3);
  });
}

test('wire: retries stop with the attempt, a refusal and a goodbye are tried once', async (t) => {
  reset(t);
  net = () => 'offline';
  let alive = true;
  const p = sig.sendSignal('dev', 'tab', 's1', 'offer', {}, { alive: () => alive });
  await run(t, 3000);
  alive = false;
  await run(t, 3000);
  assert.equal(await p, false);
  const sent = posts.length;
  assert.ok(sent >= 2 && sent <= 4, `${sent}`);

  posts = [];
  const endless = sig.sendSignal('dev', 'tab', 's1', 'offer', {});
  await run(t, 20000);
  assert.equal(await endless, false, 'and they end by themselves');
  assert.ok(posts.length <= 10, `${posts.length}`);

  for (const [status, kind] of [[400, 'offer'], ['offline', 'bye']]) {
    posts = []; net = () => status;
    const once = sig.sendSignal('dev', 'tab', 's1', kind, {});
    await run(t, 5000);
    assert.equal(await once, false);
    assert.equal(posts.length, 1, `${status} ${kind}`);
  }
});

test('wire: diagnostics stay under half the server cap, and a failure still gets through', async (t) => {
  reset(t);
  for (let i = 0; i < 40; i++) sig.rtcLog('send', 'phase', {});
  for (let i = 0; i < 40; i++) sig.rtcLog('send', 'fail', {});
  await flush();
  assert.ok(logs.length <= 15, `${logs.length}`);
  assert.ok(logs.some((l) => l.ev === 'fail'));
});

// ── the desk's end ──
function sender(t) {
  const seen = { fails: [], phases: [] };
  const peer = snd.openSendPeer({
    stream: { getAudioTracks: () => [{}] }, to: 'phone', name: 'Phone',
    onState: (p) => seen.phases.push(p), onFail: (m, code) => seen.fails.push(code || m),
  });
  const from = (kind, data = {}, over = {}) => signal(t, { kind, data, sid: posts[0].sid, from: 'phone', from_tab: 'ptab', ...over });
  return { peer, from, ...seen };
}
async function liveSender(t) {
  const s = sender(t);
  await run(t);
  await s.from('ringing'); await s.from('accept');
  await s.from('answer', { gen: 1, sdp: sdpText('a') });
  pcs[0].state('connected');
  await run(t);
  return s;
}

test('sender: the answer is tuned, early candidates wait for it, a repeat of it is ignored', async (t) => {
  reset(t);
  const s = sender(t);
  await run(t);
  await s.from('ringing'); await s.from('accept');
  await s.from('ice', { gen: 1, candidate: 'early' });
  assert.deepEqual(pcs[0].candidates, []);
  await s.from('answer', { gen: 1, sdp: sdpText('a') });
  assert.match(pcs[0].remoteDescription.sdp, /stereo=1/);
  assert.match(pcs[0].remoteDescription.sdp, /maxaveragebitrate=256000/);
  assert.deepEqual(pcs[0].candidates, ['early']);
  await s.from('answer', { gen: 1, sdp: sdpText('a') });
  assert.equal(pcs[0].remoteCalls, 1);
  s.peer.close();
  await run(t, 1000);
});

test('sender: another device or another session changes nothing; close closes and says so', async (t) => {
  reset(t);
  const s = await liveSender(t);
  await s.from('bye', {}, { from: 'intruder' });
  await s.from('bye', {}, { sid: 'other' });
  assert.equal(s.peer.phase(), 'live');
  assert.equal(pcs[0].closed, false);
  s.peer.close();
  await run(t, 1000);
  assert.equal(pcs[0].closed, true);
  assert.equal(kinds().at(-1), 'bye');
});

test('sender: a failed POST does not end the automatic reconnect', async (t) => {
  reset(t);
  const s = await liveSender(t);
  let n = 0;
  net = (b) => (b.kind === 'offer' && ++n < 3 ? 'offline' : 202);
  pcs[0].state('failed');
  await run(t, 5000);
  assert.equal(s.peer.phase(), 'reconnecting');
  assert.deepEqual(s.fails, []);
  assert.equal(posts.filter((p) => p.kind === 'offer').length, 1 + 3);
  s.peer.close();
  await run(t, 1000);
});

test('sender: the reconnect waits for the network before it gathers addresses', async (t) => {
  reset(t);
  const s = await liveSender(t);
  navigator.onLine = false;
  pcs[0].state('failed');
  await run(t, 3000);
  assert.equal(pcs.length, 1, 'no connection made while offline');
  navigator.onLine = true;
  window.fire('online');
  await run(t, 500);
  assert.equal(pcs.length, 2);
  assert.equal(posts.filter((p) => p.kind === 'offer').length, 2);
  s.peer.close();
  await run(t, 1000);
});

test('sender: an error from a replaced connection does not end the new one', async (t) => {
  reset(t);
  const s = sender(t);
  await run(t);
  await s.from('ringing'); await s.from('accept');
  let fail;
  pcs[0].gate = new Promise((_, reject) => { fail = reject; });
  await s.from('answer', { gen: 1, sdp: sdpText('a') });
  pcs[0].state('failed');               // → a new offer while the answer is still being applied
  await run(t);
  assert.equal(pcs.length, 2);
  fail(new Error('closed'));
  await run(t);
  assert.equal(s.peer.phase(), 'reconnecting');
  assert.deepEqual(s.fails, []);
  s.peer.close();
  await run(t, 1000);
});

test('sender: signing out sends the goodbye at once, with the token', async (t) => {
  reset(t);
  const s = await liveSender(t);
  posts = [];
  document.fire('remote:stopped');
  assert.deepEqual(posts.map((p) => [p.kind, p.auth]), [['bye', 'Bearer tok']], 'synchronously');
  await run(t, 1000);
  assert.equal(posts.length, 1);
  assert.equal(pcs[0].closed, true);
  assert.equal(s.peer.phase(), 'ended');
});

// ── the listening end ──
const q = (r) => bar.querySelector(`[data-r="${r}"]`);
const from = (t, kind, data = {}, over = {}) => signal(t, { kind, data, sid: 'r1', from: 'desk', from_tab: 'dtab', ...over });
async function listening(t) {
  await from(t, 'invite');
  q('listen').fire('click');
  await run(t);
  await from(t, 'offer', { gen: 1, sdp: sdpText('o') });
}
async function hangUp(t) { document.fire('remote:stopped'); await run(t, 1000); }

test('receiver: answers tuned, keeps early candidates, and closes everything on Stop', async (t) => {
  reset(t);
  await from(t, 'invite');
  assert.equal(pcs.length, 0, 'nothing before the tap');
  q('listen').fire('click');
  await run(t);
  await from(t, 'ice', { gen: 0, candidate: 'stale' });
  await from(t, 'offer', { gen: 1, sdp: sdpText('o') });
  await from(t, 'ice', { gen: 1, candidate: 'c1' });
  assert.deepEqual(pcs[0].candidates, ['c1']);
  assert.match(posts.find((p) => p.kind === 'answer').data.sdp, /stereo=1/);
  q('stop').fire('click');
  await run(t, 1000);
  assert.equal(pcs[0].closed, true);
  assert.equal(audios[0].removed, true);
  assert.equal(bar, null);
});

test('receiver: an element paused from outside shows "Tap to play" and is not resumed by itself', async (t) => {
  reset(t);
  await listening(t);
  pcs[0].ontrack({ receiver: {}, streams: [new MediaStream()], track: {} });
  pcs[0].state('connected');
  await run(t);
  assert.equal(q('tap').hidden, true);
  audios[0].pause();
  await run(t, 2000);
  assert.equal(q('tap').hidden, false);
  assert.equal(audios[0].paused, true);
  q('tap').fire('click');
  await run(t);
  assert.equal(q('tap').hidden, true);
  assert.equal(audios[0].paused, false);
  await hangUp(t);
});

test('receiver: an error from the session before does not end the new one', async (t) => {
  reset(t);
  await from(t, 'invite');
  q('listen').fire('click');
  await run(t);
  let fail;
  const gate = new Promise((_, reject) => { fail = reject; });
  const Real = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class extends Real { constructor() { super(); this.gate = gate; } };
  await from(t, 'offer', { gen: 1, sdp: sdpText('o') });
  globalThis.RTCPeerConnection = Real;
  await from(t, 'invite', {}, { sid: 'r2' });
  fail(new Error('closed'));
  await run(t);
  assert.equal(bar?.dataset.phase, 'ringing');
  await hangUp(t);
});

test('receiver: signing out sends the goodbye at once, with the token', async (t) => {
  reset(t);
  await listening(t);
  posts = [];
  document.fire('remote:stopped');
  assert.deepEqual(posts.map((p) => [p.kind, p.auth]), [['bye', 'Bearer tok']], 'synchronously');
  await run(t, 1000);
  assert.equal(posts.length, 1);
  assert.equal(bar, null);
});
