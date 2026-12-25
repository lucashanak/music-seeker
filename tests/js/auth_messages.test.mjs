// What a failed sign-in says, and which failure at start may cost the session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loginErrorText, sessionRefused } from '../../static/js/authmsg.js';

test('no answer and a broken server read as sentences', () => {
  assert.match(loginErrorText(null, {}), /Can't reach the server/);
  assert.match(loginErrorText({ status: 502 }, {}), /not responding/);
  // a 5xx detail is the server's internals, not something to act on
  assert.match(loginErrorText({ status: 500 }, { detail: 'KeyError: x' }), /not responding/);
});

test('a refusal keeps the server wording', () => {
  assert.equal(loginErrorText({ status: 401 }, { detail: 'Invalid username or password' }), 'Invalid username or password');
  assert.equal(loginErrorText({ status: 429 }, { detail: 'Too many login attempts. Try again later.' }), 'Too many login attempts. Try again later.');
});

test('a validation array or an empty body never reaches the user raw', () => {
  assert.equal(loginErrorText({ status: 422 }, { detail: [{ msg: 'x' }] }), 'Login failed');
  assert.equal(loginErrorText({ status: 200 }, {}), 'Login failed');
});

test('only a 401 gives the session up', () => {
  assert.equal(sessionRefused(new Error('Session expired'), 'tok'), true);
  assert.equal(sessionRefused(new Error('x'), ''), true);
  assert.equal(sessionRefused(Object.assign(new Error('Bad Gateway'), { status: 502 }), 'tok'), false);
  assert.equal(sessionRefused(new TypeError('Failed to fetch'), 'tok'), false);
  assert.equal(sessionRefused(new DOMException('signal timed out', 'TimeoutError'), 'tok'), false);
});
