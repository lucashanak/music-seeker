// The playlist manager's drop arithmetic (static/js/plmdrop.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropIndex, undoPlan } from '../../static/js/plmdrop.js';

// Apply a same-playlist drop the way the server does: remove, then insert.
function reorder(list, fromIdx, at) {
  const rest = list.filter((_, i) => i !== fromIdx);
  rest.splice(at == null ? rest.length : at, 0, list[fromIdx]);
  return rest;
}
const L = ['a', 'b', 'c', 'd', 'e'];
const same = (fromIdx, beforeIdx) => dropIndex({ same: true, fromIdx, beforeIdx, fromLen: L.length, toLen: L.length });

test('dropping a row before another row puts it right there', () => {
  assert.deepEqual(reorder(L, 0, same(0, 3)), ['b', 'c', 'a', 'd', 'e']);  // before d
  assert.deepEqual(reorder(L, 4, same(4, 1)), ['a', 'e', 'b', 'c', 'd']);  // before b
  assert.deepEqual(reorder(L, 3, same(3, 0)), ['d', 'a', 'b', 'c', 'e']);  // to the top
});

test('dropping after the last row moves it to the end', () => {
  assert.equal(same(1, null), null);
  assert.equal(same(1, 5), null);
  assert.deepEqual(reorder(L, 1, same(1, null)), ['a', 'c', 'd', 'e', 'b']);
});

test('dropping a row onto itself does nothing', () => {
  for (let i = 0; i < L.length; i++) {
    assert.equal(same(i, i), undefined, `before itself ${i}`);
    assert.equal(same(i, i + 1), undefined, `after itself ${i}`);
  }
  assert.equal(same(4, null), undefined);
});

test('with a filter on, "after row R" means directly after R, not before the next visible row', () => {
  // Visible rows 1 and 4 of a-e; drop row 1 ("b") onto row 1's lower half → index 2.
  // The bug placed it before row 4 (beforeIdx 4), past the hidden c and d.
  assert.equal(same(1, 1 + 1), undefined);
  // Drop "e" after visible row 1 ("b"): beforeIdx = 2 → e goes between b and c.
  assert.deepEqual(reorder(L, 4, same(4, 2)), ['a', 'b', 'e', 'c', 'd']);
});

test('into another playlist: the drop position, or the end', () => {
  const other = (beforeIdx) => dropIndex({ same: false, fromIdx: 2, beforeIdx, fromLen: 5, toLen: 3 });
  assert.equal(other(0), 0);
  assert.equal(other(2), 2);
  assert.equal(other(3), null);
  assert.equal(other(null), null);
  // An empty target.
  assert.equal(dropIndex({ same: false, fromIdx: 0, beforeIdx: null, fromLen: 1, toLen: 0 }), null);
});

// UX review LIBRARY-13: a transfer between two playlists can be undone, by (index, song id).
const T = (...ids) => ids.map(id => ({ id }));
test('undo of a move moves the row back from where it landed', () => {
  assert.deepEqual(undoPlan({ status: 'moved', removed: true, to: T('a', 'x', 'b') }, 'x', 1, 'move'), { kind: 'move', at: 1 });
  // dropped at the end (null): the last row holding the song
  assert.deepEqual(undoPlan({ status: 'moved', removed: true, to: T('x', 'a', 'x') }, 'x', null, 'move'), { kind: 'move', at: 2 });
});
test('undo of a copy removes the added row', () => {
  assert.deepEqual(undoPlan({ status: 'copied', removed: false, to: T('a', 'x') }, 'x', null, 'copy'), { kind: 'remove', at: 1 });
  // a move that could not take the original out left a copy: remove that
  assert.deepEqual(undoPlan({ status: 'moved', removed: false, to: T('x') }, 'x', 0, 'move'), { kind: 'remove', at: 0 });
});
test('undo of a move into a playlist that already had it copies it back, never removes the old row', () => {
  assert.deepEqual(undoPlan({ status: 'already', removed: true, to: T('a', 'x') }, 'x', 0, 'move'), { kind: 'copy', at: 1 });
});
test('no undo of a move when the source still holds another row of the song', () => {
  // the transfer back would answer 'already' and leave the source one duplicate short
  assert.equal(undoPlan({ status: 'moved', removed: true, from: T('x', 'b'), to: T('a', 'x') }, 'x', 1, 'move'), null);
  assert.equal(undoPlan({ status: 'already', removed: true, from: T('x'), to: T('x') }, 'x', 0, 'move'), null);
  // a copy is undone by removing the added row, whatever the source holds
  assert.deepEqual(undoPlan({ status: 'copied', removed: false, from: T('x'), to: T('x') }, 'x', 0, 'copy'), { kind: 'remove', at: 0 });
});
test('nothing to undo', () => {
  assert.equal(undoPlan({ status: 'already', removed: false, to: T('x') }, 'x', 0, 'copy'), null);
  assert.equal(undoPlan({ status: 'moved', removed: true, to: T('a') }, 'x', 0, 'move'), null);
  assert.equal(undoPlan(null, 'x', 0, 'move'), null);
});
