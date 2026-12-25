// Dragging on the full player's seek bar (static/js/seekdrag.js). Run by file path:
//   node --test tests/js/seek_drag.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachSeekDrag, barFraction } from '../../static/js/seekdrag.js';

/** A 200 px bar at x = 100 and what the drag did to it. */
function rig(over = {}) {
  const st = { dur: 100, key: 'a', blocked: false, seeks: [], shown: [], captured: [] };
  const on = {};
  const bar = {
    addEventListener: (t, f) => { on[t] = f; },
    getBoundingClientRect: () => ({ left: 100, width: 200 }),
    setPointerCapture: (id) => st.captured.push(id),
  };
  attachSeekDrag(bar, {
    blocked: () => st.blocked, duration: () => st.dur, key: () => st.key,
    preview: (f) => st.shown.push(f), seek: (f, d) => st.seeks.push([f, d]), ...over,
  });
  const ev = (type, x, extra = {}) => on[type]({ clientX: x, pointerId: 1, button: 0, isPrimary: true, preventDefault() {}, ...extra });
  return { st, ev };
}

test('a point on the bar is a fraction of it, clamped', () => {
  const r = { left: 100, width: 200 };
  assert.equal(barFraction(r, 150), 0.25);
  assert.equal(barFraction(r, 20), 0);
  assert.equal(barFraction(r, 900), 1);
  assert.equal(barFraction({ left: 0, width: 0 }, 5), 0, 'a hidden bar');
});

test('a drag previews every move and seeks once, where it ends', () => {
  const { st, ev } = rig();
  ev('pointerdown', 140); ev('pointermove', 180); ev('pointermove', 220);
  assert.deepEqual(st.seeks, [], 'nothing is sought while the finger is down');
  assert.deepEqual(st.shown, [0.2, 0.4, 0.6]);
  ev('pointerup', 240); ev('lostpointercapture', 240);
  assert.deepEqual(st.seeks, [[0.7, 100]]);
  assert.equal(st.shown.at(-1), null, 'the bar is handed back');
  assert.deepEqual(st.captured, [1]);
});

test('a tap is one seek', () => {
  const { st, ev } = rig();
  ev('pointerdown', 200); ev('pointerup', 200); ev('lostpointercapture', 200);
  assert.deepEqual(st.seeks, [[0.5, 100]]);
});

test('a cancelled pointer seeks nothing', () => {
  for (const how of ['pointercancel', 'lostpointercapture']) {
    const { st, ev } = rig();
    ev('pointerdown', 140); ev(how, 180); ev('pointerup', 180);
    assert.deepEqual(st.seeks, [], how);
    assert.equal(st.shown.at(-1), null, how);
  }
});

test('a second finger neither takes over nor ends the drag', () => {
  const { st, ev } = rig();
  ev('pointerdown', 140);
  ev('pointerdown', 280, { pointerId: 2, isPrimary: false });
  ev('pointermove', 280, { pointerId: 2 }); ev('pointerup', 280, { pointerId: 2 });
  assert.deepEqual(st.seeks, []);
  ev('pointerup', 160);
  assert.deepEqual(st.seeks, [[0.3, 100]]);
});

test('the track changing under the finger drops the drag', () => {
  const { st, ev } = rig();
  ev('pointerdown', 140); st.key = 'b'; ev('pointerup', 200);
  assert.deepEqual(st.seeks, []);
  assert.equal(st.shown.at(-1), null);
});

test('no drag under remote control, without a length, or with another mouse button', () => {
  const a = rig(); a.st.blocked = true; a.ev('pointerdown', 140); a.ev('pointerup', 140);
  const b = rig(); b.st.dur = 0; b.ev('pointerdown', 140); b.ev('pointerup', 140);
  const c = rig(); c.st.dur = Infinity; c.ev('pointerdown', 140); c.ev('pointerup', 140);
  const d = rig(); d.ev('pointerdown', 140, { button: 2 }); d.ev('pointerup', 140, { button: 2 });
  for (const r of [a, b, c, d]) { assert.deepEqual(r.st.seeks, []); assert.deepEqual(r.st.shown, []); }
  const e = rig(); e.ev('pointerdown', 140); e.st.blocked = true; e.ev('pointerup', 140);
  assert.deepEqual(e.st.seeks, [], 'remote control taken over mid-drag');
});
