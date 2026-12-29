// Rows put into the queue from the full player's side panel: "Next" and a drop at a place.
// The real queue.js under a bare fake DOM.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let Q, store;
const calls = [];          // [url, body] of every write

before(async () => {
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, appendChild() {}, insertBefore() {}, querySelector: () => null });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {}, createElement: el, body: el() };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.history = { pushState() {}, back() {} };
  globalThis.fetch = async (url, o = {}) => {
    if (o.method && o.method !== 'GET') calls.push([String(url), o.body ? JSON.parse(o.body) : null]);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };
  process.on('unhandledRejection', () => {});   // renderQueue() lazy-imports recommendations.js
  Q = await import('../../static/js/queue.js');
  ({ store } = await import('../../static/js/store.js'));
  Q.setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
});

const T = (name) => ({ id: name, name, artist: 'x' });
const names = () => store.playerQueue.map((t) => t.name).join('');
const drawn = () => Q.playOrder().map((i) => store.playerQueue[i].name).join('');
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  store.playerQueue = ['a', 'b', 'c', 'd', 'e'].map(T);
  store.playerIndex = 1;
  store.shuffleEnabled = false;
  store.playlistMode = null;
  store.remoteTarget = null;
  Q.resetShuffleOrder();
  calls.length = 0;
});

test('a drop lands at the place asked for, in the same queue array', () => {
  const q = store.playerQueue;
  assert.equal(Q.insertAt([T('N')], 3), 3);
  assert.equal(names(), 'abcNde');
  assert.equal(store.playerQueue, q);
  assert.equal(store.playerIndex, 1);
  Q.insertAt([T('Z')], 99);
  assert.equal(names(), 'abcNdeZ');
});

test('nothing is dropped above the playing row', () => {
  assert.equal(Q.insertAt([T('N')], 0), 2);
  assert.equal(names(), 'abNcde');
  assert.equal(store.playerIndex, 1);
});

test('under shuffle the place is one in the drawn order, and no other row moves', () => {
  store.shuffleEnabled = true;
  Q.restoreShuffleOrder({ played: [4], tail: [3, 0, 2] });
  assert.equal(drawn(), 'ebdac');
  Q.insertAt([T('N')], 3);
  assert.equal(drawn(), 'ebdNac');
  assert.equal(names(), 'abcdeN');
  Q.insertAt([T('M')], 0);           // above the playing one: right after it
  assert.equal(drawn(), 'ebMdNac');
  Q.insertAt([T('Z')], 99);
  assert.equal(drawn(), 'ebMdNacZ');
});

test('Next in a named playlist, then its ✕: the playlist is not touched', async () => {
  store.playlistMode = { id: 'P', name: 'My list' };
  Q.playNextItems([T('c')]);         // the playlist has a "c" of its own
  assert.equal(names(), 'abccde');
  Q.removeQueueIndex(2, { mirror: true });
  await settle();
  assert.equal(names(), 'abcde');
  assert.deepEqual(calls, []);
});

test('a playlist row below an inserted one is removed by its place in the playlist', async () => {
  store.playlistMode = { id: 'P', name: 'My list' };
  Q.playNextItems([T('N')]);
  Q.insertAt([T('M')], 4);
  assert.equal(names(), 'abNcMde');
  Q.removeQueueIndex(5, { mirror: true });   // "d", the fourth row of the playlist
  await settle();
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/playlist\/P\/remove-by-name$/);
  assert.deepEqual([calls[0][1].name, calls[0][1].index], ['d', 3]);
});

test('Up Next mirrors the queue whole, so its rows carry no mark and the order is sent', async () => {
  store.playlistMode = { id: 'U', name: 'Up Next' };
  Q.playNextItems([T('N')]);
  await settle();
  calls.length = 0;
  Q.insertAt([T('M')], 4);
  assert.ok(store.playerQueue.every((t) => !t.desk));
  await settle();
  const last = calls.at(-1);
  assert.match(last[0], /\/playlist\/U\//);
  assert.equal(last[1].tracks.map((t) => t.name).join(''), 'abNcMde');
});

test('another device\'s queue is never edited here', () => {
  store.remoteTarget = 'other';
  assert.equal(Q.insertAt([T('N')], 3), -1);
  assert.equal(names(), 'abcde');
});

test('a collection added while a named playlist plays stays out of that playlist', async () => {
  store.playlistMode = { id: 'P', name: 'My list' };
  assert.equal(Q.addOutsidePlaylist([T('a'), T('b')]), true);
  await settle();
  assert.equal(names(), 'abcdeab');
  assert.deepEqual(calls, []);
  Q.removeQueueIndex(5, { mirror: true });       // its own "a" stays in the playlist
  await settle();
  assert.deepEqual(calls, []);
  for (const mode of [null, { id: 'U', name: 'Up Next' }]) {
    store.playlistMode = mode;
    assert.equal(Q.addOutsidePlaylist([T('z')]), false, 'nothing to protect: the engine adds it');
  }
  assert.equal(names(), 'abcdeb');
});

test('Next marks the row in the queue, not the caller\'s own object', () => {
  store.playlistMode = { id: 'P', name: 'My list' };
  const rec = T('R');                            // a Recommended row, still shown there
  Q.playNextItems([rec]);
  assert.equal(names(), 'abRcde');
  assert.equal(store.playerQueue[2].desk, true);
  assert.equal('desk' in rec, false);
  store.shuffleEnabled = true;
  Q.playNextItems([rec]);
  assert.equal(Q.playOrder()[Q.playOrder().indexOf(1) + 1], 2, 'and it plays next under shuffle too');
});
