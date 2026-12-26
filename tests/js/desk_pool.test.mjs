// The DJ desk's track browser: pool rules, filters, one scoring with Smart Queue.
// Run by file path: node --test tests/js/desk_pool.test.mjs
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let pool, D, bpm, B, store;
const settings = {};

before(async () => {
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, appendChild() {}, querySelector: () => null, setAttribute() {} });
  globalThis.localStorage = { getItem: (k) => (k in settings ? settings[k] : null), setItem: (k, v) => { settings[k] = String(v); }, removeItem: (k) => { delete settings[k]; } };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {}, createElement: el, body: el() };
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.history = { pushState() {}, back() {} };
  pool = await import('../../static/js/deskpool.js');
  D = await import('../../static/js/djmix.js');
  bpm = await import('../../static/js/bpm.js');
  B = await import('../../static/js/deskbrowser.js');
  ({ store } = await import('../../static/js/store.js'));
});

const T = (name, b, energy, extra = {}) => ({ name, artist: 'P' + name, bpm: b, confidence: 1, camelot: '8A',
  energy, feature_version: 3, beat_grid: [0.5], outro_start: 200, ...extra });
const row = (t) => ({ name: t.name, artist: t.artist, type: 'track' });
const OPEN = { tempo: 0, key: 'any', hidePlayed: true, noSameArtist: false };

test('library payload → items; missing values stay missing (energy unknown, never 0.5)', () => {
  const got = pool.parseLibrary({ fields: ['name', 'artist', 'bpm', 'energy', 'feature_version'], rows: [['A', 'x', 84, null, 2]] });
  assert.deepEqual(got[0].data, { name: 'A', artist: 'x', bpm: 84, feature_version: 2 });
  assert.ok(Number.isNaN(D.usableEnergy(got[0].data)));
});

test('dedupe by title + artist, leaving out the excluded track', () => {
  const items = [{ name: 'Song', artist: 'A' }, { name: ' song ', artist: 'a' }, { name: 'Live', artist: 'A' }];
  assert.equal(pool.dedupe(items).length, 2);
  assert.equal(pool.dedupe(items, new Set([pool.songKey(items[2])])).length, 1);
});

test('filters: tempo window (folded), key, same artist, played; unknown values are rejected', () => {
  const live = { bpm: 80, camelot: '8A' }, cur = { name: 'now', artist: 'A' };
  const item = { name: 'n', artist: 'B' };
  const p = (f, d, it = item, h) => pool.passes({ ...OPEN, ...f }, live, cur, it, d, h);
  assert.equal(p({ tempo: 3 }, { bpm: 82 }), true);
  assert.equal(p({ tempo: 3 }, { bpm: 83 }), false);
  assert.equal(p({ tempo: 6 }, { bpm: 83 }), true);
  assert.equal(p({ tempo: 3 }, { bpm: 161 }), true);        // double time
  assert.equal(p({ tempo: 3 }, null), false);
  assert.equal(p({ key: 'compat' }, { bpm: 80, camelot: '9A' }), true);
  assert.equal(p({ key: 'compat' }, { bpm: 80, camelot: '2B' }), false);
  assert.equal(p({ key: 'compat' }, { bpm: 80 }), false);
  assert.equal(p({ noSameArtist: true }, {}, { name: 'x', artist: 'a' }), false);
  assert.equal(p({}, {}, item, new Set([pool.songKey(item)])), false);
  assert.equal(p({ hidePlayed: false }, {}, item, new Set([pool.songKey(item)])), true);
  assert.deepEqual(pool.parseFilters('junk'), OPEN);
  assert.equal(pool.parseFilters('{"tempo":7}').tempo, 0);
});

test('suitable: within 2×band; a track not analysed yet keeps the queue in charge', () => {
  const live = { bpm: 80 }, cur = { name: 'c', artist: 'a' }, it = { name: 'i', artist: 'b' };
  assert.equal(pool.isSuitable(OPEN, live, cur, it, { bpm: 96 }), true);
  assert.equal(pool.isSuitable(OPEN, live, cur, it, { bpm: 100 }), false);
  assert.equal(pool.isSuitable(OPEN, live, cur, it, null), true);
});

test('insert position and the playlist index without desk rows', () => {
  const q = [{}, {}, {}, {}];
  assert.equal(pool.addPosition(q, 0, 1), 2);               // behind the current next
  assert.equal(pool.addPosition(q, 0, 3), 1);               // next is elsewhere
  assert.equal(pool.addPosition([{}, {}, { desk: true }, {}], 0, 1), 3); // keeps the order of additions
  assert.equal(pool.addPosition([{}], 0, null), 1);
  assert.equal(pool.mirrorIndex([{}, { desk: true }, {}, {}], 3), 2);
});

test('history keeps the order and does not repeat the same track back to back', () => {
  const h = [];
  pool.pushHistory(h, { name: 'a', artist: 'x' });
  pool.pushHistory(h, { name: 'a', artist: 'x' });
  pool.pushHistory(h, { name: 'b', artist: 'x' });
  assert.deepEqual(h.map((t) => t.name), ['a', 'b']);
});

// ── one scoring: the desk's first suggestion IS the automatic pick ──
const SET = [T('Now', 84, 0.5), T('Calm', 84, 0.2), T('Near', 85, 0.5), T('Hot', 86, 0.9, { camelot: '9A' }),
             T('Clash', 84, 0.55, { camelot: '2B' }), T('Far', 112, 0.5), T('Shaky', 100, 0.5, { confidence: 0.3 }),
             T('NoData', 0, null)];
const CASES = [
  ['defaults', {}],
  ['bpm mode', { ms_dj_smart_queue: 'bpm' }],
  ['energy up', { ms_dj_energy_dir: 'up' }],
  ['energy down', { ms_dj_energy_dir: 'down' }],
  ['energy hold', { ms_dj_energy_dir: 'hold' }],
  ['tempo pref fast', { ms_dj_tempo_pref: 'fast' }],
  ['tempo pref slow', { ms_dj_tempo_pref: 'slow' }],
  ['narrow band', { ms_dj_dj_tempo_band: '2' }],
  ['current mid-queue', {}, 3],
  ['some played', {}, 2, [0, 1]],
];
for (const [name, ls, cur = 0, played = []] of CASES) {
  test(`top desk suggestion == pickSmartNext: ${name}`, () => {
    for (const k of Object.keys(settings)) delete settings[k];
    Object.assign(settings, { ms_dj_smart_queue: 'bpm_key' }, ls);
    bpm.primeBpmCache(SET.filter((t) => t.bpm));
    store.playerQueue = SET.map(row);
    store.playerIndex = cur;
    store.shuffleEnabled = false;
    for (let run = 0; run < 10; run++) {                    // another jitter salt each set
      D.resetSmartQueuePlayed();
      for (const i of played) D.markPlayed(store.playerQueue[i]);
      const live = SET[cur];
      const pick = D.pickSmartNext(store.playerQueue, cur, live, settings.ms_dj_smart_queue, false);
      const res = B.suggestions({ djmix: D, info: { index: cur }, liveData: live, filters: OPEN, kind: 'queue', items: [], history: new Set() });
      assert.equal(res.entries[0].qi, pick, `${name} run ${run}`);
      assert.ok(res.entries[0].pick);
      assert.ok(!res.entries.some((e) => e.qi === cur || played.includes(e.qi)));
    }
  });
}

test('an outside pool is ranked by the same scoring, without priming the BPM cache', () => {
  for (const k of Object.keys(settings)) delete settings[k];
  settings.ms_dj_smart_queue = 'bpm_key';
  const live = T('Live', 84, 0.5);
  bpm.primeBpmCache([live]);
  store.playerQueue = [row(live)]; store.playerIndex = 0;
  D.resetSmartQueuePlayed();
  const items = pool.parseLibrary({ fields: ['name', 'artist', 'bpm', 'camelot', 'energy', 'feature_version', 'confidence'],
    rows: [['OutFar', 'z', 118, '2B', 0.9, 3, 1], ['OutGood', 'z2', 84, '8A', 0.5, 3, 1], ['Live', live.artist, 84, '8A', 0.5, 3, 1]] });
  // deskdata.dataOf falls back to its own library map; here the lookup is the items' data.
  const virtual = [store.playerQueue[0], ...items.slice(0, 2)];
  const ranked = D.rankSmartCandidates(virtual, 0, live, 'bpm_key', false, { lookup: (it) => it.data });
  assert.equal(virtual[ranked[0].index].name, 'OutGood');
  assert.equal(bpm.getDjData('OutGood', 'z2'), null);
});

test('50 rows a page, ranked lists are complete', () => {
  assert.equal(pool.PAGE, 50);
  const many = Array.from({ length: 120 }, (_, i) => T(`m${i}`, 84, 0.5));
  bpm.primeBpmCache(many);
  store.playerQueue = many.map(row); store.playerIndex = 0;
  D.resetSmartQueuePlayed();
  const res = B.suggestions({ djmix: D, info: { index: 0 }, liveData: many[0], filters: OPEN, kind: 'queue', items: [], history: new Set() });
  assert.equal(res.entries.length, 119);
});
