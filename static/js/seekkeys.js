// Seeking with the arrow keys, shared by both engines and the remote controller.
//
// ← / → move the playhead SEEK_STEP_S; held down, the key repeat carries on. Shift + ← / →
// is the previous / next track (what the bare arrows used to do).
//
// "Fast" has two halves. The bar moves on every press, before anything is sought, and the
// first press is sought at once. And a held key never turns into thirty seeks a second: a
// cheap seek (a blob, a file with Range) then goes out at most every SEEK_SETTLE_MS; one
// that costs a reload or a round trip (a stream served while it is built, a streamed mix,
// the DLNA receiver, a remote target) once more, SEEK_SETTLE_MS after the last press.
// Presses in a row add up from the TARGET, not from the element's clock — that clock
// still shows the old position until a slow seek lands.

export const SEEK_STEP_S = 5;
export const SEEK_SETTLE_MS = 200;
// After a slow seek went out, its target stands in for the position this long: a reload
// or a receiver reports the new position only when it gets there.
export const SEEK_STICKY_MS = 3000;

/** Where a press from `base` by `delta` lands, or null when there is nowhere to go.
 *  Never before 0, never closer than 1 s to the end (DJ mode mixes from there; the
 *  classic engine moves on), never forward on a track of unknown length. */
export function seekTarget(base, delta, dur) {
  const from = base >= 0 && isFinite(base) ? base : 0;
  const known = dur > 0 && isFinite(dur);
  if (delta > 0 && !known) return null;
  let t = Math.max(0, from + delta);
  if (known) t = Math.min(t, Math.max(0, dur - 1));
  return Math.abs(t - from) < 0.01 ? null : t;
}

/** What an arrow press asks for: `{ seek: ±SEEK_STEP_S }`, `{ track: 'next'|'prev' }`,
 *  or null — not an arrow, a browser/OS shortcut (Alt+← is Back), already handled by a
 *  widget, or a dialog on top (it owns the keys; the clip editor seeks its own set with
 *  the same arrows). */
export function arrowIntent(e, dialogOpen) {
  const dir = e && e.code === 'ArrowRight' ? 1 : e && e.code === 'ArrowLeft' ? -1 : 0;
  // defaultPrevented: a widget with its own arrows (the energy-direction radio group) used them.
  if (!dir || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || dialogOpen) return null;
  if (e.shiftKey) return { track: dir > 0 ? 'next' : 'prev' };
  return { seek: dir * SEEK_STEP_S };
}

// Did the keyboard bring the focus where it is? A button keeps the focus after a mouse
// click, and Space then means play / pause, as it always has here — not that button again.
let _tabbed = false;
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('keydown', (e) => { if (e.key === 'Tab') _tabbed = true; }, true);
  document.addEventListener('pointerdown', () => { _tabbed = false; }, true);
}

/** Space on a button reached with Tab, or on one in a dialog, presses that button; the
 *  engines used to take it as play / pause, so no button worked with Space. */
export function spaceForFocused(e, dialogOpen) {
  if (!e || e.code !== 'Space' || !(_tabbed || dialogOpen)) return false;
  const el = e.target;
  return !!(el && el.closest && el.closest('button, summary, [role="button"]'));
}

/** The `remote:cmd` a key sends while this device controls another, or null. */
export function remoteKeyCommand(e, dialogOpen) {
  const a = arrowIntent(e, dialogOpen);
  if (a) return a.track ? { action: a.track } : { action: 'seek_rel', value: a.seek };
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') return null;
  return { Space: { action: 'toggle' },
    ArrowUp: { action: 'volume_step', value: 0.05 }, ArrowDown: { action: 'volume_step', value: -0.05 } }[e.code] || null;
}

/** A press handler around one seek target. `io`:
 *    position() → s      where the playhead is now (a reload's target counts)
 *    clock() → s         the element's own clock (optional, default position): a slow
 *                        seek has landed when THIS reaches its target
 *    duration() → s|0    the length the bar spans
 *    cheap() → bool      may this seek go out at once (default true)
 *    seek(t)             perform it
 *    paint(t, dur)       show it (optional)
 *    track() → any       what is playing (optional): a target waiting for a track that
 *                        is no longer playing is dropped, never sought in the next one
 *  `nudge(delta)` returns the target it chose, or null. */
export function createSeekNudger(io) {
  const setT = io.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = io.clearTimeout || ((h) => clearTimeout(h));
  const now = io.now || (() => Date.now());
  let timer = null;      // the settle window is open while this is set
  let pending = null;    // a target waiting for the window to close
  let lastSent = -Infinity;
  let sticky = null;     // { t, at, landed }: the last slow seek, until the position catches up
  let owner;             // io.track() of the pending / sticky target
  let known = { track: undefined, dur: 0 };   // a reload forgets the length for a moment
  const track = () => (io.track ? io.track() : null);

  function send(t, slow) {
    pending = null;
    lastSent = now();
    sticky = slow ? { t, at: lastSent, landed: false } : null;
    io.seek(t);
  }
  function settle() {
    timer = null;
    if (pending === null) return;
    if (track() !== owner) { pending = null; return; }
    send(pending, !(io.cheap ? io.cheap() : true));
  }
  /** The slow seek's target while the element has not got there yet, else null. */
  function waiting() {
    if (!sticky || sticky.landed) return null;
    if (track() !== owner || now() - sticky.at >= SEEK_STICKY_MS) { sticky = null; return null; }
    if (Math.abs((io.clock ? io.clock() : io.position()) - sticky.t) <= 1.5) { sticky.landed = true; return null; }
    return sticky.t;
  }
  function base() {
    if (track() !== owner) { pending = null; sticky = null; }
    if (pending !== null) return pending;
    const w = waiting();
    return w !== null ? w : io.position();
  }
  return {
    nudge(delta) {
      const tr = track();
      let dur = io.duration() || 0;
      if (dur > 0 && isFinite(dur)) known = { track: tr, dur };
      else if (known.track === tr) dur = known.dur;
      const t = seekTarget(base(), delta, dur);
      if (t === null) return null;
      owner = track();
      if (io.paint) io.paint(t, dur);
      const cheap = io.cheap ? io.cheap() : true;
      if (timer === null && now() - lastSent >= SEEK_SETTLE_MS) {   // a first press goes out at once
        send(t, !cheap);
        timer = setT(settle, SEEK_SETTLE_MS);
        return t;
      }
      pending = t;
      if (!cheap && timer !== null) { clearT(timer); timer = null; }   // slow: wait for the LAST press
      if (timer === null) timer = setT(settle, SEEK_SETTLE_MS);
      return t;
    },
    /** What the bar should show instead of the element's clock, or null: the target of
     *  presses not sought yet, or of a slow seek still on its way. Without it the
     *  element's timeupdate painted the old position between the presses of a held key. */
    display() {
      if (track() !== owner) return null;
      return pending !== null ? pending : waiting();
    },
    /** The seek that went out was refused: its target is not coming. */
    refused() { sticky = null; },
    /** Forget a waiting target (the track changed under it). */
    cancel() { if (timer !== null) clearT(timer); timer = null; pending = null; sticky = null; },
  };
}

/** Paint `cur` of `dur` on the player bar and the full player, the way timeupdate does. */
export function paintPosition(cur, dur, fmtTime) {
  if (typeof document === 'undefined' || !(dur > 0)) return;
  const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
  const set = (id, f) => { const el = document.getElementById(id); if (el) f(el); };
  set('playerProgressFill', (el) => { el.style.width = pct + '%'; });
  set('playerTimeCurrent', (el) => { el.textContent = fmtTime(cur); });
  set('playerBar', (el) => { if (el.style && el.style.setProperty) el.style.setProperty('--player-progress', pct + '%'); });
  set('fpProgressFill', (el) => { el.style.width = pct + '%'; });
  set('fpTimeCurrent', (el) => { el.textContent = fmtTime(cur); });
}

/** A track that waits for Play (a restored queue): its length and where Play will take it
 *  up. Only painted — the element is given nothing before the press. */
export function paintStart(pos, dur, fmtTime) {
  if (typeof document === 'undefined' || !(dur > 0)) return;
  for (const id of ['playerTimeTotal', 'fpTimeTotal']) {
    const el = document.getElementById(id);
    if (el) el.textContent = fmtTime(dur);
  }
  paintPosition(Math.min(pos > 0 ? pos : 0, dur), dur, fmtTime);
}
