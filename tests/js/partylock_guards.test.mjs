// Party lock: every click that would replace the queue or cut the playing track asks first,
// and a refusal leaves everything as it was. The question itself (partylock.js) and the
// engine are stubs here; the modules that ask are the real ones.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
  const stubs = {
    'partylock.js': "import { store } from './store.js'; const L = globalThis.__lock;" +
      "export const isOn = () => L.on; export function setOn(v) { L.on = v; } export function init() {}" +
      "export const shouldAsk = () => L.on && (!!store.remoteTarget || (!store.deskControlling && store.playerQueue.length > 0 && store.playerIndex >= 0));" +
      "const ask = (kind) => (o = {}) => { L.asked.push({ kind, ...o }); return Promise.resolve().then(async () => { if (L.during) await L.during(); return L.answer; }); };" +
      "export const askReplace = ask('replace'), askSkip = ask('skip'), askClear = ask('clear');",
    'player_active.js': "export const getPlayerModule = async () => globalThis.__engine; export const playerModuleNow = () => globalThis.__engine; export const getPlayerEngine = () => 'classic';",
    'djdesk.js': "export function init() {} export function openDesk() {} export function closeDesk() {} export function isDeskOpen() { return false; }",
  };
  export async function load(url, ctx, next) {
    const m = url.match(/\\/static\\/js\\/([a-z_]+\\.js)$/);
    if (m && stubs[m[1]]) return { format: 'module', shortCircuit: true, source: stubs[m[1]] };
    return next(url, ctx);
  }
`));

const lock = globalThis.__lock = { on: false, answer: false, asked: [], during: null };
const played = [];            // what the engine was told to start
const T = (name) => ({ id: name, name, artist: 'x', type: 'track' });
globalThis.__engine = {
  loadAndPlay() { played.push(store.playerQueue[store.playerIndex]?.name); },
  addToQueue(items, now) { played.push(`${now ? 'now' : 'add'}:${items.map((t) => t.name)}`); },
  playRecTrack(t) { played.push(`rec:${t.name}`); },
  playingRec: () => null, localPosition: () => 0,
};

class El {
  constructor() {
    this.style = { setProperty() {} }; this.dataset = {}; this.l = {}; this.textContent = '';
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  addEventListener(t, f) { (this.l[t] ||= []).push(f); }
  removeEventListener() {} dispatchEvent() {} appendChild(c) { return c; } append() {} prepend() {}
  insertBefore() {} insertAdjacentHTML() {} insertAdjacentElement() {} remove() {} focus() {}
  setAttribute() {} getAttribute() { return null; } removeAttribute() {} toggleAttribute() {}
  querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; } contains() { return false; }
  fire(t, e = {}) {
    return Promise.all((this.l[t] || []).map((f) => f({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {}, ...e })));
  }
}

let store, U, Q, C, R, E, Rec, Lib;
const byId = new Map();
const byAll = new Map();      // selector → elements
const id = (k) => { if (!byId.has(k)) byId.set(k, new El()); return byId.get(k); };

before(async () => {
  globalThis.Node = globalThis.Element = El;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = Object.assign(new El(), {
    getElementById: id, body: new El(), documentElement: new El(), createElement: () => new El(),
    querySelector: (s) => (/^#[\w-]+$/.test(s) ? id(s.slice(1)) : null),
    querySelectorAll: (s) => byAll.get(s) || [],
  });
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.location = { href: 'http://test/', pathname: '/', search: '', hash: '' };
  globalThis.history = { pushState() {}, replaceState() {}, back() {} };
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.includes('/upnext') ? { id: 'U', name: '__upnext_x', tracks: [] }
      : u.includes('/library/radio') ? { id: 'R', name: '__radio_x' }
      : { tracks: (lock.rows || ['n1', 'n2']).map(T) };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => '' };
  };
  process.on('unhandledRejection', () => {});
  ({ store } = await import('../../static/js/store.js'));
  U = await import('../../static/js/upnext.js');
  Q = await import('../../static/js/queue.js');
  C = await import('../../static/js/contextmenu.js');
  R = await import('../../static/js/radio.js');
  E = await import('../../static/js/plenergy.js');
  Rec = await import('../../static/js/recommendations.js');
  Lib = await import('../../static/js/library.js');
  Q.setPlayerRefs({ loadAndPlay: globalThis.__engine.loadAndPlay, hidePlayerBar() { played.push('hidden'); }, saveQueueDebounced() {}, audio: null, getAudio: () => null });
});

const settle = () => new Promise((r) => setTimeout(r, 40));
const MODE = { id: 'P', name: 'My list' };
let queue;
beforeEach(async () => {
  await settle();
  queue = ['a', 'b', 'c'].map(T);
  Object.assign(store, { playerQueue: queue, playerIndex: 1, playlistMode: MODE, radioMode: false, radioSeedTrack: null,
    remoteTarget: null, deskControlling: null, shuffleEnabled: false, castDevice: null });
  Object.assign(lock, { on: true, answer: false, during: null });
  lock.asked.length = played.length = 0;
  Q.resetShuffleOrder();
});

function untouched(what) {
  assert.equal(store.playerQueue, queue, what);
  assert.equal(queue.map((t) => t.name).join(''), 'abc', what);
  assert.equal(store.playerIndex, 1, what);
  assert.equal(store.playlistMode, MODE, what);
  assert.equal(store.radioMode, false, what);
  assert.equal(store.radioSeedTrack, null, what);
  assert.deepEqual(played, [], what);
}

const act = (label, type, item, ctx) => {
  const a = C.buildActionsFor(item, type, ctx).find((x) => x.label === label);
  assert.ok(a, `${type}: ${label}`);
  return a.onClick();
};
const two = () => [T('n1'), T('n2')];
// name → [how it is started, what it is expected to ask]
const replacing = {
  playTracks: [() => U.playTracks(two()), 'replace'],
  playRadio: [() => U.playRadio(two()), 'replace'],
  'energy view': [() => E.playViewThroughUpNext(two()), 'replace'],
  startRadio: [() => R.startRadio(T('s')), 'replace'],
  startTrackRadio: [() => R.startTrackRadio(T('s')), 'replace'],
  'menu: Play a track': [() => act('Play', 'track', T('n')), 'replace'],
  'menu: More like this': [() => act('More like this', 'track', T('n')), 'replace'],
  'menu: Play now on a queue row': [() => act('Play now', 'queue-track', queue[2], { queueIndex: 2 }), 'skip'],
  'menu: Remove the playing row': [() => act('Remove from queue', 'queue-track', queue[1], { queueIndex: 1 }), 'skip'],
  'the playing row\'s ✕': [() => Q.removeRow(1), 'skip'],
  Clear: [() => Q.clearQueueAction(), 'clear'],
};

for (const [name, [run, kind]] of Object.entries(replacing)) {
  test(`${name}: asked once, a refusal changes nothing`, async () => {
    await run(); await settle();
    assert.deepEqual(lock.asked.map((a) => a.kind), [kind]);
    untouched(name);
  });
  test(`${name}: allowed goes on, asked only once`, async () => {
    lock.answer = true;
    await run(); await settle();
    assert.equal(lock.asked.length, 1);
    assert.ok(played.length > 0);
  });
  test(`${name}: with the lock off nothing is asked`, async () => {
    lock.on = false;
    await run(); await settle();
    assert.deepEqual(lock.asked, []);
    assert.ok(played.length > 0);
  });
}

test('a refused call answers false, a started one true', async () => {
  assert.equal(await U.playTracks(two()), false);
  assert.equal(await U.playRadio(two()), false);
  lock.asked.length = 0;
  assert.equal(await U.playTracks(two(), 0, { allowed: true }), true);
  assert.equal(await U.playRadio(two(), { allowed: true }), true);
  assert.deepEqual(lock.asked, []);
});

test('with the lock off the queue changes before playTracks first waits', () => {
  lock.on = false;
  U.playTracks(two(), 1);
  assert.equal(store.playerQueue.length, 2);
  assert.equal(store.playerIndex, 1);
  Q.removeRow(1);
  assert.equal(store.playerQueue.length, 1);
});

test('a row offers its own track, Play all the whole list', async () => {
  await U.playTracks(two(), 1);
  await U.playTracks(two(), 0, { row: true });
  await U.playTracks(two(), 0, { title: 'An album' });
  assert.deepEqual(lock.asked.map((a) => [a.tracks.map((t) => t.name).join(), a.title]),
    [['n2', ''], ['n1', ''], ['n1,n2', 'An album']]);
});

test('removing a row that is not playing, and commands of another device, never ask', async () => {
  await Q.removeRow(2);
  assert.equal(store.playerQueue.length, 2);
  await Q.applyQueueOp({ op: 'jump', index: 0, name: 'a', artist: 'x' });
  await Q.applyQueueOp({ op: 'play_now', items: [T('n')] });
  await Q.applyQueueOp({ op: 'remove', index: 0, name: 'a', artist: 'x' });
  await Q.applyQueueOp({ op: 'clear' });
  assert.deepEqual(lock.asked, []);
  assert.equal(store.playerQueue.length, 0);
});

test('the row asked about is the one played, wherever it is by then', async () => {
  lock.answer = true;
  lock.during = () => { store.playerQueue.splice(0, 1); store.playerIndex = 0; };
  assert.equal(await Q.askRow(2), 1);
  lock.during = () => { store.playerQueue = [T('z')]; };
  assert.equal(await Q.askRow(1), -1);
});

test('a click on a queue row asks; on the playing one it does nothing', async () => {
  const rows = [0, 1, 2].map((i) => { const r = new El(); r.dataset.qi = String(i); return r; });
  const panel = new El();
  panel.querySelectorAll = (s) => (s === '.queue-item' ? rows : []);
  Q.renderQueueInto(panel);
  await rows[1].fire('click');
  assert.deepEqual(lock.asked, []);
  await rows[2].fire('click');
  assert.deepEqual(lock.asked.map((a) => [a.kind, a.title]), [['skip', 'c']]);
  untouched('refused');
  lock.answer = true;
  await rows[2].fire('click');
  assert.equal(store.playerIndex, 2);
  assert.deepEqual(played, ['c']);
});

test('the autoplay pick is never asked about; a click on a recommendation is', async () => {
  assert.equal(await Rec.playNextRec(), true);
  await settle();
  assert.deepEqual(lock.asked, []);
  assert.deepEqual(played, ['rec:n1']);
  played.length = 0;
  await Rec.playRecIndex(1); await settle();
  assert.deepEqual(lock.asked.map((a) => a.title), ['n2']);
  untouched('refused');
  lock.answer = true;
  await Rec.playRecIndex(1); await settle();
  assert.deepEqual(played, ['rec:n2']);
});

test('a recommendation still plays when the list was reloaded under the question', async () => {
  const { reset, state } = Rec._internals;
  const load = async () => { reset(); await Rec.playNextRec(); await settle(); played.length = 0; };
  lock.answer = true;
  for (const left of [['n1', 'n2'], ['other']]) {      // new objects; the pick is gone
    lock.rows = null;
    await load();
    lock.rows = left;
    lock.during = load;
    await Rec.playRecIndex(1); await settle();
    assert.deepEqual(played, ['rec:n2'], left.join());
    assert.equal(state().cache[state().cursor].name, 'n2', left.join());
  }
  lock.rows = null;
});

test('menu: Play, allowed, replaces the queue and leaves the named playlist alone', async () => {
  lock.answer = true;
  await act('Play', 'track', T('n')); await settle();
  assert.deepEqual(store.playerQueue.map((t) => t.name), ['n']);
  assert.equal(store.playlistMode?.name, 'Up Next');
  assert.deepEqual(played, ['n'], 'no append into the playing playlist');
});

test('Library: Play All and Shuffle ask before the playlist becomes the context', async () => {
  try { Lib.init(); } catch (e) { assert.fail(`library init: ${e.stack}`); }
  byAll.set('#libraryTracks .card', two().map((t) => { const c = new El(); c.dataset.item = JSON.stringify(t); return c; }));
  for (const b of ['playLibPlaylist', 'shuffleLibPlaylist']) {
    lock.asked.length = 0;
    await id(b).fire('click'); await settle();
    assert.equal(lock.asked.length, 1, b);
    untouched(b);
  }
  lock.answer = true;
  await id('playLibPlaylist').fire('click'); await settle();
  assert.equal(store.playerQueue.length, 2);
  assert.deepEqual(played, ['n1']);
});

// ── Controlling another device: the same clicks, about the target's queue ──
const ops = [];
function control(cur = 1) {
  store.remoteTarget = 'tv';
  store.remoteDevices = { tv: { name: 'TV', index: cur, queue_len: 3, track: T('abc'[cur]) } };
  store.remoteQueue = { queue: ['a', 'b', 'c'].map(T), current_index: cur, shuffle_order: null, playlist_mode: null };
  ops.length = 0;
  document.dispatchEvent = (e) => { if (e.detail?.value?.op) ops.push([e.detail.value.op, e.detail.value.index]); };
}
const row = (label, i, name) => act(label, 'queue-track', T(name), { queueIndex: i, remote: true });
const remoteRows = {
  'row click': [() => Q.remoteJump(2), ['jump', 2]],
  'the playing row\'s ✕': [() => Q.remoteRemove(1), ['remove', 1]],
  'menu: Play now': [() => row('Play now', 2, 'c'), ['jump', 2]],
  'menu: Remove the playing row': [() => row('Remove from queue', 1, 'b'), ['remove', 1]],
};
for (const [name, [run, op]] of Object.entries(remoteRows)) {
  test(`controller, ${name}: asked once; refused sends nothing, allowed sends it, off asks nothing`, async () => {
    for (const [on, answer, asked] of [[true, false, 1], [true, true, 1], [false, false, 0]]) {
      control();
      Object.assign(lock, { on, answer }); lock.asked.length = 0;
      await run(); await settle();
      assert.equal(lock.asked.length, asked);
      assert.deepEqual(ops, on && !answer ? [] : [op]);
    }
  });
}

test('controller: removing another row and moving one never ask', async () => {
  control();
  await Q.remoteRemove(2);
  await Q.remoteMoveNext(0);
  assert.deepEqual(lock.asked, []);
  assert.deepEqual(ops.map((o) => o[0]), ['remove', 'move_next']);
});

test('controller: the row is found again after the answer', async () => {
  lock.answer = true;
  control();
  lock.during = () => { store.remoteQueue = { ...store.remoteQueue, queue: ['b', 'c'].map(T) }; store.remoteDevices.tv.index = 0; };
  await Q.remoteJump(2);
  assert.deepEqual(ops, [['jump', 1]]);
  control();
  lock.during = () => { Object.assign(store.remoteDevices.tv, { index: 2, track: T('c') }); };   // it plays by now
  await Q.remoteJump(2);
  assert.deepEqual(ops, []);
  control();
  lock.during = () => { store.remoteQueue = { ...store.remoteQueue, queue: [T('z')] }; };
  await Q.remoteJump(2);
  assert.deepEqual(ops, []);
});

test('controller: a list, a radio, a menu Play and a recommendation ask once, before anything changes', async () => {
  for (const run of [() => U.playTracks(two()), () => U.playRadio(two()), () => R.startRadio(T('s')),
    () => act('Play', 'track', T('n')), () => E.playViewThroughUpNext(two())]) {
    control(); lock.asked.length = 0;
    await run(); await settle();
    assert.equal(lock.asked.length, 1);
    untouched('refused');
  }
  lock.answer = true; control(); lock.asked.length = 0;
  await act('Play', 'track', T('n')); await settle();
  assert.equal(lock.asked.length, 1);
  assert.deepEqual(played, ['n'], 'sent as the new queue');
  assert.equal(store.playlistMode, null, 'this device\'s Up Next stays out of it');
});

test('controller: Clear keeps its one question', async () => {
  control();
  const create = document.createElement;
  document.createElement = () => Object.assign(new El(), { querySelector: () => new El() });
  const p = Q.clearQueueAction(); await settle();
  document.createElement = create;
  assert.deepEqual(lock.asked, []);
  assert.equal(store.dialogStack.length, 1);
  store.dialogStack.at(-1).cancel(true);
  assert.equal(await p, false);
  assert.deepEqual(ops, []);
});
