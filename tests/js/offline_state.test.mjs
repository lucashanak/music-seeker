// What plays next when only a part of the queue is reachable (static/js/offlinestate.js).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../../static/js/offlinestate.js';

const q = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: n, artist: 'X' }));
const net = (on) => Object.defineProperty(globalThis, 'navigator', { value: { onLine: on }, configurable: true });
beforeEach(() => { net(true); S.setLocal(false); S.setOnline(true); S.setStored([]); S.onFetched(() => false); });

test('with a connection nothing is skipped', () => {
  S.setLocal(true); S.setStored([['c', 'X']]);
  assert.equal(S.nextInOrder(q, 0, false), 1);
  assert.equal(S.nextInOrder(q, 4, false), null);
  assert.equal(S.nextInOrder(q, 4, true), 0);
  assert.equal(S.nextInTail(q), 0);
  assert.ok(S.playable(q[0]));
});
test('the app offline goes to the nearest stored track and stops after the last', () => {
  S.setLocal(true); S.setOnline(false); S.setStored([['b', 'X'], ['d', 'X']]);
  assert.equal(S.nextInOrder(q, 1, false), 3);
  assert.equal(S.nextInOrder(q, 3, false), null);
  assert.equal(S.nextInOrder(q, 3, true), 1);
  assert.equal(S.prevInOrder(q, 3), 1);
  assert.equal(S.nextInTail([q[0], q[2], q[3]]), 2);
  assert.equal(S.nextInTail([q[0]]), -1);
});
test('a browser without a network plays what it has fetched, then waits on the next row', () => {
  net(false); S.onFetched((it) => it.name === 'd');
  assert.equal(S.nextInOrder(q, 0, false), 3);
  assert.equal(S.nextInOrder(q, 3, false), 4);
  assert.equal(S.nextInTail([q[0], q[1]]), 0);
});
test('one key for every spelling of a track, the server\'s one', () => {
  assert.equal(S.offlineKey('Rock &amp; Roll ', 'Divoká'), S.offlineKey('rock & roll', 'Divoka\u0301'));
  assert.equal(S.offlineKey('b', 'A'), 'a\u0001b');
});
test('Previous stays put when nothing before it is on the device', () => {
  S.setLocal(true); S.setOnline(false); S.setStored([['d', 'X']]);
  assert.equal(S.prevInOrder(q, 3), null);
  S.setOnline(true);
  assert.equal(S.prevInOrder(q, 3), 2);
});
test('the return of the connection is told once', () => {
  let n = 0; S.onBack(() => n++);
  S.setOnline(true); S.setOnline(false); S.setOnline(false); S.setOnline(true); S.setOnline(true);
  assert.equal(n, 1);
});

test('a track counts as heard once, after 30 s of it', () => {
  const h = S.heard();
  const a = { name: 'A', artist: 'X' }, b = { name: 'B', artist: 'X' };
  let at = 1000;
  const run = (t, n) => { let c = 0; for (let i = 0; i < n; i++) { if (h(t, at)) c++; at += 5000; } return c; };
  assert.equal(run(a, 4), 0);
  assert.equal(run(b, 6), 0);                 // skipped after 25 s
  assert.equal(run(a, 30), 1);
  assert.equal(run(b, 4), 0);
  assert.equal(run(null, 20), 0);             // a pause adds nothing
  assert.equal(run(b, 2), 0);
  assert.equal(run(b, 4), 1);
});
