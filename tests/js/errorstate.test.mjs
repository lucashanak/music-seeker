// SHELL-9: a page that failed to load says why in a sentence, never the bare status text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { errorSentence } from '../../static/js/errorstate.js';

const err = (status, message = '') => Object.assign(new Error(message), status ? { status } : {});

test('a 502/503/504 says the server is not answering, not "Bad Gateway"', () => {
  for (const s of [502, 503, 504]) {
    const out = errorSentence(err(s, 'Bad Gateway'), 'genres');
    assert.match(out, /^Couldn\u2019t load genres — the server is not answering/);
    assert.doesNotMatch(out, /Bad Gateway/);
  }
});

test('a network failure (no status) says the server did not answer', () => {
  assert.match(errorSentence(new TypeError('Failed to fetch'), 'genres'), /did not answer/);
  assert.match(errorSentence(undefined), /^Couldn\u2019t load this page/);
});

test('other statuses get their own sentence; an unknown 4xx keeps the server message', () => {
  assert.match(errorSentence(err(500, 'Internal Server Error'), 'x'), /ran into a problem/);
  assert.match(errorSentence(err(429), 'x'), /too many requests/);
  assert.match(errorSentence(err(403), 'x'), /not allowed/);
  assert.match(errorSentence(err(404), 'x'), /not there any more/);
  assert.equal(errorSentence(err(400, 'Tag too long'), 'x'), 'Couldn\u2019t load x: Tag too long');
});
