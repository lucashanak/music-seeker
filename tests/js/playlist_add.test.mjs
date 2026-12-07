// A track added to the playlist the queue is playing shows up in that playlist at
// once: as its last row, above the "Autoplay" divider — where Navidrome put it.
//
// Reported 2026-12-07: "Alone, Pt. II" was an autoplay pick in MyZouk's queue; it
// was added to MyZouk (the server downloaded it and appended it as track 176) and
// the queue kept it under the divider, as if it were not in the playlist at all.

import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let Q, store;
let server = [];          // what GET /api/library/playlist/P answers
let fetches = 0;

before(async () => {
  const el = () => ({
    style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild() {}, insertBefore() {}, querySelector: () => null,
  });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, dispatchEvent() {}, createElement: el, body: el(),
  };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, innerWidth: 400, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  globalThis.history = { pushState() {}, back() {} };
  globalThis.fetch = async (url) => {
    fetches++;
    assert.match(String(url), /\/api\/library\/playlist\/P$/);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id: 'P', tracks: server.map(t => ({ ...t })) }) };
  };
  process.on('unhandledRejection', () => {});   // renderQueue() lazy-imports recommendations.js

  Q = await import('../../static/js/queue.js');
  ({ store } = await import('../../static/js/store.js'));
  Q.setPlayerRefs({ loadAndPlay() {}, hidePlayerBar() {}, saveQueueDebounced() {}, audio: null, getAudio: () => null });
});

// Five playlist rows (Navidrome ids) and three autoplay picks (provider ids).
const P = () => Array.from({ length: 5 }, (_, i) => ({ id: `n${i}`, name: `p${i}`, artist: 'x' }));
const A = () => Array.from({ length: 3 }, (_, i) => ({ id: `sp${i}`, name: `a${i}`, artist: 'y' }));
const names = () => store.playerQueue.map(t => t.name);

let pl, ap;
beforeEach(() => {
  Q.resetShuffleOrder();
  store.shuffleEnabled = false;
  store.remoteTarget = null;
  store.playlistMode = { id: 'P', name: 'MyZouk' };
  pl = P(); ap = A();
  store.playerQueue = pl.slice();
  store.playerIndex = 0;
  Q.setAutoplayStartIndex(-1);
  Q.appendAutoplayRows(ap);                 // draws the "Autoplay" divider at a0
  server = P();
  fetches = 0;
});

test('the autoplay track that is playing joins the playlist without disturbing playback', async () => {
  store.playerIndex = 6;                    // a1 is playing, a0 was heard before it
  const playing = store.playerQueue[6];

  const place = await Q.snapshotPlayingPlaylist('P');
  assert.equal(typeof place, 'function');
  place(playing);

  assert.deepEqual(names(), ['p0', 'p1', 'p2', 'p3', 'p4', 'a1', 'a0', 'a1', 'a2']);
  assert.equal(Q.autoplayStart(), 6, 'the divider now sits under the new playlist row');
  assert.equal(store.playerQueue[store.playerIndex], playing, 'the same row is still the playing one');
  assert.equal(store.playerQueue[store.playerIndex + 1].name, 'a2', 'and the same track plays next — a0 does not come back');
});

test('an autoplay track still to come moves up while the playlist is playing', async () => {
  store.playerIndex = 2;
  const pick = store.playerQueue[6];        // a1

  (await Q.snapshotPlayingPlaylist('P'))(pick);

  assert.deepEqual(names(), ['p0', 'p1', 'p2', 'p3', 'p4', 'a1', 'a0', 'a2']);
  assert.equal(store.playerQueue[5], pick, 'moved, not copied — it plays once');
  assert.equal(Q.autoplayStart(), 6);
  assert.equal(store.playerIndex, 2);
});

test('the first autoplay row can move up too — the divider goes to the next one', async () => {
  store.playerIndex = 2;
  (await Q.snapshotPlayingPlaylist('P'))(store.playerQueue[5]);   // a0

  assert.deepEqual(names(), ['p0', 'p1', 'p2', 'p3', 'p4', 'a0', 'a1', 'a2']);
  assert.equal(Q.autoplayStart(), 6, 'a1 is now the first autoplay row');
});

test('the last autoplay row moving up leaves no divider behind', async () => {
  store.playerQueue = pl.slice();
  Q.setAutoplayStartIndex(-1);
  Q.appendAutoplayRows([ap[0]]);
  store.playerIndex = 1;
  (await Q.snapshotPlayingPlaylist('P'))(store.playerQueue[5]);
  assert.equal(Q.autoplayStart(), -1);
  assert.equal(store.playerQueue.length, 6);
});

test('a track from outside the queue is the playlist\'s new last track', async () => {
  store.playerIndex = 2;
  const rec = { id: 'dz9', name: 'r9', artist: 'z' };
  (await Q.snapshotPlayingPlaylist('P'))(rec);
  assert.deepEqual(names(), ['p0', 'p1', 'p2', 'p3', 'p4', 'r9', 'a0', 'a1', 'a2']);
  assert.equal(store.playerIndex, 2);
});

test('a queue that only CLAIMS to be the playlist is left alone', async () => {
  // playlistMode survives Liked Songs, a card's play, Shuffle All…
  server = [{ id: 'n0', name: 'p0', artist: 'x' }, { id: 'n7', name: 'other', artist: 'x' }];
  const before = names();
  assert.equal(await Q.snapshotPlayingPlaylist('P'), null);
  assert.deepEqual(names(), before);
});

test('another playlist, or remote control, never touches this queue', async () => {
  assert.equal(await Q.snapshotPlayingPlaylist('OTHER'), null);
  store.remoteTarget = 'phone';
  assert.equal(await Q.snapshotPlayingPlaylist('P'), null);
  assert.equal(fetches, 0, 'not even a request');
});

test('a second add still lands while the first is downloading, and after it arrived', async () => {
  store.playerIndex = 2;
  (await Q.snapshotPlayingPlaylist('P'))(store.playerQueue[6]);   // a1, server still downloading it
  // The server does not list a1 yet — the row placed here is on its way in.
  const second = await Q.snapshotPlayingPlaylist('P');
  assert.equal(typeof second, 'function', 'a pending row does not untie the queue');
  second(store.playerQueue[7]);                                   // a2 (a0 is at 6)
  assert.deepEqual(names(), ['p0', 'p1', 'p2', 'p3', 'p4', 'a1', 'a2', 'a0']);

  // Downloaded: Navidrome lists a1 under ITS id, not the provider's.
  server = [...P(), { id: 'n9', name: 'a1', artist: 'y' }];
  assert.equal(typeof await Q.snapshotPlayingPlaylist('P'), 'function');
});

test('under shuffle the playlist copy of the playing track does not come round again', async () => {
  store.shuffleEnabled = true;
  store.playerIndex = 6;                    // a1 playing
  Q.playOrder();                            // deal the running order
  (await Q.snapshotPlayingPlaylist('P'))(store.playerQueue[6]);
  const copyAt = 5;
  assert.equal(store.playerQueue[copyAt].name, 'a1');
  const order = Q.serializeShuffleOrder();
  assert.ok(!order.tail.includes(copyAt), 'the copy is not in what is still to play');
});

test('the queue was replaced while the add was on its way: nothing is placed', async () => {
  store.playerIndex = 2;
  const place = await Q.snapshotPlayingPlaylist('P');
  store.playerQueue = P();
  assert.equal(place({ name: 'late', artist: 'q' }), false);
  assert.equal(store.playerQueue.length, 5);
});

test('a playlist that grew elsewhere (another device) is not this queue any more', async () => {
  server = [...P(), { id: 'n8', name: 'from-the-phone', artist: 'x' }];
  assert.equal(await Q.snapshotPlayingPlaylist('P'), null);
});
