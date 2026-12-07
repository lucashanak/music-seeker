// The toast after adding a track (or tracks) to playlists that may already hold them.
// The server decides what was there; static/js/pladdmsg.js only words it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { singleAddMessage, batchAddMessage } from '../../static/js/pladdmsg.js';

test('one track, one playlist: added or already there', () => {
  assert.equal(singleAddMessage([{ name: 'MyZouk', exists: false }]), 'Added to MyZouk');
  assert.equal(singleAddMessage([{ name: 'MyZouk', exists: true }]), 'Already in MyZouk');
});

test('one track, several playlists: names both outcomes', () => {
  assert.equal(singleAddMessage([{ name: 'A', exists: false }, { name: 'B', exists: false }]), 'Added to A, B');
  assert.equal(singleAddMessage([{ name: 'A', exists: true }, { name: 'B', exists: true }]), 'Already in A, B');
  assert.equal(singleAddMessage([{ name: 'A', exists: false }, { name: 'B', exists: true }]),
    'Added to A · already in B');
});

test('a batch with nothing already there reads as before', () => {
  assert.equal(batchAddMessage([{ name: 'A', existing: 0 }, { name: 'B' }], 5), 'Added 5 tracks to A, B');
  assert.equal(batchAddMessage([{ name: 'A', existing: 0 }], 1), 'Added 1 track to A');
});

test('a batch says how many were already there, per playlist', () => {
  assert.equal(batchAddMessage([{ name: 'A', existing: 2 }], 5), 'Added 3 tracks to A (2 already there)');
  assert.equal(batchAddMessage([{ name: 'A', existing: 5 }], 5), 'All 5 tracks already in A');
  assert.equal(batchAddMessage([{ name: 'A', existing: 1 }], 1), 'Already in A');
  assert.equal(batchAddMessage([{ name: 'A', existing: 0 }, { name: 'B', existing: 4 }], 4, 'Copied'),
    'Copied 4 tracks to A · All 4 tracks already in B');
});
