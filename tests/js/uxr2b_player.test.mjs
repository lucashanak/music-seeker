// UX review 2026-12-29, wave 2B / player. The real queue.js under a bare fake DOM.
//   PLAYER-1  the queue's ✕ takes a row out of the queue only; the worded "Remove from
//             playlist" goes by (index, song id) with Undo; a failed mirror is said.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let Q, store;
const calls = [];          // [method, url, body]
let server = [];           // song ids of playlist P on the fake server
let failWrites = false;
const made = [];           // every element the code created (toasts, their buttons)
const undoButton = () => made.filter((e) => e.textContent === 'Undo').at(-1);

before(async () => {
  const el = () => { const e = { style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener(t, f) { e['on_' + t] = f; }, appendChild() {}, insertBefore() {}, querySelector: () => null, setAttribute() {} }; made.push(e); return e; };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {}, createElement: el, body: el() };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.history = { pushState() {}, back() {} };
  const reply = (status, obj) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => obj, text: async () => JSON.stringify(obj) });
  globalThis.fetch = async (url, o = {}) => {
    url = String(url);
    const body = o.body ? JSON.parse(o.body) : null;
    const method = o.method || 'GET';
    calls.push([method, url, body]);
    if (failWrites && method !== 'GET') return reply(500, { detail: 'boom' });
    if (url.endsWith('/api/library/playlist-remove')) {
      if (server[body.index] !== body.song_id) return reply(409, { detail: 'changed' });
      server.splice(body.index, 1);
      return reply(200, { ok: true });
    }
    if (/\/playlist\/P\/tracks$/.test(url)) { server.push(...body.song_ids); return reply(200, { added: 1 }); }
    if (/\/playlist\/P\/reorder$/.test(url)) { server = body.song_ids.slice(); return reply(200, { status: 'ok' }); }
    if (/\/playlist\/P$/.test(url)) return reply(200, { tracks: server.map((id) => ({ id })) });
    return reply(200, {});
  };
  process.on('unhandledRejection', () => {});
  Q = await import('../../static/js/queue.js');
  ({ store } = await import('../../static/js/store.js'));
  Q.setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
});

const T = (id) => ({ id, name: id.toUpperCase(), artist: 'x' });
const names = () => store.playerQueue.map((t) => t.id).join('');
const settle = () => new Promise((r) => setTimeout(r, 30));
const writes = () => calls.filter((c) => c[0] !== 'GET');

beforeEach(() => {
  server = ['a', 'b', 'c', 'd', 'e'];
  store.playerQueue = server.map(T);
  store.playerIndex = 0;
  store.shuffleEnabled = false;
  store.playlistMode = { id: 'P', name: 'Mine' };
  store.remoteTarget = null;
  Q.resetShuffleOrder();
  calls.length = 0;
  failWrites = false;
  made.length = 0;
});

test('PLAYER-1: the ✕ (mirror "temp") leaves a saved playlist alone', async () => {
  assert.equal(Q.removeQueueIndex(2, { mirror: 'temp' }), true);
  await settle();
  assert.equal(names(), 'abde');
  assert.deepEqual(writes(), []);
  assert.deepEqual(server, ['a', 'b', 'c', 'd', 'e']);
});

test('PLAYER-1: in Up Next the ✕ still keeps the queue\'s own copy in step', async () => {
  store.playlistMode = { id: 'U', name: 'Up Next' };
  Q.removeQueueIndex(2, { mirror: 'temp' });
  await settle();
  const w = writes();
  assert.equal(w.length, 1);
  assert.match(w[0][1], /\/playlist\/U\/remove-by-name$/);
  assert.equal(w[0][2].index, 2);
});

test('PLAYER-1: "Remove from playlist" removes by (index, song id) from both, Undo puts both back', async () => {
  await Q.removeRowFromPlaylist(3);                       // "d"
  await settle();
  assert.deepEqual(server, ['a', 'b', 'c', 'e']);
  assert.equal(names(), 'abce');
  assert.ok(!calls.some((c) => c[1].includes('remove-by-name')), 'never by name');
  undoButton().on_click();
  await settle();
  assert.deepEqual(server, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(names(), 'abcde');
});

test('PLAYER-1: after a queue-only ✕ the playlist row is still found by its song id', async () => {
  Q.removeQueueIndex(1, { mirror: 'temp' });              // "b" out of the queue only
  assert.equal(names(), 'acde');
  await Q.removeRowFromPlaylist(2);                       // "d": queue row 2, playlist row 3
  await settle();
  assert.deepEqual(server, ['a', 'b', 'c', 'e'], 'the right row went, not "c"');
  assert.equal(names(), 'ace');
});

test('PLAYER-1: Undo after another queue was started restores the saved playlist only', async () => {
  await Q.removeRowFromPlaylist(3);
  await settle();
  store.playerQueue = ['v', 'w', 'x'].map(T);
  store.playlistMode = { id: 'Q', name: 'Other' };
  undoButton().on_click();
  await settle();
  assert.deepEqual(server, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(names(), 'vwx');
});

for (const [what, id, steps] of [['upcoming', 'c', 0], ['upcoming, a song later', 'c', 1], ['already played', 'a', 0]]) {
  test(`PLAYER-1: under shuffle Undo gives an ${what} row its old place in the order`, async () => {
    store.shuffleEnabled = true;
    store.playerIndex = 1;
    Q.restoreShuffleOrder({ played: [0], tail: [4, 2, 3] });
    const order = () => Q.playOrder().map((i) => store.playerQueue[i].id).join('');
    assert.equal(order(), 'abecd');
    await Q.removeRowFromPlaylist(store.playerQueue.findIndex((t) => t.id === id));
    await settle();
    order();                                              // the queue is drawn and saved without it
    for (let i = 0; i < steps; i++) store.playerIndex = Q.shuffleNext();
    undoButton().on_click();
    await settle();
    assert.equal(names(), 'abcde');
    assert.equal(order(), 'abecd');
    assert.equal(Q.serializeShuffleOrder().played.includes(0), true, 'a played song is not dealt again');
  });
}

test('PLAYER-1: the playing row stays in the queue, marked as not a playlist row', async () => {
  store.playerIndex = 2;
  await Q.removeRowFromPlaylist(2);
  await settle();
  assert.deepEqual(server, ['a', 'b', 'd', 'e']);
  assert.equal(names(), 'abcde');
  assert.equal(store.playerQueue[2].desk, true);
});

test('PLAYER-1: a mirror that fails is said, not swallowed', async () => {
  store.playlistMode = { id: 'U', name: 'Up Next' };
  failWrites = true;
  Q.removeQueueIndex(1, { mirror: 'temp' });
  await settle();
  const said = made.some((e) => /Not removed from Up Next/.test(String(e.textContent || '')));
  assert.ok(said, 'an error toast names the playlist');
});

test('PLAYER-1: a track added to the playing playlist still joins a queue with a row taken out', async () => {
  Q.removeQueueIndex(1, { mirror: 'temp' });              // "b" out of the queue only
  Q.removeQueueIndex(3, { mirror: 'temp' });              // "e", the last one
  const place = await Q.snapshotPlayingPlaylist('P');
  assert.equal(typeof place, 'function');
  assert.equal(place(T('f')), true);
  assert.equal(names(), 'acdf');
  store.playerQueue.splice(1, 1);                         // drifted for another reason
  assert.equal(await Q.snapshotPlayingPlaylist('P'), null);
});

test('PLAYER-7: one rule says whose a touch on the art is', async () => {
  const { swipeAxis } = await import('../../static/js/fullplayer.js');
  assert.equal(swipeAxis(3, 6), null, 'undecided under 10 px');
  assert.equal(swipeAxis(2, 30), 'v');
  assert.equal(swipeAxis(-30, 12), 'h');
  assert.equal(swipeAxis(20, 25), 'v', 'a diagonal belongs to exactly one handler');
});

test('PLAYER-18: a restored track shows its length and where Play will take it up', async () => {
  const { paintStart } = await import('../../static/js/seekkeys.js');
  const els = {};
  const was = document.getElementById;
  document.getElementById = (id) => (els[id] ||= { style: { setProperty() {} }, textContent: '' });
  try {
    paintStart(65, 260, (s) => `t${s}`);
    assert.equal(els.playerTimeTotal.textContent, 't260');
    assert.equal(els.fpTimeTotal.textContent, 't260');
    assert.equal(els.playerTimeCurrent.textContent, 't65');
    assert.equal(els.playerProgressFill.style.width, '25%');
    for (const k in els) delete els[k];
    paintStart(65, 0, String);
    assert.deepEqual(els, {}, 'no length known: nothing is claimed');
  } finally { document.getElementById = was; }
});

test('PLAYER-14: "Save as copy…" only while the queue is the playlist, row for row', async () => {
  const btn = { style: {}, addEventListener() {} };
  const was = document.querySelector;
  document.querySelector = (s) => (s === '#fpSaveQueue' ? btn : null);
  store.fullPlayerOpen = true;
  try {
    Q.updateSaveButton();
    await settle();
    assert.equal(btn.textContent, 'Save as copy…');
    const reads = calls.length;
    Q.updateSaveButton();
    assert.equal(calls.length, reads, 'the playlist is read once');
    store.playerQueue.pop();
    Q.updateSaveButton();
    assert.equal(btn.textContent, 'Save as playlist', 'drifted');
    store.playlistMode = { id: 'U', name: 'Up Next' };
    Q.updateSaveButton();
    assert.equal(btn.textContent, 'Save as playlist');
  } finally { document.querySelector = was; store.fullPlayerOpen = false; }
});
