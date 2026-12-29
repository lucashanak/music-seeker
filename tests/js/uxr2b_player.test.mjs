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
