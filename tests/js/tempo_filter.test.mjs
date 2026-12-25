// The line beside the tempo filter. Run: node --test tests/js/tempo_filter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { querySelector: () => null, getElementById: () => null, addEventListener() {}, createElement: () => ({}) };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { coverageText } = await import('../../static/js/bpm.js');

test('without a filter it tells how many tracks have a BPM', () => {
  assert.equal(coverageText({ total: 6, known: 6, noBpm: 0 }), 'BPM known for 6/6');
  assert.equal(coverageText({ total: 6, known: 4, noBpm: 2 }), 'BPM known for 4/6 (2 no BPM)');
});

test('with a filter it tells what is left and what was hidden for want of a BPM', () => {
  assert.equal(coverageText({ total: 6, known: 4, noBpm: 2 }, 0), 'Showing 0 of 6 · 2 without BPM hidden');
  assert.equal(coverageText({ total: 6, known: 6, noBpm: 0 }, 3), 'Showing 3 of 6');
});

test('an empty list says nothing', () => {
  assert.equal(coverageText({ total: 0, known: 0, noBpm: 0 }), '');
  assert.equal(coverageText({ total: 0, known: 0, noBpm: 0 }, 0), '');
});
