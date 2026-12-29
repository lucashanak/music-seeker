// The length of a track in a row, and the total above the queue. The real modules under a
// bare fake DOM.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let U, Q, P, store;
before(async () => {
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelector: () => null });
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: el, body: el() };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, innerWidth: 1400, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  U = await import('../../static/js/utils.js');
  Q = await import('../../static/js/queue.js');
  P = await import('../../static/js/deskpool.js');
  ({ store } = await import('../../static/js/store.js'));
});
const T = (min) => ({ name: 'x', artist: 'y', duration_ms: min * 60000 });

test('m:ss, h:mm:ss for a set, nothing when it is not known', () => {
  assert.equal(U.trackLength({ duration_ms: 185400 }), '3:05');
  assert.equal(U.trackLength({ duration_ms: 3725000 }), '1:02:05');
  for (const bad of [undefined, null, 0, NaN, 400, 'x', -5]) assert.equal(U.trackLength({ duration_ms: bad }), '');
  assert.equal(U.trackLength(null), '');
});

test('the queue total: every track counted, the length from the playing one on', () => {
  assert.equal(Q.queueTotal([], 0), '');
  assert.equal(Q.queueTotal([T(4)], 0), '1 track \u00b7 4 min left');
  assert.equal(Q.queueTotal([T(50), T(40), T(44)], 1), '3 tracks \u00b7 1 h 24 min left');
  assert.equal(Q.queueTotal([T(4), T(0.75)], 1), '2 tracks \u00b7 under 1 min left');
  assert.equal(Q.queueTotal([T(5), T(5)], -1), '2 tracks \u00b7 10 min left');
});

test('a few unknown lengths are passed over, more of them hide the total', () => {
  const many = Array.from({ length: 20 }, () => T(3));
  assert.equal(Q.queueTotal([...many, {}, {}], 0), '22 tracks \u00b7 1 h 0 min left');
  assert.equal(Q.queueTotal([...many, {}, {}, {}, {}], 0), '24 tracks');
  assert.equal(Q.queueTotal([T(3), {}], 0), '2 tracks');
});

test('a queue row carries the length before its buttons; the line above follows the drawing', () => {
  store.playerQueue = [T(3), {}, T(4), T(4), T(4), T(4), T(4)]; store.playerIndex = 2; store.remoteTarget = null; store.shuffleEnabled = false;
  const line = { classList: { contains: (c) => c === 'queue-total' }, textContent: '' };
  const list = { previousElementSibling: line, innerHTML: '', querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  try { Q.renderQueueInto(list); } catch { /* the wiring after the markup wants a real DOM */ }
  assert.deepEqual([...list.innerHTML.matchAll(/track-len">([^<]*)</g)].map((m) => m[1]), ['3:00', '', '4:00', '4:00', '4:00', '4:00', '4:00']);
  assert.ok(list.innerHTML.indexOf('track-len') < list.innerHTML.indexOf('qi-remove'));
  assert.equal(line.textContent, '7 tracks \u00b7 20 min left');
  store.playerQueue = []; store.playerIndex = -1;
  Q.renderQueueInto(list);
  assert.equal(line.textContent, '');
});

test('the DJ desk pool hands the length on to the queue', () => {
  const [t] = P.parseLibrary({ fields: ['name', 'artist', 'duration_ms'], rows: [['a', 'b', 200000]] });
  assert.equal(U.trackLength(t), '3:20');
});
