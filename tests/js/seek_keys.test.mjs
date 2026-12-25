// Arrow-key seeking (static/js/seekkeys.js). Run by file path:
//   node --test tests/js/seek_keys.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
// seekkeys.js listens on the document for Tab and for the pointer (spaceForFocused).
const docOn = {};
globalThis.document = { addEventListener: (t, f) => { docOn[t] = f; } };
const { seekTarget, arrowIntent, remoteKeyCommand, createSeekNudger, SEEK_STEP_S, SEEK_SETTLE_MS, SEEK_STICKY_MS, spaceForFocused } = await import('../../static/js/seekkeys.js');

/** A nudger over a fake playhead and a fake clock. */
function rig({ pos = 30, dur = 200, cheap = true } = {}) {
  const st = { pos, dur, cheap, sought: [], painted: [], clock: 0, timers: [], track: 'a' };
  const n = createSeekNudger({
    position: () => st.pos,
    duration: () => st.dur,
    cheap: () => st.cheap,
    seek: (t) => { st.sought.push(t); if (st.cheap) st.pos = t; },
    paint: (t) => st.painted.push(t),
    track: () => st.track,
    now: () => st.clock,
    setTimeout: (f, ms) => { const h = { f, at: st.clock + ms }; st.timers.push(h); return h; },
    clearTimeout: (h) => { st.timers = st.timers.filter(x => x !== h); },
  });
  st.tick = (ms) => {
    const end = st.clock + ms;
    for (;;) {
      const due = st.timers.filter(h => h.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      st.timers = st.timers.filter(x => x !== due);
      st.clock = due.at;
      due.f();
    }
    st.clock = end;
  };
  return { n, st };
}

test('a target is clamped to the track and never moves forward on an unknown length', () => {
  assert.equal(seekTarget(30, 5, 200), 35);
  assert.equal(seekTarget(3, -5, 200), 0);
  assert.equal(seekTarget(0, -5, 200), null, 'already at the start');
  assert.equal(seekTarget(197, 5, 200), 199, 'stops 1 s before the end');
  assert.equal(seekTarget(199, 5, 200), null, 'already as far as it goes');
  assert.equal(seekTarget(30, 5, 0), null);
  assert.equal(seekTarget(30, 5, Infinity), null);
  assert.equal(seekTarget(30, -5, 0), 25, 'backwards needs no length');
  assert.equal(seekTarget(NaN, 5, 200), 5);
});

test('arrows seek, Shift + arrows change the track, other modifiers and dialogs are left alone', () => {
  assert.deepEqual(arrowIntent({ code: 'ArrowRight' }), { seek: SEEK_STEP_S });
  assert.deepEqual(arrowIntent({ code: 'ArrowLeft' }), { seek: -SEEK_STEP_S });
  assert.deepEqual(arrowIntent({ code: 'ArrowRight', shiftKey: true }), { track: 'next' });
  assert.deepEqual(arrowIntent({ code: 'ArrowLeft', shiftKey: true }), { track: 'prev' });
  assert.equal(arrowIntent({ code: 'ArrowLeft', altKey: true }), null, 'Alt+← is the browser\'s Back');
  assert.equal(arrowIntent({ code: 'ArrowRight', ctrlKey: true }), null);
  assert.equal(arrowIntent({ code: 'ArrowRight', metaKey: true }), null);
  assert.equal(arrowIntent({ code: 'ArrowRight' }, true), null, 'a dialog owns the keys');
  assert.equal(arrowIntent({ code: 'ArrowRight', defaultPrevented: true }), null, 'a widget used it');
  assert.equal(arrowIntent({ code: 'ArrowUp' }), null);
});

test('under remote control the arrows send a relative seek, Shift the track change', () => {
  assert.deepEqual(remoteKeyCommand({ code: 'ArrowRight' }), { action: 'seek_rel', value: SEEK_STEP_S });
  assert.deepEqual(remoteKeyCommand({ code: 'ArrowLeft' }), { action: 'seek_rel', value: -SEEK_STEP_S });
  assert.deepEqual(remoteKeyCommand({ code: 'ArrowRight', shiftKey: true }), { action: 'next' });
  assert.deepEqual(remoteKeyCommand({ code: 'ArrowLeft', shiftKey: true }), { action: 'prev' });
  assert.equal(remoteKeyCommand({ code: 'ArrowLeft', altKey: true }), null);
  assert.equal(remoteKeyCommand({ code: 'ArrowLeft' }, true), null);
  assert.deepEqual(remoteKeyCommand({ code: 'Space' }), { action: 'toggle' });
  assert.deepEqual(remoteKeyCommand({ code: 'ArrowUp' }), { action: 'volume_step', value: 0.05 });
  assert.equal(remoteKeyCommand({ code: 'KeyX' }), null);
});

test('a cheap seek goes out on the press itself', () => {
  const { n, st } = rig();
  assert.equal(n.nudge(5), 35);
  assert.deepEqual(st.sought, [35]);
  assert.deepEqual(st.painted, [35]);
});

test('a held key paints every press but seeks at most every SEEK_SETTLE_MS, ending on the last target', () => {
  const { n, st } = rig();
  for (let i = 0; i < 10; i++) { n.nudge(5); st.tick(30); }   // a key repeat of ~33/s
  assert.deepEqual(st.painted, [35, 40, 45, 50, 55, 60, 65, 70, 75, 80]);
  st.tick(1000);
  assert.ok(st.sought.length <= 3, `seeks ${st.sought}`);
  assert.equal(st.sought[0], 35, 'the first press is not delayed');
  assert.equal(st.sought.at(-1), 80, 'the last press is where it ends');
});

test('a slow seek: the first press goes out at once, a burst after it once more at its last target', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5);
  assert.deepEqual(st.sought, [35], 'no waiting on a single press');
  n.nudge(5); n.nudge(5);
  assert.deepEqual(st.painted, [35, 40, 45], 'presses add up from the target, not from a clock that has not moved');
  st.tick(SEEK_SETTLE_MS - 1);
  assert.deepEqual(st.sought, [35]);
  st.tick(1);
  assert.deepEqual(st.sought, [35, 45], 'exactly one more seek');
});

test('in a burst the slow seek waits for the last press, not the first', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5);                                   // sought 35 at once
  n.nudge(5); st.tick(150); n.nudge(5); st.tick(150);
  assert.deepEqual(st.sought, [35], 'the third press restarted the wait');
  st.tick(50);
  assert.deepEqual(st.sought, [35, 45]);
});

test('after a slow seek, the next press starts from its target until the position catches up', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5); st.tick(SEEK_SETTLE_MS);          // sought 35; the element still reads 30
  assert.deepEqual(st.sought, [35]);
  assert.equal(n.nudge(5), 40, 'not 35 again');
  st.tick(SEEK_STICKY_MS + 500);
  st.pos = 100;                                 // the reload landed long ago, playback went on
  assert.equal(n.nudge(5), 105);
});

test('a target waiting for a track that is no longer playing is dropped', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5); n.nudge(5);                       // 35 sought, 40 waiting
  st.track = 'b';
  st.tick(1000);
  assert.deepEqual(st.sought, [35], 'nothing sought in the next track');
  st.pos = 0;
  assert.equal(n.nudge(5), 5, 'the next press starts from the new track');
});

test('nothing is painted or sought when there is nowhere to go', () => {
  const { n, st } = rig({ pos: 0 });
  assert.equal(n.nudge(-5), null);
  const u = rig({ dur: 0 });                    // a length never known
  assert.equal(u.n.nudge(5), null);
  assert.deepEqual(st.painted, []);
  assert.deepEqual(st.sought, []);
  assert.deepEqual(u.st.painted, []);
  assert.deepEqual(u.st.sought, []);
});

test('the bar shows where a slow seek will land until the element gets there, then the element again', () => {
  const { n, st } = rig({ cheap: false });
  assert.equal(n.display(), null, 'nothing pressed');
  n.nudge(5); n.nudge(5);
  assert.equal(n.display(), 40, 'a press not sought yet');
  st.tick(SEEK_SETTLE_MS);
  assert.deepEqual(st.sought, [35, 40]);
  st.pos = 0;                                   // a reload: the element is back at 0 meanwhile
  assert.equal(n.display(), 40, 'still on its way');
  st.pos = 40.2;                                // landed
  assert.equal(n.display(), null);
  st.pos = 44;                                  // playing on: the element's clock is the truth again
  assert.equal(n.display(), null);
  assert.equal(n.nudge(5), 49, 'and the next press starts from it');
});

test('a slow seek that never lands stops being shown after SEEK_STICKY_MS', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5); st.tick(SEEK_SETTLE_MS);
  assert.equal(n.display(), 35);
  st.tick(SEEK_STICKY_MS);
  assert.equal(n.display(), null);
});

test('a cheap seek is never shown instead of the element', () => {
  const { n, st } = rig();
  n.nudge(5);
  assert.equal(n.display(), null);
  st.track = 'b';
  assert.equal(n.display(), null);
});

test('a length forgotten for a moment (a reload) does not stop the presses', () => {
  const { n, st } = rig({ cheap: false });
  n.nudge(5);
  st.dur = 0;                                   // the element reloads: length unknown
  assert.equal(n.nudge(5), 40);
  st.track = 'b';
  assert.equal(n.nudge(5), null, 'another track: its length is not the old one');
});

test('a slow seek has landed when the element\'s own clock gets there, not when the target is merely recorded', () => {
  const st = { pos: 30, clock: 30, sought: [] };
  let now = 0; const timers = [];
  const n = createSeekNudger({
    position: () => st.pos, clock: () => st.clock, duration: () => 200, cheap: () => false,
    seek: (t) => { st.sought.push(t); st.pos = t; st.clock = 0; },   // a reload: target recorded, element back at 0
    now: () => now, setTimeout: (f) => { timers.push(f); return f; }, clearTimeout() {},
  });
  n.nudge(5);
  assert.equal(n.display(), 35, 'still on its way while the element reads 0');
  st.clock = 35;
  assert.equal(n.display(), null);
});

test('Space belongs to a button the keyboard reached, not to one left focused by a click', () => {
  const on = (hit) => ({ code: 'Space', target: { closest: () => hit } });
  assert.equal(spaceForFocused(on({}), false), false, 'clicked: Space stays play / pause');
  assert.equal(spaceForFocused(on({}), true), true, 'a button in a dialog');
  docOn.keydown({ key: 'Tab' });
  assert.equal(spaceForFocused(on({}), false), true);
  assert.equal(spaceForFocused(on(null), false), false, 'the seek slider or the page: play / pause');
  assert.equal(spaceForFocused({ code: 'ArrowRight', target: { closest: () => ({}) } }, false), false);
  docOn.pointerdown({});
  assert.equal(spaceForFocused(on({}), false), false);
});
