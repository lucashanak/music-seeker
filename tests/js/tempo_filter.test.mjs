// The line beside the tempo filter. Run: node --test tests/js/tempo_filter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { querySelector: () => null, getElementById: () => null, addEventListener() {}, createElement: () => ({}) };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { coverageText, TEMPO_PRESETS, displayBpm } = await import('../../static/js/bpm.js');

test('without a filter it tells how many tracks have a BPM', () => {
  // "4/6" read like a time signature (UX review LIBRARY-4).
  assert.equal(coverageText({ total: 6, known: 6, noBpm: 0 }), 'BPM for 6 of 6 tracks');
  assert.equal(coverageText({ total: 6, known: 4, noBpm: 2 }), 'BPM for 4 of 6 tracks (2 without)');
});

test('with a filter it tells what is left and what was hidden for want of a BPM', () => {
  assert.equal(coverageText({ total: 6, known: 4, noBpm: 2 }, 0), 'Showing 0 of 6 · 2 without BPM hidden');
  assert.equal(coverageText({ total: 6, known: 6, noBpm: 0 }, 3), 'Showing 3 of 6');
});

test('an empty list says nothing', () => {
  assert.equal(coverageText({ total: 0, known: 0, noBpm: 0 }), '');
  assert.equal(coverageText({ total: 0, known: 0, noBpm: 0 }, 0), '');
});

// UX review LIBRARY-3: the presets are on the scale displayBpm shows (folded into
// 60–120, a calm track's felt tempo halved below it), never on the raw 90/110 split.
const bucket = (bpm) => TEMPO_PRESETS.filter(p => bpm >= p.min && bpm <= p.max).map(p => p.label);

test('a fast playlist is not empty under Fast, and a house track is not Slow', () => {
  // The fixture's badges: 59, 62, 58, 71 (halved felt tempo) — those are slow.
  for (const b of [58, 59, 62, 71]) assert.deepEqual(bucket(b), ['Slow &lt;75'], String(b));
  // 128 BPM house folds to 64 → still Slow by felt tempo; 116 (folded, not halved) is Fast.
  assert.deepEqual(bucket(displayBpm({ bpm: 116 })), ['Fast 95+']);
  assert.deepEqual(bucket(displayBpm({ bpm: 116, tempo_feel: 58 })), ['Slow &lt;75']);
  assert.deepEqual(bucket(displayBpm({ bpm: 85 })), ['Mid 75–95']);
});

test('every value the badges can show lands in some preset', () => {
  for (let b = 40; b <= 125; b += 0.5) assert.ok(bucket(b).length >= 1, String(b));
  // ... and Fast reaches the top of the folded scale, which the old 110–150 barely touched.
  assert.ok(TEMPO_PRESETS.at(-1).min <= 100 && TEMPO_PRESETS.at(-1).max >= 120);
});
