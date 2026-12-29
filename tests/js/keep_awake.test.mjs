// "Keep screen on" (static/js/keepawake.js). Run by file path:
//   node --test tests/js/keep_awake.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ls = new Map();
const bus = new EventTarget();
const doc = new EventTarget();
doc.visibilityState = 'visible';
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
};
globalThis.document = doc;
globalThis.window = globalThis;
globalThis.addEventListener = bus.addEventListener.bind(bus);
globalThis.dispatchEvent = bus.dispatchEvent.bind(bus);
console.warn = () => {};
const { store } = await import('../../static/js/store.js');

let changes = 0;
bus.addEventListener('keepawakechange', () => { changes++; });
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const show = (v) => { doc.visibilityState = v; doc.dispatchEvent(new Event('visibilitychange')); };

/** A wakeLock like the browser's: a hidden page loses it, a sentinel fires 'release'. */
function fakeWakeLock() {
  const w = { calls: [], live: null, refuse: false };
  w.request = async (type) => {
    w.calls.push(type);
    if (w.refuse) throw new Error('NotAllowedError');
    const s = new EventTarget();
    s.release = async () => { if (w.live === s) { w.live = null; s.dispatchEvent(new Event('release')); } };
    w.live = s;
    return s;
  };
  return w;
}

/** An app whose set_keep_awake exists (or not). */
function fakeTauri({ old = false, refuseOn = false } = {}) {
  const calls = [];
  return { calls, core: { invoke: async (cmd, args) => {
    calls.push([cmd, args.on]);
    if (old) throw new Error('Command set_keep_awake not found');
    if (refuseOn && args.on) throw new Error('Nothing here can keep the display on');
  } } };
}

let n = 0;
async function load(t, { wakeLock, tauri, bridge, ua = 'Test', saved, open = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: ua, wakeLock } });
  globalThis.__TAURI__ = tauri;
  globalThis.AndroidBridge = bridge;
  ls.clear();
  if (saved) ls.set('ms_keep_awake', saved);
  doc.visibilityState = 'visible';
  store.fullPlayerOpen = open;
  changes = 0;
  const m = await import(`../../static/js/keepawake.js?${++n}`);
  await settle();
  t.after(async () => { store.fullPlayerOpen = false; m.update(false); await settle(); });
  // Time passes second by second, promises get their turn in between.
  return { ...m, pass: async (ms) => { for (let x = 0; x < ms; x += 500) { t.mock.timers.tick(500); await settle(); } } };
}

test('off by default, the choice is saved, and nothing is held before it is on', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w });
  assert.equal(k.supported(), true);
  assert.equal(k.isOn(), false);
  k.update(true); await settle();
  assert.deepEqual(w.calls, []);
  k.setOn(true); await settle();
  assert.ok(w.live);
  assert.equal(ls.get('ms_keep_awake'), '1');
  k.setOn(false); await settle();
  assert.equal(w.live, null, 'switching off lets go at once');
  assert.equal(ls.get('ms_keep_awake'), '0');
});

test('the saved choice holds, and repeated updates ask only once', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, saved: '1' });
  assert.equal(k.isOn(), true);
  for (let i = 0; i < 5; i++) { k.update(true); await settle(); }
  assert.deepEqual(w.calls, ['screen']);
});

test('a track change does not let go; a real stop does after about 10 s, without another update', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, saved: '1' });
  k.update(true); await settle();
  k.update(false); await k.pass(4000);
  assert.ok(w.live);
  k.update(true); await k.pass(30_000);
  assert.equal(w.calls.length, 1, 'the same lock all along');
  k.update(false); await k.pass(9000);
  assert.ok(w.live);
  await k.pass(2000);
  assert.equal(w.live, null);
});

test('closing the player lets go at once, also when nobody calls update again', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, saved: '1' });
  k.update(true); await settle();
  store.fullPlayerOpen = false;
  k.update(false); await settle();
  assert.equal(w.live, null);

  store.fullPlayerOpen = true;
  k.update(true); await settle();
  assert.ok(w.live);
  store.fullPlayerOpen = false;
  await k.pass(1500);
  assert.equal(w.live, null);
});

test('a hidden page lets go, a visible one takes it again', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, saved: '1' });
  k.update(true); await settle();
  show('hidden'); await settle();
  assert.equal(w.live, null);
  k.update(true); await settle();
  assert.equal(w.calls.length, 1, 'never asked while hidden');
  show('visible'); await settle();
  assert.ok(w.live);
});

test('a lock the browser took back is taken again; a refusal is not repeated every second', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, saved: '1' });
  k.update(true); await settle();
  await w.live.release(); await settle();
  await k.pass(2500);
  assert.ok(w.live);
  assert.equal(w.calls.length, 2);

  w.refuse = true;
  await w.live.release(); await k.pass(20_000);
  assert.equal(w.calls.length, 3, 'one try, then a pause');
  w.refuse = false;
  await k.pass(20_000);
  assert.ok(w.live);
});

test('a player closed while the browser is still answering does not leave the lock behind', async (t) => {
  const w = fakeWakeLock();
  const plain = w.request;
  let answer;
  let asked = 0;
  w.request = async (type) => { asked++; await new Promise((r) => { answer = r; }); return plain(type); };
  const k = await load(t, { wakeLock: w, saved: '1' });
  k.update(true); await settle();
  k.update(true); await settle();     // the next tick, still no answer
  store.fullPlayerOpen = false;
  k.update(false); await settle();
  answer(); await settle();
  assert.equal(asked, 1, 'one request at a time');
  assert.equal(w.live, null);
});

test('desktop app: unsupported until the probe answers, then the command is used, not wakeLock', async (t) => {
  const w = fakeWakeLock();
  const tauri = fakeTauri();
  let atEvent = null;
  const invoke = tauri.core.invoke;
  let answer;
  tauri.core.invoke = async (c, a) => { if (!answer) await new Promise((r) => { answer = r; }); return invoke(c, a); };
  const k = await load(t, { wakeLock: w, tauri, saved: '1' });
  assert.equal(k.supported(), false);
  bus.addEventListener('keepawakechange', () => { atEvent = k.supported(); }, { once: true });
  k.update(true);
  answer(); await settle();
  assert.equal(atEvent, true);
  assert.deepEqual(tauri.calls, [['set_keep_awake', false], ['set_keep_awake', true]]);
  k.setOn(false); await settle();
  assert.deepEqual(tauri.calls.at(-1), ['set_keep_awake', false]);
  assert.deepEqual(w.calls, []);
});

test('an older desktop app is "not supported": no throw, no wakeLock instead', async (t) => {
  const w = fakeWakeLock();
  const tauri = fakeTauri({ old: true });
  const k = await load(t, { wakeLock: w, tauri, saved: '1' });
  k.update(true); await k.pass(5000);
  assert.equal(k.supported(), false);
  assert.equal(tauri.calls.length, 1, 'only the probe');
  assert.deepEqual(w.calls, []);
});

test('a desktop that cannot do it withdraws the support', async (t) => {
  const tauri = fakeTauri({ refuseOn: true });
  const k = await load(t, { tauri, saved: '1' });
  assert.equal(k.supported(), true);
  k.update(true); await settle();
  assert.equal(k.supported(), false);
  assert.equal(changes, 2, 'one event for yes, one for no');
});

test('Android: the bridge arrives late, gets "off" first, then follows the player', async (t) => {
  const calls = [];
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, tauri: fakeTauri({ old: true }), ua: 'Android 15', saved: '1' });
  assert.equal(k.supported(), false);
  await k.pass(1000);
  globalThis.AndroidBridge = { onKeepAwake: (on) => calls.push(on) };
  await k.pass(1000);
  assert.equal(k.supported(), true);
  assert.equal(changes, 1);
  assert.deepEqual(calls, [false]);
  k.update(true); await settle();
  k.update(true); await settle();
  assert.deepEqual(calls, [false, true]);
  show('hidden'); await settle();
  assert.deepEqual(calls, [false, true, false]);
  assert.deepEqual(w.calls, []);
});

test('an Android app without the method is "not supported" and nothing else is tried', async (t) => {
  const w = fakeWakeLock();
  const k = await load(t, { wakeLock: w, bridge: { onPlay() {} }, saved: '1' });
  k.update(true); await k.pass(3000);
  assert.equal(k.supported(), false);
  assert.deepEqual(w.calls, []);
});
