// The big full player: which layout it has (fplayout.js), when a waveform is asked for
// (fpwave.js), what the Next chip says (fpinfo.js). Run by file path:
//   node --test tests/js/fp_big.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ── A browser just big enough for the modules and their imports ──
const mkEl = () => ({ style: { setProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, querySelector: () => null, contains: () => false });
const input = { tagName: 'INPUT', type: 'search' };
const fp = Object.assign(mkEl(), { contains: (e) => e === input, addEventListener: (t, f) => { fp.on[t] = f; }, on: {} });
const sheet = mkEl();
const fired = [], winOn = {};
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.addEventListener = (t, f) => { winOn[t] = f; };
globalThis.dispatchEvent = (e) => { fired.push([e.type, e.detail]); return true; };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.history = { pushState() {}, back() {}, go() {} };
globalThis.document = { hidden: false, activeElement: null, body: mkEl(), addEventListener() {}, createElement: mkEl,
  getElementById: (id) => (id === 'fullPlayer' ? fp : null), querySelectorAll: () => [],
  querySelector: (s) => (s === '#fpQueuePanel' || s === '#queueBackdrop' ? sheet : null) };
globalThis.innerWidth = 390; globalThis.innerHeight = 844;

const { store } = await import('../../static/js/store.js');
const L = await import('../../static/js/fplayout.js');
const W = await import('../../static/js/fpwave.js');
const I = await import('../../static/js/fpinfo.js');

const size = (w, h) => { globalThis.innerWidth = w; globalThis.innerHeight = h; winOn.resize(); return fp.dataset.fpLayout; };

test('the layout follows the window: three columns at 1920 and at 1536, stacked in portrait', () => {
  for (const [w, h, want] of [[390, 844, 'phone'], [640, 360, 'phone'], [641, 600, 'tabs'], [844, 390, 'tabs'], [1024, 768, 'tabs'],
    [1280, 800, 'tabs'], [1499, 900, 'tabs'], [1500, 900, 'three'], [1536, 960, 'three'], [1536, 820, 'three'], [1920, 1200, 'three'],
    [768, 1024, 'stack'], [1200, 1920, 'stack'], [1600, 1600, 'stack']]) {
    assert.equal(L.layoutFor(w, h), want, `${w}x${h}`);
  }
});

test('a change is written on the player and announced once; the phone sheet closes on the way to a wide one', () => {
  L.initLayout();
  assert.equal(size(390, 844), undefined, 'a phone: nothing written, the markup says phone');
  store.fpQueuePanelOpen = true;
  fired.length = 0;
  assert.equal(size(844, 390), 'tabs');
  assert.equal(store.fpQueuePanelOpen, false, 'the sheet is closed');
  size(844, 380);
  assert.deepEqual(fired.filter(([t]) => t === 'fplayout'), [['fplayout', { layout: 'tabs', prev: 'phone' }]]);
});

test('the on-screen keyboard does not turn a portrait tablet into a landscape one', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(size(768, 1024), 'stack');
  document.activeElement = input;
  assert.equal(size(768, 560), 'stack', 'typing: the height is not listened to');
  document.activeElement = null;
  fp.on.focusout();
  fired.length = 0;
  t.mock.timers.tick(200);
  globalThis.innerHeight = 1024;              // the keyboard slides away after the blur
  t.mock.timers.tick(800);
  assert.equal(fp.dataset.fpLayout, 'stack');
  assert.deepEqual(fired, [], 'and no flip in between');
  document.activeElement = input;
  assert.equal(size(1024, 400), 'tabs', 'a rotation (another width) counts even while typing');
  document.activeElement = { tagName: 'INPUT', type: 'range' };
  fp.contains = () => true;
  assert.equal(size(1024, 1100), 'stack', 'a slider brings up no keyboard');
  document.activeElement = null;
});

function rig() {
  let clock = 1000;
  const asked = [], answers = [];
  const src = W.createWaveSource((item) => { asked.push(item); return new Promise((ok, no) => answers.push({ ok, no })); }, () => clock);
  return { src, asked, answers, pass: (ms) => { clock += ms; }, flush: () => new Promise((r) => setImmediate(r)) };
}

test('skipping through ten tracks asks for one wave', async () => {
  const r = rig();
  for (let i = 0; i < 10; i++) { r.src.get('t' + i, i, true); r.pass(700); r.src.get('t' + i, i, true); }
  assert.deepEqual(r.asked, []);
  r.pass(1000); r.src.get('t9', 9, true); r.src.get('t9', 9, true);
  assert.deepEqual(r.asked, [9]);
});

test('no request for a paused track, a second one at a time, or an answer known already', async () => {
  const r = rig();
  r.src.get('a', 'a', false); r.pass(5000); r.src.get('a', 'a', false);
  assert.deepEqual(r.asked, [], 'not playing');
  r.src.get('a', 'a', true);
  r.src.get('b', 'b', true); r.pass(2000); r.src.get('b', 'b', true);
  assert.deepEqual(r.asked, ['a'], 'one on its way');
  const wave = { duration: 10 };
  r.answers[0].ok(wave); await r.flush();
  assert.equal(r.src.get('b', 'b', true), null, "a stale answer is not b's");
  assert.deepEqual(r.asked, ['a', 'b']);
  assert.equal(r.src.get('a', 'a', true), wave);
  r.pass(5000); r.src.get('a', 'a', true);
  assert.deepEqual(r.asked, ['a', 'b']);
});

test('a failed request is repeated after five minutes, a refusal never', async () => {
  for (const [status, after] of [[undefined, 2], [502, 2], [504, 2], [404, 1], [422, 1]]) {
    const r = rig();
    r.src.get('a', 'a', true); r.pass(2000); r.src.get('a', 'a', true);
    r.answers[0].no(Object.assign(new Error('x'), { status })); await r.flush();
    r.pass(4 * 60000); r.src.get('a', 'a', true);
    assert.equal(r.asked.length, 1, `${status}: not at once`);
    r.pass(2 * 60000); r.src.get('a', 'a', true);
    assert.equal(r.asked.length, after, `${status}: after five minutes`);
  }
});

test('a wave of another length is another recording', () => {
  assert.ok(W.lengthMatches(321.4, 320));
  assert.ok(W.lengthMatches(3650, 3600), '2 % of an hour');
  assert.ok(!W.lengthMatches(330, 320));
  assert.ok(!W.lengthMatches(320, 0), 'length not known yet');
});

test('the Next chip says what will really play', () => {
  const nx = { name: 'Get Lucky', artist: 'Daft Punk' }, rec = { name: 'Lady', artist: 'Modjo' };
  const base = { repeat: 'off', remote: false, radio: false, next: nx, castMix: false, virtual: false, peek: () => rec };
  const say = (o) => I.nextText({ ...base, ...o });
  assert.equal(say({}), 'Next: Get Lucky · Daft Punk');
  assert.equal(say({ repeat: 'one' }), 'Repeat one');
  assert.equal(say({ next: null }), 'Next: Lady · Modjo', 'the end of the queue: autoplay');
  assert.equal(say({ virtual: true }), 'Next: Lady · Modjo', 'a pick outside the queue goes on along the picks');
  for (const o of [{ radio: true }, { repeat: 'all' }, { remote: true }]) assert.equal(say({ next: null, ...o }), '', JSON.stringify(o));
  assert.equal(say({ next: null, peek: () => null }), '', 'not known');
  assert.equal(say({ castMix: true }), '', 'a receiver is never given a streamed mix');
});

test('a Next value is shown after two equal reads', () => {
  const s = I.createSteady();
  assert.deepEqual(['a', 'b', 'b', 'c', 'b', 'b'].map((v) => s.read(v)), ['', '', 'b', 'b', 'b', 'b']);
});

test('the styles: the dragged wave is as high as the bar, the texts never run over it', () => {
  const css = (f) => readFileSync(new URL(`../../static/css/${f}.css`, import.meta.url), 'utf8');
  assert.match(css('player'), /\.has-wave\.dragging #fpProgressDrag \{ height: 100%; \}/, 'outranks the 6px of the thin line');
  const rows = [...css('responsive').matchAll(/"art info" (\S+ ?\S+)/g)].map((m) => m[1]);
  assert.deepEqual(rows, ['minmax(max-content, 1fr)', 'minmax(max-content, 1fr)']);
});
