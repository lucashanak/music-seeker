// One drag → a reordering of the playlist by song id. Run by file path:
// node --test tests/js/plorder.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchRows, orderAfterMove } from '../../static/js/plorder.js';

const T = (id, name = id, artist = 'a') => ({ id, name, artist });
const server = [T('1'), T('2'), T('3'), T('4')];
const rows = () => server.map((t) => ({ ...t }));
const move = (q, from, to) => { const [x] = q.splice(from, 1); q.splice(to, 0, x); return x; };

test('the dragged row moves, forwards and backwards', () => {
  let q = rows();
  assert.deepEqual(orderAfterMove(q, move(q, 0, 2), server), ['2', '3', '1', '4']);
  q = rows();
  assert.deepEqual(orderAfterMove(q, move(q, 3, 0), server), ['4', '1', '2', '3']);
});

test('a row removed from the queue keeps its place in the playlist', () => {
  const q = rows();
  q.splice(1, 1);                                   // "Remove from queue" on 2
  assert.deepEqual(orderAfterMove(q, move(q, 2, 1), server), ['1', '4', '2', '3']);
});

test('provider rows match by looser spelling; a remix is not taken from the original', () => {
  const tracks = [T('n1', 'Perfect (Remastered)', 'Ed Sheeran'), T('n2', 'Cafe', 'Zé'), T('n3', 'Song'), T('n4', 'Song (Remix)')];
  const q = [{ id: 'd1', name: 'Perfect', artist: 'Ed Sheeran feat. X' }, { id: 'd2', name: 'Café', artist: 'Ze' },
             { id: 'd3', name: 'Song (Remix)', artist: 'a' }, { id: 'd4', name: 'Song', artist: 'a' }];
  const at = matchRows(q, tracks);
  assert.deepEqual(q.map((r) => at.get(r)), [0, 1, 3, 2]);
});

test('the id wins over the name', () => {
  const tracks = [T('x', 'Same'), T('y', 'Same')];
  const q = [{ id: 'y', name: 'Same', artist: 'a' }, { id: 'x', name: 'Same', artist: 'a' }];
  assert.deepEqual(q.map((r) => matchRows(q, tracks).get(r)), [1, 0]);
});

test('a queue-only desk row claims nothing another row holds', () => {
  const q = [{ name: '1', artist: 'a', desk: true }, ...rows()];
  assert.equal(matchRows(q, server).has(q[0]), false);
});

test('a row that is not in the playlist moves nothing', () => {
  const q = [...rows(), { name: 'elsewhere', artist: 'z' }];
  assert.equal(orderAfterMove(q, move(q, 4, 0), server), null);
});

test('the result is always a permutation of the server rows', () => {
  for (let from = 0; from < 4; from++) {
    for (let to = 0; to < 4; to++) {
      const q = [rows()[2], { name: 'new', artist: 'z' }, rows()[0], rows()[3]];
      const got = orderAfterMove(q, move(q, from, to), server);
      if (got) assert.deepEqual([...got].sort(), ['1', '2', '3', '4']);
    }
  }
});
