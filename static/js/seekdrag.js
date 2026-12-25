// Dragging on a seek bar: the preview follows the finger, the seek goes out ONCE, on
// release. A seek can cost a reload (a stream still being built, a streamed mix) or a
// round trip to the receiver, so it must never be sent per move — and a plain tap is
// just a drag of no length, which is why the bar has no click handler of its own.

/** Where `x` falls on a bar, as a fraction 0–1. */
export function barFraction(rect, x) {
  return rect && rect.width > 0 ? Math.max(0, Math.min(1, (x - rect.left) / rect.width)) : 0;
}

/** Wire `bar`. `io`:
 *    blocked() → bool     this device may not seek now (it controls another one)
 *    duration() → s|0     the length the bar spans; without one there is nothing to seek
 *    key() → any          what is playing and where: a drag that outlives it is dropped,
 *                         its fraction belonged to another track
 *    preview(frac, dur)   show it while dragging; preview(null) puts the bar back
 *    seek(frac, dur)      the one seek of the gesture */
export function attachSeekDrag(bar, io) {
  let drag = null;   // { id, key, dur, frac }

  const at = (e) => barFraction(bar.getBoundingClientRect(), e.clientX);
  const mine = (e) => !!drag && e.pointerId === drag.id;
  const alive = () => !io.blocked() && io.key() === drag.key;
  function finish(commit) {
    const d = drag;
    const ok = commit && alive();
    drag = null;
    io.preview(null);
    if (ok) io.seek(d.frac, d.dur);
  }

  bar.addEventListener('pointerdown', (e) => {
    if (drag || e.button > 0 || e.isPrimary === false || io.blocked()) return;
    const dur = io.duration();
    if (!(dur > 0) || !isFinite(dur)) return;
    e.preventDefault();   // no text selection under a mouse drag
    drag = { id: e.pointerId, key: io.key(), dur, frac: at(e) };
    try { bar.setPointerCapture(e.pointerId); } catch {}
    io.preview(drag.frac, dur);
  });
  bar.addEventListener('pointermove', (e) => {
    if (!mine(e)) return;
    if (!alive()) { finish(false); return; }
    drag.frac = at(e);
    io.preview(drag.frac, drag.dur);
  });
  bar.addEventListener('pointerup', (e) => {
    if (!mine(e)) return;
    drag.frac = at(e);
    finish(true);
  });
  // A system gesture took the pointer over: nobody chose a position. (After a pointerup
  // lostpointercapture still comes, with the drag already over.)
  for (const t of ['pointercancel', 'lostpointercapture']) {
    bar.addEventListener(t, (e) => { if (mine(e)) finish(false); });
  }
}
