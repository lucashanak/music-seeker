// A mix row's Download button follows the job it started (static/js/mixjobs.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleStarted } from '../../static/js/mixjobs.js';

const U = 'https://www.mixcloud.com/dj/set/';
const job = (id, status, o = {}) => ({ id, status, type: 'mix', url: U, username: 'me', ...o });
const started = (id) => new Map([[U, { id, missed: 0 }]]);

test('a running job keeps the row busy; done, failed and cancelled end it', () => {
  for (const status of ['queued', 'running']) {
    const m = started('a');
    assert.deepEqual(settleStarted(m, [job('a', status)]), { began: [], ended: [] });
    assert.ok(m.has(U));
  }
  for (const status of ['done', 'failed', 'cancelled']) {
    const m = started('a');
    assert.deepEqual(settleStarted(m, [job('a', status)]).ended, [{ url: U, status }]);
    assert.equal(m.size, 0);
  }
});

test('an older failed job of the same url does not reset the new download', () => {
  const m = started('new');
  assert.deepEqual(settleStarted(m, [job('new', 'running'), job('old', 'failed')]).ended, []);
  assert.ok(m.has(U));
});

test('while the POST is still out nothing is settled', () => {
  const m = started('');
  assert.deepEqual(settleStarted(m, [job('old', 'done')]).ended, []);
  assert.ok(m.has(U));
});

test('a job cleared from the history before it was seen to end lets go on the second poll', () => {
  const m = started('a');
  assert.deepEqual(settleStarted(m, []).ended, []);
  assert.deepEqual(settleStarted(m, []).ended, [{ url: U, status: 'gone' }]);
});

test('one missed poll is forgotten once the job shows up', () => {
  const m = started('a');
  settleStarted(m, []);
  settleStarted(m, [job('a', 'running')]);
  assert.deepEqual(settleStarted(m, []).ended, []);
});

test('Retry in the Downloads panel marks the row again', () => {
  const m = new Map();
  assert.deepEqual(settleStarted(m, [job('b', 'running'), job('a', 'failed')]), { began: [U], ended: [] });
  assert.equal(m.get(U).id, 'b');
  // failed and retried between two polls: busy throughout, never handed back
  const n = started('a');
  assert.deepEqual(settleStarted(n, [job('b', 'queued'), job('a', 'failed')]), { began: [U], ended: [] });
  assert.equal(n.get(U).id, 'b');
});

test('another user’s job (an admin sees all) and ordinary downloads are not adopted', () => {
  const m = new Map();
  settleStarted(m, [job('a', 'running', { username: 'other' }), job('c', 'running', { type: 'track' })], 'me');
  assert.equal(m.size, 0);
});
