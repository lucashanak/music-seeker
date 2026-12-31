// queue.js — Queue panel rendering (renderQueue), small player queue panel

import { mirrorIndex } from './deskpool.js';
import { matchRows, orderAfterMove } from './plorder.js';
import { store } from './store.js';
import { nextInTail, limited, isLocal, playable } from './offlinestate.js';
import { $, $$, esc, historyBack, showToast, showInputModal, showConfirmModal, rememberFocus, returnFocus, trackLength, fmtTotal } from './utils.js';
import { getCachedBpm, isBpmUnavailable, energyBadgeFor, displayBpm, getDjData, hydrateBpmByName } from './bpm.js';
import { attachContextMenu, wasLongPress, makeKebabButton } from './contextmenu.js';
import { makeHeartButton } from './likes.js';
import { getPlayerModule } from './player_active.js';
import { decorateQueueRows } from './cuemini.js';
import { shouldAsk, askSkip, askClear } from './partylock.js';

// Forward references set during init to avoid circular imports
let loadAndPlay, hidePlayerBar, saveQueueDebounced;
let _audioRef = null;
let _audioGetter = null;
// Shown instead of a tempo number when the server said the track has no audio to
// analyse. DJ mode cannot beat-match such a track and Smart Queue cannot pick it.
const NOBPM_TITLE = 'No tempo data: the server found no audio file or library entry for it, so DJ mode and Smart Queue cannot use it';
function _noBpmBadgeHtml() {
  return `<span class="qi-bpm qi-nobpm" style="opacity:.6" title="${NOBPM_TITLE}">no BPM</span>`;
}

function audio() { return _audioGetter ? _audioGetter() : _audioRef; }

// ── Remote control: the queue on screen is the TARGET's ─────────────────────
// While this device controls another one (store.remoteTarget), store.playerQueue
// is only a scratch list the transfer is built from. The panel draws the target's
// saved queue (store.remoteQueue, fetched by remote.js) with the target's reported
// position, and every edit goes to the target as a queue_op command: the target
// changes its own queue with its own functions and mirrors to Navidrome once.
// Nothing here may touch the local queue or Navidrome under remote control.
function _norm(s) { return String(s || '').normalize('NFC').trim().toLowerCase(); }
function _sameTrack(a, b) {
  return !!a && !!b && _norm(a.name) === _norm(b.name) && _norm(a.artist) === _norm(b.artist);
}

function _remoteDev() {
  return store.remoteTarget ? ((store.remoteDevices || {})[store.remoteTarget] || null) : null;
}

/** Display name of the device being controlled. */
export function remoteDeviceName() {
  const d = _remoteDev();
  return (d && d.name) || 'the other device';
}

// The target's current row. Its reported index is live but the fetched queue can
// lag behind it (and an optimistic edit below shifts rows before the next report),
// so the index counts only when the row there IS the reported track; otherwise the
// nearest row holding that track wins, and none is marked if the target plays
// something that is not in this queue.
function _remoteCurrent(queue, dev, rq) {
  const n = queue.length;
  let i = dev && Number.isInteger(dev.index) ? dev.index
    : (rq && Number.isInteger(rq.current_index) ? rq.current_index : -1);
  const t = dev && dev.track;
  if (!t) return (i >= 0 && i < n) ? i : -1;
  if (i >= 0 && i < n && _sameTrack(queue[i], t)) return i;
  let best = -1;
  for (let k = 0; k < n; k++) {
    if (_sameTrack(queue[k], t) && (best < 0 || Math.abs(k - i) < Math.abs(best - i))) best = k;
  }
  return best;
}

// Same drawing rule as playOrder(), over positions: played, current, tail, then any
// row the saved order does not name.
function _remoteOrder(n, cur, shuffle, so) {
  const order = [];
  if (!shuffle || n < 2 || !so) {
    for (let i = 0; i < n; i++) order.push(i);
    return order;
  }
  const taken = new Set();
  const take = (i) => { if (Number.isInteger(i) && i >= 0 && i < n && !taken.has(i)) { taken.add(i); order.push(i); } };
  (Array.isArray(so.played) ? so.played : []).forEach(take);
  take(cur);
  (Array.isArray(so.tail) ? so.tail : []).forEach(take);
  for (let i = 0; i < n; i++) take(i);
  return order;
}

function _remoteView() {
  const dev = _remoteDev();
  const rq = store.remoteQueue || null;
  const name = remoteDeviceName();
  const queue = rq && Array.isArray(rq.queue) ? rq.queue : null;
  if (!queue) return { dev, rq, name, queue: null, cur: -1, order: [], shuffle: false };
  const shuffle = dev && typeof dev.shuffle === 'boolean' ? dev.shuffle : !!rq.shuffle_order;
  const cur = _remoteCurrent(queue, dev, rq);
  return { dev, rq, name, queue, cur, shuffle, order: _remoteOrder(queue.length, cur, shuffle, rq.shuffle_order) };
}

/** The queue item a row index names, in whichever queue the panel draws. */
function _queueItemAt(idx) {
  if (store.remoteTarget) {
    const v = _remoteView();
    return (v.queue && v.queue[idx]) || null;
  }
  return store.playerQueue[idx] || null;
}

// Show the edit at once: the target saves, reports a new queue_rev and remote.js
// fetches its queue again, which replaces this guess. Positions in the saved
// shuffle order follow the rows they named. Never mutates remote.js's object.
function _optimistic(op) {
  const rq = store.remoteQueue;
  if (!rq || !Array.isArray(rq.queue)) return;
  const v = _remoteView();
  const q = rq.queue.slice();
  const pos = q.map((_, i) => i);          // old position of each row, edited alongside q
  let front = [];                          // rows the target moves to the front of a shuffle tail
  switch (op.op) {
    case 'remove': {
      if (!(op.index >= 0 && op.index < q.length)) return;
      q.splice(op.index, 1); pos.splice(op.index, 1);
      break;
    }
    case 'move': {
      if (!(op.from >= 0 && op.from < q.length && op.to >= 0 && op.to < q.length)) return;
      const [it] = q.splice(op.from, 1); const [p] = pos.splice(op.from, 1);
      q.splice(op.to, 0, it); pos.splice(op.to, 0, p);
      break;
    }
    case 'move_next': {
      if (!(op.index >= 0 && op.index < q.length) || op.index === v.cur) return;
      const [it] = q.splice(op.index, 1); const [p] = pos.splice(op.index, 1);
      const dest = (v.cur >= 0 ? (op.index < v.cur ? v.cur - 1 : v.cur) : -1) + 1;
      q.splice(dest, 0, it); pos.splice(dest, 0, p);
      front = [p];
      break;
    }
    case 'insert_next': {
      const items = Array.isArray(op.items) ? op.items : [];
      if (!items.length) return;
      const dest = v.cur + 1;
      q.splice(dest, 0, ...items); pos.splice(dest, 0, ...items.map(() => -1));
      break;
    }
    case 'clear':
      store.remoteQueue = { ...rq, queue: [], shuffle_order: null };
      renderQueue();
      return;
    default:
      return;
  }
  let so = rq.shuffle_order || null;
  if (so) {
    const now = new Map();
    pos.forEach((old, i) => { if (old >= 0) now.set(old, i); });
    const map = (list) => (Array.isArray(list) ? list : []).map(i => now.get(i)).filter(i => i != null);
    let played = map(so.played);
    let tail = map(so.tail);
    if (op.op === 'insert_next') {
      const fresh = []; pos.forEach((old, i) => { if (old < 0) fresh.push(i); });
      tail = fresh.concat(tail);
    } else if (front.length) {
      const f = front.map(i => now.get(i)).filter(i => i != null);
      played = played.filter(i => !f.includes(i));
      tail = f.concat(tail.filter(i => !f.includes(i)));
    }
    so = { played, tail };
  }
  store.remoteQueue = { ...rq, queue: q, shuffle_order: so };
  renderQueue();
}

/** Send a queue edit to the device being controlled (remote.js forwards it). */
export function sendQueueOp(op) {
  if (!store.remoteTarget || !op) return;
  document.dispatchEvent(new CustomEvent('remote:cmd', { detail: { action: 'queue_op', value: op } }));
  try { _optimistic(op); } catch (e) { console.warn('queue: optimistic remote edit failed', e); }
}

/** `it`: the row as the caller drew it (its place may be a moment old). Party lock: a jump,
 *  or removing the playing row, asks first. */
export async function remoteRowOp(op, idx, it = _queueItemAt(idx)) {
  if (!it) return;
  if ((op === 'jump' || op === 'remove') && shouldAsk()) {
    const current = () => { const v = _remoteView(); return v.queue ? v.cur : (v.dev?.index ?? -1); };
    const playing = idx === current();
    if (op === 'jump' || playing) {
      if (!(await askSkip({ title: it.name || '', okLabel: op === 'jump' ? 'Play now' : 'Remove' }))) return;
      // The target's queue may have moved on under the question.
      const q = _remoteView().queue;
      if (q) idx = _nearestRow(q, idx, it);
      if (idx < 0 || (op === 'jump' && !playing && idx === current())) return;
    }
  }
  sendQueueOp({ op, index: idx, name: it.name || '', artist: it.artist || '' });
}

/** Row actions on the target's queue, by row index (the contextmenu uses these). */
export function remoteJump(idx) { return remoteRowOp('jump', idx); }
export function remoteMoveNext(idx) { return remoteRowOp('move_next', idx); }
export function remoteRemove(idx) { return remoteRowOp('remove', idx); }

// ── Shuffle order ───────────────────────────────────────────────────────────
// Shuffle plays a PERMUTATION of the queue, so the panel has to draw that
// permutation: otherwise the "up next" row names a track the engine will never
// pick, which is what the audit measured (row 2 said "Get Lucky", the engine
// played "Solar Sailer").
//
// Two pieces of state: the tracks already played (Previous pops that stack) and
// the still-unplayed tail in the order it will be played. Both hold the queue's
// ITEMS, not their positions. Positions shift under every content change — a row
// removed with ✕, a row dragged, "Play next" from a kebab — and an order kept over
// positions then names other tracks without noticing. Recomputing on a LENGTH
// change alone was worse still: one ✕ re-dealt the whole tail, so 49 of 50 rows
// changed place, while a drag changed no length at all and left the order stale.
//
// The order NEVER touches data-qi. That attribute stays the index into
// store.playerQueue because the row's ✕ sends it to the server as a position in
// the user's Navidrome playlist — a permuted value would delete another track.
let _shufPlayed = [];
let _shufTail = [];

function _shuffleInPlace(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Reconcile with the queue as it stands now: tracks that left are dropped, tracks
// that arrived are dealt into the tail, everything else keeps the place it had.
function _syncShuffleOrder() {
  const q = store.playerQueue;
  const present = new Set(q);
  const seen = new Set();
  const keep = (list) => list.filter((it) => {
    if (!present.has(it) || seen.has(it)) return false;
    seen.add(it);
    return true;
  });
  _shufPlayed = keep(_shufPlayed);
  const cur = store.playerIndex >= 0 ? q[store.playerIndex] : null;
  if (cur) seen.add(cur);
  _shufTail = keep(_shufTail);
  const fresh = [];
  for (const it of q) if (!seen.has(it)) { seen.add(it); fresh.push(it); }
  if (fresh.length) _shufTail = _shufTail.concat(_shuffleInPlace(fresh));
}

/** Where `item` stands in the shuffle order, for an Undo that puts it back there. The
 *  tail is consumed from its head while the toast is up, so there the rows after the
 *  item say where it was; the played stack only grows at its end. */
function _shufflePlace(item) {
  if (!store.shuffleEnabled) return null;
  _syncShuffleOrder();
  const played = _shufPlayed.indexOf(item);
  if (played >= 0) return { played };
  const t = _shufTail.indexOf(item);
  return t < 0 ? null : { after: _shufTail.slice(t + 1) };
}
function _restoreShufflePlace(item, place) {
  if (!store.shuffleEnabled || !place) return;   // _syncShuffleOrder deals it in
  if (place.played != null) { _shufPlayed.splice(place.played, 0, item); return; }
  const next = place.after.find((it) => _shufTail.includes(it));
  // None of them left to play: it was last, or everything after it has been played.
  _shufTail.splice(next ? _shufTail.indexOf(next) : _shufTail.length, 0, item);
}

/** A jump that did not go through shuffleNext() (the DJ desk binding or mixing in a
 *  track by hand): the track left behind joins the played stack and the one jumped to
 *  leaves the tail — otherwise the left track is dealt in again as unplayed and comes
 *  round a second time, and Previous skips it. Call BEFORE store.playerIndex changes. */
export function noteShuffleJump(fromItem, toItem) {
  if (!store.shuffleEnabled) return null;
  _syncShuffleOrder();
  let pushed = false, spliced = false;
  if (fromItem && _shufPlayed[_shufPlayed.length - 1] !== fromItem) { _shufPlayed.push(fromItem); pushed = true; }
  const at = _shufTail.indexOf(toItem);
  if (at >= 0) { _shufTail.splice(at, 1); spliced = true; }
  return { pushed, spliced, at };
}
/** Undo of noteShuffleJump (a hand mix taken back) — only what that jump changed. */
export function undoShuffleJump(backItem, leftItem, note = null) {
  if (!store.shuffleEnabled) return;
  const n = note || { pushed: true, spliced: true };
  if (n.pushed && _shufPlayed[_shufPlayed.length - 1] === backItem) _shufPlayed.pop();
  // Back to the place it had in the order, not to the head (that would make it play next).
  if (n.spliced && leftItem && !_shufTail.includes(leftItem)) {
    _shufTail.splice(Math.min(Number.isInteger(n.at) ? n.at : 0, _shufTail.length), 0, leftItem);
  }
}

function _idx(item) {
  const i = store.playerQueue.indexOf(item);
  return i >= 0 ? i : null;
}

/** Next index in the shuffle order, or null when it is exhausted. */
export function shuffleNext() {
  _syncShuffleOrder();
  const cur = store.playerIndex >= 0 ? store.playerQueue[store.playerIndex] : null;
  if (cur && _shufPlayed[_shufPlayed.length - 1] !== cur) _shufPlayed.push(cur);
  const at = nextInTail(_shufTail);   // without a connection: the first one that can play
  return at < 0 ? null : _idx(_shufTail.splice(at, 1)[0]);
}

/** The index shuffleNext() would return, WITHOUT consuming it — null when the order is
 *  exhausted. The DJ engine prefetches and pre-analyzes this track; before it existed
 *  the engine warmed queue[index + 1], which under shuffle is never the track played. */
export function peekShuffleNext() {
  _syncShuffleOrder();
  const at = nextInTail(_shufTail);
  return at < 0 ? null : _idx(_shufTail[at]);
}

/** Previous index from the play history, or null when there is none. */
export function shufflePrev() {
  _syncShuffleOrder();
  let at = _shufPlayed.length - 1;
  if (limited()) {                        // without a connection: the last one that can play
    while (at >= 0 && !playable(_shufPlayed[at])) at--;
    if (at < 0 && !isLocal()) at = _shufPlayed.length - 1;
  }
  if (at < 0) return null;
  const [prev, ...passed] = _shufPlayed.splice(at);
  const cur = store.playerIndex >= 0 ? store.playerQueue[store.playerIndex] : null;
  if (cur) passed.push(cur);
  _shufTail.unshift(...passed);           // forward again goes the same way
  return _idx(prev);
}

/** "Play next" under shuffle: these queue items go to the FRONT of the unplayed
 *  order (out of the played part if they were there). Without it the order kept
 *  a moved row where it was and dealt a new one somewhere into the tail, so
 *  "Play next" did not play next with shuffle on. No-op when shuffle is off. */
export function shufflePlayNext(items) {
  if (!store.shuffleEnabled || !items || !items.length) return;
  _syncShuffleOrder();
  const cur = store.playerIndex >= 0 ? store.playerQueue[store.playerIndex] : null;
  const set = new Set(items);
  _shufPlayed = _shufPlayed.filter((it) => !set.has(it));
  _shufTail = _shufTail.filter((it) => !set.has(it));
  _shufTail.unshift(...items.filter((it) => it !== cur && store.playerQueue.includes(it)));
}

/** The server's cast follower moved on to queue[idx] by itself (cast.js adoptTrack):
 *  book it as if shuffleNext() had returned it — the current track goes to the played
 *  history, idx leaves the tail. Call BEFORE store.playerIndex is set to idx. */
export function adoptShuffleIndex(idx) {
  const q = store.playerQueue;
  const it = q[idx];
  if (!it) return;
  _syncShuffleOrder();
  const cur = store.playerIndex >= 0 ? q[store.playerIndex] : null;
  _shufTail = _shufTail.filter((x) => x !== it);
  _shufPlayed = _shufPlayed.filter((x) => x !== it);
  if (cur && cur !== it && _shufPlayed[_shufPlayed.length - 1] !== cur) _shufPlayed.push(cur);
}

/** Drop the order — on toggle, and when a finished one has to start over. */
export function resetShuffleOrder() {
  _shufPlayed = [];
  _shufTail = [];
}

// The order has to outlive the page, or every restart deals a brand-new
// permutation: the panel shows a different running order than the one the user
// was listening to, and tracks already played come round again. It travels with
// the queue in the SAME save, as positions into that queue — two separate
// stores (the queue on the server, the order in localStorage) would drift apart
// the moment one write lands and the other does not.
export function serializeShuffleOrder() {
  if (!store.shuffleEnabled || !store.playerQueue.length) return null;
  // Deal anything still unplaced before writing, so what is saved is the order in
  // full — not a half of one that a restart would have to complete at random.
  _syncShuffleOrder();
  const pos = (list) => list.map(_idx).filter((i) => i != null);
  return { played: pos(_shufPlayed), tail: pos(_shufTail) };
}

// Positions are only meaningful against the queue they were saved with, so the
// caller restores the queue FIRST. Anything out of range, repeated or missing is
// dropped here; _syncShuffleOrder then deals whatever is left over.
export function restoreShuffleOrder(data) {
  _shufPlayed = [];
  _shufTail = [];
  if (!data) return;
  const q = store.playerQueue;
  const seen = new Set();
  const pick = (list) => (Array.isArray(list) ? list : []).reduce((out, i) => {
    if (Number.isInteger(i) && i >= 0 && i < q.length && !seen.has(i)) {
      seen.add(i);
      out.push(q[i]);
    }
    return out;
  }, []);
  _shufPlayed = pick(data.played);
  _shufTail = pick(data.tail);
}

/** Queue indices in the order they will actually be played. */
export function playOrder() {
  const n = store.playerQueue.length;
  const order = [];
  if (!store.shuffleEnabled || n < 2) {
    for (let i = 0; i < n; i++) order.push(i);
    return order;
  }
  _syncShuffleOrder();
  const taken = new Set();
  const take = (i) => { if (i != null && i >= 0 && i < n && !taken.has(i)) { taken.add(i); order.push(i); } };
  _shufPlayed.forEach((it) => take(_idx(it)));
  take(store.playerIndex);
  _shufTail.forEach((it) => take(_idx(it)));
  // Safety net: the panel must draw every row exactly once, whatever the state
  // above says — a queue holding the same object twice would otherwise lose a row.
  for (let i = 0; i < n; i++) take(i);
  return order;
}

// ── Autoplay tail ───────────────────────────────────────────────────────────
// Tracks the recommender appends once the queue runs dry. Remembered by object
// identity, not by position: upnext.playTracks REPLACES store.playerQueue with a
// fresh array, and an index remembered across that would point into a queue the
// user has since started over.
let _autoFirst = null;

/** Index of the first automatically appended track, or -1. */
export function autoplayStart() {
  if (!_autoFirst) return -1;
  return store.playerQueue.indexOf(_autoFirst);
}

export function markAutoplayStart(item) {
  if (autoplayStart() < 0) _autoFirst = item;
}

export function setAutoplayStartIndex(i) {
  _autoFirst = (i >= 0 && i < store.playerQueue.length) ? store.playerQueue[i] : null;
}

/** Autoplay rows that arrive from outside the engine's own append — the cast follower
 *  put them into the saved queue while this page slept. push, never a new array
 *  (search.js tests the array's identity); the first one becomes the "Autoplay"
 *  divider unless a tail is already marked. */
export function appendAutoplayRows(items, at = null, { divider = true } = {}) {
  const rows = (items || []).filter(Boolean);
  if (!rows.length) return 0;
  const q = store.playerQueue;
  if (!divider && !(Number.isInteger(at) && at >= 0 && at < q.length)) {
    // Radio rows (the follower refilled a radio queue): ordinary rows of that queue.
    for (const it of rows) q.push(it);
    return rows.length;
  }
  if (Number.isInteger(at) && at >= 0 && at < q.length) {
    // Rows queued by the user sit after the row that just played and the server never
    // saw them: the pick goes in BEFORE them (in place — same array), or they would be
    // left above the current row and never play. No divider: what follows is not autoplay.
    q.splice(at, 0, ...rows);
    return rows.length;
  }
  markAutoplayStart(rows[0]);
  for (const it of rows) q.push(it);
  return rows.length;
}

/** Keep the autoplay tail at `max` rows by dropping its oldest ones — never the
 *  current row or anything after it. Moves store.playerIndex along. Returns how many
 *  rows went. */
export function capAutoplayTail(max) {
  const start = autoplayStart();
  if (start < 0) return 0;
  const over = Math.min(store.playerQueue.length - start - max, store.playerIndex - start);
  if (!(over > 0)) return 0;
  store.playerQueue.splice(start, over);
  store.playerIndex -= over;
  setAutoplayStartIndex(start);
  return over;
}

// ── A track added to the playlist this queue plays ─────────────────────────
// Navidrome appends it at the END of the playlist. In the queue that end is the
// row above the "Autoplay" divider, not the bottom of the panel — so a pick from
// the autoplay tail that the user liked enough to add stayed under the divider,
// and the queue no longer said what the playlist holds. (The ✕ and "Remove from
// playlist" send queue positions to the server, so the two must agree row for row.)
//
// Take the snapshot BEFORE the add: it says whether the queue's playlist part IS
// that playlist, song for song. `playlistMode` alone does not — Liked Songs, a
// card's play and Shuffle All leave it set while playing something else, and a
// row slipped into such a queue would be a track the user never queued.
// Resolves to a function to call once the server took the add, or to null.
export async function snapshotPlayingPlaylist(playlistId) {
  const mode = store.playlistMode;
  if (store.remoteTarget || !mode || String(mode.id) !== String(playlistId)) return null;
  const q = store.playerQueue;
  if (!Array.isArray(q)) return null;
  const end = _playlistEnd();
  let tracks;
  try {
    const { apiJson } = await import('./api.js');
    const pl = await apiJson(`/api/library/playlist/${encodeURIComponent(playlistId)}`);
    tracks = (pl && pl.tracks) || [];
  } catch { return null; }
  if (store.playerQueue !== q || _playlistEnd() !== end) return null;
  // Row for row, in order. A row placed here earlier may still be on its way in
  // (a track nobody owns is downloaded first) — it is skipped while the server
  // does not list it yet, and once it does it is matched by title and artist:
  // its id in the queue is the provider's, not the one Navidrome gave the file.
  let j = 0;
  for (let i = 0; i < end; i++) {
    const row = q[i];
    if (j < tracks.length && _sameSong(row, tracks[j])) { j++; continue; }
    if (row && (_placed.has(row) || row.desk)) continue;
    // A playlist row the user took out of the queue only (the row's ✕).
    while (j < tracks.length && _takenOut(playlistId, tracks[j]) && !_sameSong(row, tracks[j])) j++;
    if (j < tracks.length && _sameSong(row, tracks[j])) { j++; continue; }
    return null;
  }
  while (j < tracks.length && _takenOut(playlistId, tracks[j])) j++;
  if (j !== tracks.length) return null;
  return (item) => {
    // The queue may have been replaced while the add was on its way.
    if (store.playerQueue !== q || _playlistEnd() !== end) return false;
    if (!store.playlistMode || String(store.playlistMode.id) !== String(playlistId)) return false;
    placeAddedInPlaylist(item);
    return true;
  };
}

// Rows taken out of the queue but not out of the named playlist behind it: the queue is
// still that playlist, minus these.
let _out = { id: null, q: null, rows: [] };   // of the queue array `q` only
function _noteTakenOut(row) {
  const id = store.playlistMode && store.playlistMode.id;
  if (!id || !row || row.desk || _activeTempId()) return;
  if (_out.id !== String(id) || _out.q !== store.playerQueue) _out = { id: String(id), q: store.playerQueue, rows: [] };
  _out.rows.push(row);
}
const _takenOut = (id, t) => _out.id === String(id) && _out.q === store.playerQueue && _out.rows.some((r) => _sameSong(r, t));

// Rows this page put into the playlist part itself (see placeAddedInPlaylist).
const _placed = new WeakSet();

const _songKey = (t) => `${String(t.name || '').normalize('NFC').trim().toLowerCase()}|${String(t.artist || '').normalize('NFC').trim().toLowerCase()}`;
function _sameSong(row, t) {
  if (!row || !t) return false;
  if (row.id && t.id && String(row.id) === String(t.id)) return true;
  return _songKey(row) === _songKey(t);
}

function _playlistEnd() {
  const a = autoplayStart();
  return a >= 0 ? a : store.playerQueue.length;
}

/** Put `item` where the server just put it: as the playlist's last row. Only after a
 *  real add — a track the playlist already held answers `status: "exists"`, the server
 *  wrote nothing, and a row here would be one the playlist does not have. */
export function placeAddedInPlaylist(item) {
  if (!item) return;
  const q = store.playerQueue;
  const end = _playlistEnd();
  const r = q.indexOf(item);
  if (r >= end && end < q.length && store.playerIndex < end) {
    // An autoplay row still to come while the playlist is still playing: it MOVES
    // up. It now plays as the playlist's last track, and once, not twice.
    q.splice(r, 1);
    clearDeskMarks([item]);
    q.splice(end, 0, item);
    _placed.add(item);
  } else {
    // Anything else gets a row of its own. Above all the track playing right now:
    // moving it up would put the autoplay tracks already heard after it, and they
    // would play again. Its playlist row lands behind the playing one instead, so
    // nothing in what plays next changes.
    const row = { ...item };
    clearDeskMarks([row]);
    q.splice(end, 0, row);
    _placed.add(row);
    if (store.playerIndex >= end) store.playerIndex++;
    // Under shuffle, position means nothing: a copy of a track already in the
    // running order would be dealt in and come round a second time.
    if (store.shuffleEnabled && r >= 0) _shufPlayed.push(row);
  }
  if (end + 1 < q.length) setAutoplayStartIndex(end + 1);
  else _autoFirst = null;
  renderQueue();
  if (saveQueueDebounced) saveQueueDebounced();
}

/** These rows are in the playlist now: they are no longer the desk's queue-only rows. */
export function clearDeskMarks(rows) {
  for (const t of rows) if (t) { delete t.desk; delete t.smartAdded; }
}

/** The index "remove from playlist" sends for queue row `idx`; null when the row is the
 *  desk's own and therefore not in the playlist at all. */
export function playlistIndex(idx) {
  return store.playerQueue[idx]?.desk ? null : mirrorIndex(store.playerQueue, idx);
}

// ── A drag in the queue, written to the named playlist behind it ──
// One drag moves one row there, by song id (plorder.js). The server applies it only to
// the list this page read; if that changed meanwhile (409), read and apply once more.
let _namedMirror = Promise.resolve();
function _mirrorNamedMove(id, moved) {
  const rows = store.playerQueue.slice();
  _namedMirror = _namedMirror.then(async () => {
    const { apiJson } = await import('./api.js');
    const url = `/api/library/playlist/${encodeURIComponent(id)}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const pl = await apiJson(url);
      const tracks = (pl && pl.tracks) || [];
      const at = matchRows(rows, tracks);
      // A desk row the playlist holds is an ordinary row of it from now on.
      clearDeskMarks([...at.keys()]);
      const order = orderAfterMove(rows, moved, tracks, at);
      if (!order) {
        if (!moved.desk) showToast('That track is not in the playlist — its order is unchanged');
        return;
      }
      const read = tracks.map((t) => t.id);
      if (order.every((x, i) => x === read[i])) return;
      try {
        await apiJson(`${url}/reorder`, { method: 'PUT', body: { song_ids: order, read_ids: read } });
        return;
      } catch (e) {
        if (e.status !== 409) throw e;
      }
    }
    showToast('Order not saved: the playlist is changing elsewhere');
  }).catch(() => { showToast('Order not saved to the playlist'); });
}

export function setPlayerRefs(refs) {
  loadAndPlay = refs.loadAndPlay;
  hidePlayerBar = refs.hidePlayerBar;
  saveQueueDebounced = refs.saveQueueDebounced;
  _audioRef = refs.audio;
  _audioGetter = refs.getAudio || null;
}

import { fetchTrackBpm } from './bpm.js';

// Per-panel lazy-load state. renderQueue() renders into up to 3 panels; a single
// shared timer/abort would let each panel's call cancel the previous one, so only
// the last-rendered panel ever got badges. Key the state per element.
const _bpmLoadState = new WeakMap();
// Where a tempo badge belongs in a row. The heart and the kebab are appended AFTER
// the row's markup is built, so a badge that arrives later (lazy fetch) and anchors
// on .qi-remove lands past them, while a cached one sits before the heart — the same
// badge in two different slots depending on when the number showed up.
function _badgeAnchor(qi) {
  return qi.querySelector('.track-len') || qi.querySelector('.like-btn') || qi.querySelector('.kebab-btn') || qi.querySelector('.qi-remove');
}
// The energy meter sits just before the BPM number. Added after render (not in the row
// template) so a row drawn before its analysis arrived gets it too.
function _addEnergy(qi, item) {
  if (!qi || qi.querySelector('.energy-badge')) return;
  const meter = energyBadgeFor(item.name, item.artist);
  if (!meter) return;
  const anchor = qi.querySelector('.qi-bpm') || _badgeAnchor(qi);
  if (anchor) anchor.before(meter);
}

// Tracks the server was already asked about in bulk, so a redraw does not ask again.
const _bulkAsked = new Map();          // name + artist -> when
const BULK_AGAIN_MS = 300000;
const BULK_MAX = 60;                   // a stored analysis is ~5 kB: small answers keep the server free
const _bulkKey = (t) => `${t.name || ''}\u0000${t.artist || ''}`;

function _addBpm(qi, bpm) {
  if (!qi || !bpm || qi.querySelector('.qi-bpm')) return;
  const anchor = _badgeAnchor(qi);
  if (!anchor) return;
  const badge = document.createElement('span');
  badge.className = 'qi-bpm';
  badge.textContent = Math.round(bpm);
  anchor.before(badge);
}

async function _askInBulk(list, abort) {
  const now = Date.now();
  const need = abort.aborted ? [] : list().filter((t) => t && t.name && !getDjData(t.name, t.artist)
    && now - (_bulkAsked.get(_bulkKey(t)) || 0) > BULK_AGAIN_MS);
  for (let i = 0; i < need.length; i += BULK_MAX) {
    const part = need.slice(i, i + BULK_MAX);
    if (await hydrateBpmByName(part)) part.forEach((t) => _bulkAsked.set(_bulkKey(t), now));
  }
}

/** What the server has stored for the whole queue: cached values only, nothing is analysed.
 *  The queue is drawn in up to three panels; they take turns, so the second finds the answer. */
let _bulkTurn = Promise.resolve();
async function _hydrateQueue(el, list, abort) {
  _bulkTurn = _bulkTurn.then(() => _askInBulk(list, abort)).catch(() => {});
  await _bulkTurn;
  if (abort.aborted) return;
  for (const qi of el.querySelectorAll('[data-qi]')) {
    const item = list()[+qi.dataset.qi];
    if (!item) continue;
    _addBpm(qi, getCachedBpm(item.name, item.artist));
    _addEnergy(qi, item);
  }
}

/** Lazy-load BPM badges — limited to nearby tracks, with delays between requests.
 *  `list` / `cur` name the queue the rows were drawn from (the target's under
 *  remote control) and its current index; by default the local queue. */
async function _loadMissingBpm(el, list = () => store.playerQueue, cur = () => store.playerIndex) {
  // Every row whose analysis is already in memory gets its meter at once, not only
  // the handful near the playing track that the loop below asks the server about.
  for (const qi of el.querySelectorAll('[data-qi]')) {
    const item = list()[+qi.dataset.qi];
    if (item) _addEnergy(qi, item);
  }
  const prev = _bpmLoadState.get(el);
  if (prev) {
    clearTimeout(prev.timer);
    prev.abort.aborted = true;
  }
  const abort = { aborted: false };
  const state = { timer: null, abort };
  _bpmLoadState.set(el, state);

  state.timer = setTimeout(async () => {
    await _hydrateQueue(el, list, abort);
    if (abort.aborted) return;
    // One by one (this may start an analysis): only tracks near the current position
    const q = list();
    const at = cur();
    const lo = Math.max(0, at - 5);
    const hi = Math.min(q.length - 1, at + 10);
    for (let i = lo; i <= hi; i++) {
      if (abort.aborted) return;
      const qi = el.querySelector(`[data-qi="${i}"]`);
      if (!qi || qi.querySelector('.qi-bpm')) continue;
      const item = list()[i];
      if (!item) continue;
      let bpm = getCachedBpm(item.name, item.artist);
      if (!bpm) {
        const data = await fetchTrackBpm(item.name, item.artist).catch(() => null);
        if (data) bpm = displayBpm(data);   // the same number the row template shows
        if (abort.aborted) return;
        if (!bpm && isBpmUnavailable(item.name, item.artist) && !qi.querySelector('.qi-bpm')) {
          const anchor = _badgeAnchor(qi);
          if (anchor) anchor.insertAdjacentHTML('beforebegin', _noBpmBadgeHtml());
        }
        // Small delay between API calls to not starve prefetch
        await new Promise(r => setTimeout(r, 200));
      }
      if (abort.aborted) return;
      _addBpm(qi, bpm);
      _addEnergy(qi, item);
    }
  }, 1000);
}

// ── Render Queue Into Element ──
function _rowHtml(item, i, pos, isCur, draggable) {
  return `
    <div class="queue-item${isCur ? ' now-playing' : ''}" data-qi="${i}" data-qp="${pos}" draggable="${draggable ? 'true' : 'false'}">
      <span class="qi-drag" title="Drag to reorder">&#x2630;</span>
      <span class="qi-num">${isCur ? '&#9654;' : pos + 1}</span>
      <img class="qi-img" ${item.image ? `src="${esc(item.image)}"` : ''} alt="" onerror="this.style.background='var(--bg-elevated)'">
      <div class="qi-info">
        <div class="qi-title">${esc(item.name || '')}</div>
        <div class="qi-artist" data-len="${trackLength(item)}">${esc(item.artist || '')}${item.smartAdded ? ' <span class="qi-smart">Smart pick</span>' : ''}</div>
      </div>
      ${(() => { const b = getCachedBpm(item.name, item.artist); return b ? `<span class="qi-bpm">${Math.round(b)}</span>` : (isBpmUnavailable(item.name, item.artist) ? _noBpmBadgeHtml() : ''); })()}
      <span class="track-len">${trackLength(item)}</span>
      <button class="qi-remove" data-qi-rm="${i}" title="Remove from queue" aria-label="Remove from queue">&times;</button>
    </div>
  `;
}

// One getter for both modes: attachContextMenu binds only the FIRST getItem it is
// given per element, and the same list element serves the local and the remote view.
function _queueRowInfo(targetEl) {
  const idx = parseInt(targetEl.dataset.qi);
  const item = _queueItemAt(idx);
  if (!item) return null;
  return { item, type: 'queue-track', context: { queueIndex: idx, remote: !!store.remoteTarget } };
}

/** Party lock: may row `idx` be played over (or, being the playing one, removed)? Resolves
 *  to where that row is by then (the queue plays on under the question), or -1. */
export async function askRow(idx, okLabel = 'Play now') {
  const item = store.playerQueue[idx];
  if (!item || !(await askSkip({ title: item.name || '', okLabel })) || store.remoteTarget) return -1;
  return store.playerQueue[idx] === item ? idx : store.playerQueue.indexOf(item);
}

/** The ✕ and "Remove from queue". Commands of another device use removeQueueIndex. */
export async function removeRow(idx) {
  if (idx === store.playerIndex && shouldAsk()) idx = await askRow(idx, 'Remove');
  return removeQueueIndex(idx, { mirror: 'temp' });
}

// Click, context menu, kebab, heart and ✕ — the same in both modes; what each does
// is decided when it is used (`store.remoteTarget`), not when the row was drawn.
function _wireRows(el) {
  $$('.queue-item', el).forEach(qi => {
    qi.addEventListener('click', async (e) => {
      if (wasLongPress()) return;
      if (e.target.closest('.qi-remove') || e.target.closest('.qi-drag') || e.target.closest('.cue-btn')) return;
      let idx = parseInt(qi.dataset.qi);
      if (store.remoteTarget) {
        if (idx !== _remoteView().cur) remoteJump(idx);
        return;
      }
      if (idx !== store.playerIndex && shouldAsk()) idx = await askRow(idx);
      if (idx >= 0 && idx !== store.playerIndex) { store.playerIndex = idx; loadAndPlay(); }
    });
  });
  attachContextMenu(el, { selector: '.queue-item', getItem: _queueRowInfo });
  // Visible ⋯ kebab + heart on each row → heart left of the kebab.
  $$('.queue-item', el).forEach(qi => {
    if (qi.querySelector('.kebab-btn')) return;
    const kebab = makeKebabButton(() => _queueRowInfo(qi));
    const rm = qi.querySelector('.qi-remove');
    if (rm) qi.insertBefore(kebab, rm); else qi.appendChild(kebab);
    const idx = parseInt(qi.dataset.qi);
    if (_queueItemAt(idx) && !qi.querySelector('.like-btn')) {
      // getter (not a snapshot) so the heart stays correct after a queue reorder
      qi.insertBefore(makeHeartButton(() => _queueItemAt(idx)), kebab);
    }
  });
  // Headphone buttons are an extra: a failure there must never cost the rows their handlers below.
  try { decorateQueueRows(el); } catch { /* cue unavailable */ }
  $$('.qi-remove', el).forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = parseInt(btn.dataset.qiRm);
      if (store.remoteTarget) { remoteRemove(idx); return; }
      // Out of the queue only (PLAYER-1): it used to delete the song from the saved
      // playlist behind the queue, silently. That is the menu's worded item now.
      removeRow(idx);
    });
  });
}

const _localDrag = {
  len: () => store.playerQueue.length,
  curPos: () => _currentPos(),
  move: (fromPos, toPos) => moveInPlayOrder(fromPos, toPos),
  blocked: () => null,
};

// Drags on the target's queue: positions are in the drawn order, which is the
// queue order itself because a shuffling target refuses reorders (its permutation
// is not ours to rewrite from here).
const _remoteDrag = {
  len: () => (_remoteView().queue || []).length,
  curPos: () => { const v = _remoteView(); return v.order.indexOf(v.cur); },
  move: (fromPos, toPos) => {
    const v = _remoteView();
    if (!v.queue) return;
    if (v.shuffle) { showToast(`Shuffle is on at ${v.name} — turn it off to reorder`); return; }
    const from = v.order[fromPos];
    const to = v.order[toPos];
    const it = v.queue[from];
    if (!it || from == null || to == null || from === to) return;
    sendQueueOp({ op: 'move', from, to, name: it.name || '', artist: it.artist || '' });
  },
  blocked: () => {
    const v = _remoteView();
    return v.shuffle ? `Shuffle is on at ${v.name} — turn it off to reorder` : null;
  },
};

function _renderRemoteQueueInto(el) {
  const v = _remoteView();
  if (!v.queue) {
    el.innerHTML = `<div class="empty-state"><p>Loading ${esc(v.name)}’s queue…</p></div>`;
    return;
  }
  if (!v.queue.length) {
    el.innerHTML = `<div class="empty-state"><p>Queue on ${esc(v.name)} is empty</p></div>`;
    return;
  }
  el.innerHTML = v.order.map((i, pos) => _rowHtml(v.queue[i], i, pos, i === v.cur, !v.shuffle)).join('');
  _attachDragHandlers(el, _remoteDrag);
  _attachTouchReorder(el, _remoteDrag);
  _loadMissingBpm(el, () => _remoteView().queue || [], () => _remoteView().cur);
  _wireRows(el);
}

/** The line above a queue: how many tracks, and how long the ones from the playing row on
 *  take. The length only when at most a few of them do not know theirs. */
export function queueTotal(rows, from) {
  if (!rows.length) return '';
  const count = `${rows.length} track${rows.length === 1 ? '' : 's'}`;
  const ahead = rows.slice(Math.max(0, from));
  const known = ahead.filter((t) => t && t.duration_ms > 0);
  const unknown = ahead.length - known.length;
  if (unknown > 3 || unknown * 5 > ahead.length) return count;
  const seconds = known.reduce((sum, t) => sum + Number(t.duration_ms), 0) / 1000;
  const total = seconds > 0 && seconds < 60 ? 'under 1 min' : fmtTotal(seconds);
  return total ? `${count} \u00b7 ${total} left` : count;
}

function _paintTotal(el, rows, from) {
  const line = el.previousElementSibling;
  if (line && line.classList.contains('queue-total')) line.textContent = queueTotal(rows, from);
}

export function renderQueueInto(el) {
  if (!el) return;
  if (store.remoteTarget) {
    const v = _remoteView();
    _paintTotal(el, v.queue ? v.order.map((i) => v.queue[i]) : [], v.order ? v.order.indexOf(v.cur) : 0);
  } else _paintTotal(el, playOrder().map((i) => store.playerQueue[i]), _currentPos());
  if (store.remoteTarget) { _renderRemoteQueueInto(el); return; }
  if (!store.playerQueue.length) {
    el.innerHTML = '<div class="empty-state"><p>Queue is empty</p></div>';
    return;
  }
  const autoAt = autoplayStart();
  el.innerHTML = playOrder().map((i, pos) => {
    const item = store.playerQueue[i];
    const sep = i === autoAt ? '<div class="qi-autoplay-sep">Autoplay</div>' : '';
    return sep + _rowHtml(item, i, pos, i === store.playerIndex, true);
  }).join('');
  _attachDragHandlers(el, _localDrag);
  _attachTouchReorder(el, _localDrag);
  // Lazy-load BPM badges for tracks not yet in cache
  _loadMissingBpm(el);
  _wireRows(el);
}

// ── Local queue edits (shared by the panel, the context menu and applyQueueOp) ──

/** Remove queue row `idx`. `mirror`: also remove it from the Navidrome playlist the
 *  queue is mirrored to — true: any; 'temp': only an Up Next / Radio playlist, which is
 *  the queue's own copy (the ✕ and "Remove from queue" do that: a saved playlist is
 *  changed only by the worded "Remove from playlist", removeRowFromPlaylist). */
export function removeQueueIndex(idx, { mirror = false } = {}) {
  if (!Number.isInteger(idx) || idx < 0 || idx >= store.playerQueue.length) return false;
  const removed = store.playerQueue[idx];
  store.playerQueue.splice(idx, 1);
  if (idx < store.playerIndex) store.playerIndex--;
  else if (idx === store.playerIndex) {
    if (store.playerIndex >= store.playerQueue.length) store.playerIndex = store.playerQueue.length - 1;
    if (store.playerIndex >= 0) {
      // Hard cut: pause the active deck so the engine does NOT crossfade out of
      // the track the user just removed (crossfade/dj loadAndPlay crossfades
      // whenever the active deck is still playing).
      try { const a = audio(); if (a) a.pause(); } catch (e) {}
      loadAndPlay();
    }
    else { try { audio().pause(); } catch (e) {} hidePlayerBar(); }
  }
  renderQueue();
  saveQueueDebounced();
  // Playlist mode: remove from Navidrome playlist too — unless a whole-order
  // replace of this temp playlist is in flight: its index here would name a row
  // of the old order, and the follow-up replace (marked above) drops it anyway.
  // A row the DJ desk took from elsewhere is not in a named playlist (only Up Next /
  // Radio mirror it): removing by its name could take the playlist's own copy.
  const named = !_activeTempId();
  if (mirror === 'temp' && named) mirror = false;
  if (!mirror && named) _noteTakenOut(removed);
  if (mirror && store.playlistMode && removed && !(named && removed.desk) && !tempMirrorBusy(store.playlistMode.id)) {
    const plName = store.playlistMode.name || 'the playlist';
    import('./api.js').then(m => m.apiJson(`/api/library/playlist/${store.playlistMode.id}/remove-by-name`, {
      method: 'POST',
      body: { name: removed.name || '', artist: removed.artist || '', index: named ? mirrorIndex([...store.playerQueue.slice(0, idx), removed], idx) : idx },
    })).catch((e) => {
      // Said, not swallowed: the queue lost the row and the playlist kept it.
      showToast(`Not removed from ${plName}: ${(e && e.message) || 'request failed'}`, true);
    });
  }
  return true;
}

/** "Remove from playlist" on queue row `idx` (the worded menu item): out of the saved
 *  playlist by (index, song id) with Undo (plremove.js), and out of the queue with it —
 *  except the playing row, which plays on, marked as not a playlist row (as the bar's
 *  button does). Undo puts both back. Up Next / Radio: the queue's own copy, as before. */
export async function removeRowFromPlaylist(idx) {
  const pl = store.playlistMode;
  const item = store.playerQueue[idx];
  if (!pl || !item || store.remoteTarget) return false;
  if (_activeTempId()) {
    if (idx === store.playerIndex && shouldAsk()) idx = await askRow(idx, 'Remove');
    return removeQueueIndex(idx, { mirror: true });
  }
  if (item.desk) { showToast(`Not in ${pl.name}`); return false; }
  const playing = idx === store.playerIndex;
  let out = -1;          // where the row was taken out of the queue, for Undo
  let from = null;       // the queue it was taken from
  let place = null;      // and its place in the shuffle order
  const { apiJson } = await import('./api.js');
  const { removePlayingFromPlaylist } = await import('./plremove.js');
  return removePlayingFromPlaylist({
    api: apiJson, toast: showToast, pl, at: playlistIndex(idx), item,
    cleanName: item.name || '', cleanArtist: item.artist || '',
    onChange: () => {
      const q = store.playerQueue;
      if (item.desk && !playing && out < 0) {
        const i = q.indexOf(item);
        const was = _shufflePlace(item);
        if (i >= 0 && i !== store.playerIndex && removeQueueIndex(i)) { out = i; from = q; place = was; return; }
      } else if (!item.desk && out >= 0) {
        const at = Math.min(out, q.length);
        out = -1;
        // Another queue or playlist was started since: only the saved playlist gets it back.
        if (q !== from || !store.playlistMode || store.playlistMode.id !== pl.id) return;
        if (!q.includes(item)) {
          _out.rows = _out.rows.filter((r) => r !== item);
          q.splice(at, 0, item);
          if (at <= store.playerIndex) store.playerIndex++;
          _restoreShufflePlace(item, place);
        }
      }
      renderQueue();
      saveQueueDebounced();
    },
  });
}

// A splice that changes the queue's order (Play next, move after current, a drag)
// is mirrored into the active TEMP playlist (Up Next / Radio) as the whole new
// order, or that playlist stops matching the queue and the ✕ — which removes from
// it by queue index — finds another row there. A named playlist is never rewritten
// for Play next.
//
// One replace per playlist at a time, latest wins: a replace resolves every row by
// name (seconds for a long queue), so two in flight could land in either order, and
// one built before a ✕ would put the removed row back. While one runs, further
// changes only mark it dirty and ONE more replace follows with the queue as it is
// then; a ✕ meanwhile skips its own remove-by-index (see tempMirrorBusy).
const _UPNEXT = 'Up Next', _RADIO = 'Radio';   // upnext.js display names
const _mirrors = new Map();   // playlist id -> { busy, again }

function _activeTempId() {
  const pm = store.playlistMode;
  return pm && pm.id && (pm.name === _UPNEXT || pm.name === _RADIO) ? pm.id : null;
}

export function tempMirrorBusy(id) {
  const st = id && _mirrors.get(id);
  if (!st || !st.busy) return false;
  st.again = true;
  return true;
}

/** The DJ desk inserted a row: bring Up Next / Radio up to date. */
export function mirrorQueueToTemp() { _mirrorOrderToTemp(); }

// A replace that hangs stops counting as busy after this. It is not aborted: the server
// may still write its older list, so when it ends the current one is sent once more.
const REPLACE_LIMIT_MS = 30000;

function _outlasts(promise, ms) {
  let timer = null;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(true), ms); });
  return Promise.race([promise.then(() => false), late]).finally(() => clearTimeout(timer));
}

function _mirrorAgain(id) {
  if (_activeTempId() !== id) return;
  if (store.playerQueue.length) _mirrorOrderToTemp();
  else import('./upnext.js').then(u => u.replaceByName(id, [])).catch(() => {});
}

function _mirrorOrderToTemp() {
  const id = _activeTempId();
  if (!id) return;
  let st = _mirrors.get(id);
  if (!st) { st = { busy: false, again: false }; _mirrors.set(id, st); }
  if (st.busy) { st.again = true; return; }
  st.busy = true;
  (async () => {
    try {
      const u = await import('./upnext.js');
      do {
        st.again = false;
        if (_activeTempId() !== id || !store.playerQueue.length) break;
        const tracks = store.playerQueue.map(t => ({ name: t.name || '', artist: t.artist || '', album: t.album || '' }));
        const sent = u.replaceByName(id, tracks).catch(() => {});
        if (await _outlasts(sent, REPLACE_LIMIT_MS)) sent.then(() => _mirrorAgain(id));
      } while (st.again);
    } catch {} finally {
      st.busy = false;
    }
  })();
}

/** "Play next" for new items: insert them right after the current track (or play
 *  the first one when nothing is current). Returns whether something was playing. */
export function playNextItems(items) {
  if (!items || !items.length) return false;
  const playing = store.playerIndex >= 0;
  const idx = (playing ? store.playerIndex : -1) + 1;
  items = items.map((it) => ({ ...it }));   // the mark is the queue row's, not the caller's list's
  _markOutsidePlaylist(items);
  store.playerQueue.splice(idx, 0, ...items);
  if (!playing) store.playerIndex = idx;
  else shufflePlayNext(items);
  renderQueue();
  if (!playing) loadAndPlay();
  saveQueueDebounced();
  _mirrorOrderToTemp();
  return playing;
}

// A named playlist is not written for these rows, so they carry the desk's mark: without
// it their ✕ would remove the playlist's own copy of the track, or a neighbour of it.
function _markOutsidePlaylist(items) {
  if (store.playlistMode && !_activeTempId()) for (const it of items) it.desk = true;
}

/** Append rows to the queue only, while a named playlist plays: the playlist is not
 *  written. False when there is no such playlist here (addToQueue does it then). */
export function addOutsidePlaylist(items) {
  if (store.remoteTarget || !store.playlistMode || _activeTempId()) return false;
  if (store.playerIndex < 0) { playNextItems(items); return true; }   // nothing plays: start them
  _markOutsidePlaylist(items);
  store.playerQueue.push(...items);
  renderQueue();
  saveQueueDebounced();
  return true;
}

/** The queue as drawn, for dropping rows into it: how many rows there are and the place
 *  (data-qp) of the playing one, on this device or on the one being controlled. */
export function dropModel() {
  const m = store.remoteTarget ? _remoteDrag : _localDrag;
  return { len: m.len(), cur: m.curPos() };
}

/** Insert new rows at place `pos` of the DRAWN order (data-qp), never above the playing
 *  row. Local queue only. Returns the place used, or -1. */
export function insertAt(items, pos) {
  if (store.remoteTarget || !items || !items.length || !Number.isInteger(pos)) return -1;
  const q = store.playerQueue;
  const at = Math.max(_currentPos() + 1, Math.min(pos, q.length));
  _markOutsidePlaylist(items);
  if (store.shuffleEnabled && store.playerIndex >= 0) {
    // The place is one in the permutation; where the rows sit in the queue itself does
    // not matter, so they go to its end and no index moves.
    _syncShuffleOrder();
    const before = q[playOrder()[at]];
    q.push(...items);
    const t = before ? _shufTail.indexOf(before) : -1;
    _shufTail.splice(t >= 0 ? t : _shufTail.length, 0, ...items);
  } else {
    q.splice(at, 0, ...items);
  }
  renderQueue();
  saveQueueDebounced();
  _mirrorOrderToTemp();
  return at;
}

/** Queue row "Play next": move row `idx` right after the current track. */
export function moveAfterCurrent(idx) {
  if (!Number.isInteger(idx) || idx < 0 || idx >= store.playerQueue.length) return false;
  // The playing row itself: moving it would leave the index on its neighbour.
  if (idx === store.playerIndex) return false;
  const [item] = store.playerQueue.splice(idx, 1);
  let dest = (store.playerIndex >= 0 ? store.playerIndex : -1) + 1;
  if (idx < store.playerIndex) {
    store.playerIndex--;
    dest = store.playerIndex + 1;
  }
  store.playerQueue.splice(dest, 0, item);
  shufflePlayNext([item]);
  renderQueue();
  saveQueueDebounced();
  _mirrorOrderToTemp();
  return true;
}

// What Clear does on this device, without the panel handling.
async function _clearLocalQueue() {
  try { const a = audio(); if (a) a.pause(); } catch (e) {}
  const u = await import('./upnext.js');
  await u.clearActiveQueue();
  hidePlayerBar();
  renderQueue();
  saveQueueDebounced();
}

/** The queue panels' Clear button (fullplayer's inline Clear may use it too). Under
 *  remote control it clears the TARGET's queue and leaves this device alone —
 *  hiding the player bar would hide the remote now-playing. */
export async function clearQueueAction() {
  if (store.remoteTarget) return clearRemoteQueue();
  if (shouldAsk() && (!(await askClear()) || store.remoteTarget)) return false;
  // Nothing to put back, but a recommendation may be playing outside the queue: it stops.
  if (!store.playerQueue.length) { await _clearLocalQueue(); return true; }
  const undo = await _undoableClear();
  showToast('Queue cleared', false, { actionLabel: 'Undo', duration: 6000, onAction: undo });
  return true;
}

/** Clear the controlled device's queue. It cannot be undone from here, so it is asked
 *  first. Resolves to whether the command went out. */
export async function clearRemoteQueue() {
  const target = store.remoteTarget;
  const ok = await showConfirmModal(`Clear the queue on ${remoteDeviceName()}?`, 'This cannot be undone.', { okLabel: 'Clear' });
  if (!ok || store.remoteTarget !== target) return false;
  sendQueueOp({ op: 'clear' });
  return true;
}

// Clear, and return what puts everything back. The queue ARRAY itself is kept, not a
// copy: search.js grows it through the marks upnext._queueCopy put on it.
async function _undoableClear() {
  const m = await getPlayerModule();
  const was = {
    queue: store.playerQueue, index: store.playerIndex, mode: store.playlistMode,
    played: _shufPlayed.slice(), tail: _shufTail.slice(), auto: _autoFirst,
    pos: m.localPosition ? m.localPosition() : 0,
    rec: m.playingRec(),
  };
  await _clearLocalQueue();
  const cleared = store.playerQueue, n = cleared.length;
  return async () => {
    // Something else was started or queued since: that is what the user wants now. (Clear
    // does not stop the speaker of a cast: playing there says nothing.)
    if (store.remoteTarget || store.playerQueue !== cleared || cleared.length !== n
        || m.playingRec() !== was.rec || (store.playerPlaying && !store.castDevice)) {
      showToast('The queue has changed since — nothing restored');
      return;
    }
    store.playerQueue = was.queue;
    store.playerIndex = was.index;
    store.playlistMode = was.mode;
    _shufPlayed = was.played; _shufTail = was.tail; _autoFirst = was.auto;
    if (m.updatePlaylistBadge) m.updatePlaylistBadge();
    if (m.showCurrentPaused) m.showCurrentPaused(was.pos);
    renderQueue();
    saveQueueDebounced();
    if (!was.mode || was.mode.name !== _UPNEXT) return;   // Clear never touched a named playlist
    const u = await import('./upnext.js');
    await u.clearWritten();
    _mirrorOrderToTemp();
  };
}

// ── Target side: a queue edit sent by the controlling device ──
function _opItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 200)
    .filter(it => it && typeof it === 'object' && typeof it.name === 'string')
    .map(it => ({ ...it }));
}

// The row the controller meant. Its index came from a view that may be a second
// old, so it counts only while the row there is still that track; otherwise the
// nearest row holding it. `strict` refuses instead of searching.
function _resolveRow(op, strict = false) {
  const q = store.playerQueue;
  const i = Number.isInteger(op.index) ? op.index : -1;
  const want = { name: op.name, artist: op.artist };
  if (op.name == null) return (i >= 0 && i < q.length) ? i : -1;
  if (strict) return i >= 0 && i < q.length && _sameTrack(q[i], want) ? i : -1;
  return _nearestRow(q, i, want);
}

// Where `want` is in `q`: at `i`, else the nearest row holding it, or -1.
function _nearestRow(q, i, want) {
  if (i >= 0 && i < q.length && _sameTrack(q[i], want)) return i;
  let best = -1;
  for (let k = 0; k < q.length; k++) {
    if (_sameTrack(q[k], want) && (best < 0 || Math.abs(k - i) < Math.abs(best - i))) best = k;
  }
  return best;
}

/**
 * Apply a queue_op command from the controlling device to THIS device's queue,
 * with the same functions the local UI uses (so shuffle bookkeeping, the
 * Navidrome mirror and the save behave exactly as for a local edit). Resolves to
 * true when something was applied. The save is flushed before it resolves, so the
 * state report that acknowledges the command already carries the new queue.
 *   {op:'play_now', items} · {op:'insert_next', items} · {op:'move_next', index, name, artist}
 *   {op:'remove', index, name, artist} · {op:'move', from, to, name, artist}
 *   {op:'clear'} · {op:'jump', index, name, artist}
 */
export async function applyQueueOp(op) {
  if (!op || typeof op !== 'object') return false;
  let ok = false;
  switch (op.op) {
    case 'play_now': {
      const items = _opItems(op.items);
      if (!items.length) break;
      const m = await getPlayerModule();
      m.addToQueue(items, true);
      ok = true;
      break;
    }
    case 'insert_next': {
      const items = _opItems(op.items);
      if (!items.length) break;
      playNextItems(items);
      ok = true;
      break;
    }
    case 'move_next': {
      const i = _resolveRow(op);
      ok = i >= 0 && moveAfterCurrent(i);
      break;
    }
    case 'remove': {
      const i = _resolveRow(op);
      ok = i >= 0 && removeQueueIndex(i, { mirror: 'temp' });   // the ✕: queue only
      break;
    }
    case 'move': {
      // A shuffling queue is reordered in its permutation, which the controller
      // does not draw from here; it refuses the drag, and so do we.
      if (store.shuffleEnabled) break;
      const n = store.playerQueue.length;
      const from = _resolveRow({ index: op.from, name: op.name, artist: op.artist }, true);
      const to = Number.isInteger(op.to) ? op.to : -1;
      if (from < 0 || to < 0 || to >= n || from === to) break;
      // Same rule as a local drop: nothing into the part already played.
      const cur = store.playerIndex;
      if (!(from === cur || to > cur)) break;
      _moveQueueItem(from, to);
      ok = true;
      break;
    }
    case 'clear':
      await _clearLocalQueue();
      ok = true;
      break;
    case 'jump': {
      const i = _resolveRow(op);
      if (i < 0) break;
      if (i !== store.playerIndex) { store.playerIndex = i; loadAndPlay(); }
      ok = true;
      break;
    }
    default:
      break;
  }
  if (ok) {
    try {
      const m = await getPlayerModule();
      if (m.flushQueue) await m.flushQueue();
    } catch {}
  }
  return ok;
}

// Every queue surface carries the same Save control. Saving an ad-hoc queue is a
// phone action above all, and the two panels a phone can reach had only Clear.
const SAVE_BTN_IDS = ['#fpSaveQueue', '#queuePanelSave', '#fpQueuePanelSave'];

export function updateSaveButton() {
  // Show "Save as playlist" whenever there is something to save. The click
  // handler promotes an Up Next playlistMode via rename, and otherwise falls
  // back to creating a fresh Navidrome playlist from the current queue.
  // Under remote control the panel shows the target's queue, and that is what
  // Save saves (see _saveQueueAsPlaylist).
  const shown = store.remoteTarget ? (_remoteView().queue || []) : store.playerQueue;
  const show = shown.length > 0;
  for (const id of SAVE_BTN_IDS) {
    const btn = $(id);
    if (!btn) continue;
    btn.style.display = show ? '' : 'none';
    if (!btn.disabled) btn.textContent = _saveLabel();   // disabled: "Saving..."
  }
}

// "Save as copy…" while the queue IS the saved playlist it plays: saving would make a second
// one. playlistMode alone does not say so (Liked Songs, a card's play and Shuffle All leave
// it set), so the rows are compared with the playlist's, read once and after its changes.
let _plRows = { id: null, tracks: null };
function _saveLabel() {
  const pm = store.playlistMode;
  if (store.remoteTarget || !pm || !pm.id || _activeTempId()) return 'Save as playlist';
  const id = String(pm.id);
  if (_plRows.id !== id) {
    // Only when somebody can see the button.
    if (store.queuePanelOpen || store.fpQueuePanelOpen || store.fullPlayerOpen) _readPlaylistRows(id);
    return 'Save as playlist';
  }
  const t = _plRows.tracks, q = store.playerQueue;
  return t && t.length === q.length && q.every((row, i) => _sameSong(row, t[i])) ? 'Save as copy…' : 'Save as playlist';
}
async function _readPlaylistRows(id) {
  const mine = _plRows = { id, tracks: null };
  try {
    const { apiJson } = await import('./api.js');
    const pl = await apiJson(`/api/library/playlist/${encodeURIComponent(id)}`);
    if (_plRows !== mine) return;
    mine.tracks = (pl && pl.tracks) || [];
    updateSaveButton();
  } catch { /* stays "Save as playlist" until the playlist changes or another one plays */ }
}

export function renderQueue() {
  renderQueueInto($('#queueList'));
  if (store.fpQueuePanelOpen) {
    renderQueueInto($('#fpQueuePanelList'));
  }
  if (store.fullPlayerOpen && window.innerWidth > 640) {
    renderQueueInto($('#fpQueueList'));
  }
  // Re-append recs after queue re-render (they share scroll containers)
  import('./recommendations.js').then(m => { if (m.hasRecs()) m.appendRecsToQueue(); });
  updateSaveButton();
}

export function scrollToNowPlaying(el) {
  if (!el) return;
  const np = el.querySelector('.now-playing');
  if (!np) return;
  // Scroll ONLY this container to center the now-playing row. scrollIntoView() walks
  // up and scrolls EVERY scrollable ancestor to reveal the target — including the
  // overflow:hidden fixed .full-player. On desktop WebKit that shifted the whole
  // full-player overlay up (both columns) and left a black band at the bottom when
  // the now-playing track sat near the end of a long queue. Setting el.scrollTop
  // directly touches only this list. Rects make it robust to offsetParent.
  const elRect = el.getBoundingClientRect();
  const npRect = np.getBoundingClientRect();
  const delta = (npRect.top - elRect.top) - (el.clientHeight / 2) + (npRect.height / 2);
  el.scrollTop = Math.max(0, el.scrollTop + delta);
}

// ── Queue Panel (small player) ──
export function openQueuePanel() {
  renderQueue();
  $('#queueBackdrop').classList.add('open');
  rememberFocus($('#queuePanel'));
  $('#queuePanel').classList.add('open');
  // Lift the bar over the backdrop for as long as THIS panel is open. The class is
  // set here and cleared in closeQueuePanel only — #queueBackdrop is shared with the
  // big player's queue panel, so a rule keyed off the backdrop would also raise the
  // bar over the full player.
  $('#playerBar').classList.add('queue-open');
  store.queuePanelOpen = true;
  updateSaveButton();   // its label may need the playlist, which is read only for an open panel
  history.pushState({ layer: 'queuePanel' }, '');
  scrollToNowPlaying($('#queueList'));
}

export function closeQueuePanel(fromPopstate) {
  if (!store.queuePanelOpen) return;
  $('#queueBackdrop').classList.remove('open');
  $('#playerBar').classList.remove('queue-open');
  const qp = $('#queuePanel');
  qp.classList.remove('open');
  qp.style.transform = '';
  qp.style.transition = '';
  store.queuePanelOpen = false;
  returnFocus(qp);
  if (!fromPopstate) historyBack();
}

// ── Drag & Drop Reorder ──
// A track dropped above the one that is playing is never reached: playback only
// ever moves forward from store.playerIndex, so the move silently drops it from
// the set. Moving the now-playing track itself is fine — the index follows it.
// Where the playing track sits in the drawn order. With shuffle off this is
// store.playerIndex itself, so the rule below is unchanged for it.
function _currentPos() {
  return playOrder().indexOf(store.playerIndex);
}

// Positions in the DRAWN order. Nothing may be dropped into the part already
// played, and the playing track stays put.
function _dropAllowed(fromPos, toPos, model = _localDrag) {
  const cur = model.curPos();
  return fromPos === cur || toPos > cur;
}

// A drag expresses "play this one there", and with shuffle on "there" is a place
// in the permutation — not in store.playerQueue. Rewriting the queue for it
// would move a different track than the one under the finger (the rows are drawn
// permuted) and, in a named playlist, mirror that to Navidrome. So shuffle moves
// the tail and leaves the queue alone; without shuffle the two are the same list
// and the old by-index move still runs.
export function moveInPlayOrder(fromPos, toPos) {
  if (!store.shuffleEnabled || store.playerQueue.length < 2) {
    _moveQueueItem(fromPos, toPos);
    return;
  }
  _syncShuffleOrder();
  const order = playOrder();
  const moved = store.playerQueue[order[fromPos]];
  const target = store.playerQueue[order[toPos]];
  const from = _shufTail.indexOf(moved);
  const to = _shufTail.indexOf(target);
  if (from < 0 || to < 0) return;
  _shufTail.splice(from, 1);
  _shufTail.splice(to, 0, moved);
  renderQueue();
  saveQueueDebounced();
}

let _dragIdx = -1;
let _dragContainer = null; // the queue list a drag started in (queue renders into up to 3)
function _attachDragHandlers(el, model = _localDrag) {
  $$('.queue-item', el).forEach(qi => {
    qi.addEventListener('dragstart', (e) => {
      const why = model.blocked();
      if (why) { e.preventDefault(); showToast(why); return; }
      _dragIdx = parseInt(qi.dataset.qp);
      _dragContainer = el;
      qi.classList.add('qi-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    qi.addEventListener('dragend', () => {
      qi.classList.remove('qi-dragging');
      _dragIdx = -1;
      _dragContainer = null;
    });
    qi.addEventListener('dragover', (e) => {
      if (_dragContainer !== el) return;   // a row of the finder: fppanel.js places it
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const target = qi;
      const targetIdx = parseInt(target.dataset.qp);
      if (targetIdx !== _dragIdx && _dropAllowed(_dragIdx, targetIdx, model)) {
        target.classList.add('qi-drag-over');
      }
    });
    qi.addEventListener('dragleave', () => {
      qi.classList.remove('qi-drag-over');
    });
    qi.addEventListener('drop', (e) => {
      if (_dragContainer !== el) return;
      e.preventDefault();
      qi.classList.remove('qi-drag-over');
      const toIdx = parseInt(qi.dataset.qp);
      // Only honor a drop in the SAME container the drag started in, and only if
      // both indices are still valid (the queue may have re-rendered mid-drag).
      const n = model.len();
      if (_dragContainer === el && _dragIdx >= 0 && _dragIdx < n
          && toIdx >= 0 && toIdx < n && _dragIdx !== toIdx
          && _dropAllowed(_dragIdx, toIdx, model)) {
        model.move(_dragIdx, toIdx);
      }
      _dragIdx = -1;
      _dragContainer = null;
    });
  });
}

// ── Touch/Pointer Reorder ──
// HTML5 Drag-and-Drop (above) never fires on touch, so the queue — the mobile-
// primary surface — has no reorder there. This adds a Pointer Events path on the
// .qi-drag handle for touch/pen only; desktop mouse still uses the native DnD.
// On commit it reuses the same _moveQueueItem(from, to) as the drop handler.
function _attachTouchReorder(el, model = _localDrag) {
  $$('.qi-drag', el).forEach(handle => {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return; // mouse keeps the HTML5 DnD path
      const row = handle.closest('.queue-item');
      if (!row) return;
      const why = model.blocked();
      if (why) { showToast(why); return; }
      e.preventDefault(); // touch-action:none on the handle also blocks scroll
      const fromIdx = parseInt(row.dataset.qp);
      let toIdx = fromIdx;
      row.classList.add('qi-dragging');
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}

      const onMove = (ev) => {
        // Target index = the last row whose vertical midpoint is above the pointer.
        const rows = $$('.queue-item', el);
        let target = 0;
        for (const r of rows) {
          const rect = r.getBoundingClientRect();
          if (ev.clientY > rect.top + rect.height / 2) target = parseInt(r.dataset.qp);
        }
        const n = model.len();
        const cur = model.curPos();
        const floor = fromIdx === cur ? 0 : Math.min(cur + 1, n - 1);
        target = Math.max(floor, Math.min(n - 1, target));
        if (target !== toIdx) {
          rows.forEach(r => r.classList.remove('qi-drag-over'));
          toIdx = target;
          if (toIdx !== fromIdx) {
            const tr = el.querySelector(`.queue-item[data-qp="${toIdx}"]`);
            if (tr) tr.classList.add('qi-drag-over');
          }
        }
      };
      const finish = (commit) => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
        row.classList.remove('qi-dragging');
        $$('.queue-item', el).forEach(r => r.classList.remove('qi-drag-over'));
        const n = model.len();
        if (commit && fromIdx >= 0 && fromIdx < n && toIdx >= 0 && toIdx < n && fromIdx !== toIdx
            && _dropAllowed(fromIdx, toIdx, model)) {
          model.move(fromIdx, toIdx);
        }
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
    });
  });
}

function _moveQueueItem(from, to) {
  const [item] = store.playerQueue.splice(from, 1);
  store.playerQueue.splice(to, 0, item);
  // Adjust playerIndex
  if (store.playerIndex === from) {
    store.playerIndex = to;
  } else if (from < store.playerIndex && to >= store.playerIndex) {
    store.playerIndex--;
  } else if (from > store.playerIndex && to <= store.playerIndex) {
    store.playerIndex++;
  }
  renderQueue();
  saveQueueDebounced();
  // Playlist mode: sync reorder to Navidrome playlist. Use a name-based full-queue
  // replace (same contract as upnext.js) so id-less tracks (Spotify/reco/yt-dlp)
  // are preserved instead of being dropped by an id-filtered partial reorder.
  if (_activeTempId()) {
    // Up Next / Radio: through the serialised mirror, so it cannot cross a Play next.
    _mirrorOrderToTemp();
  } else if (store.playlistMode) {
    _mirrorNamedMove(store.playlistMode.id, item);
  }
}


// ── Full Player Queue Panel ──
export function openFpQueuePanel() {
  store.fpQueuePanelOpen = true;
  renderQueue();
  $('#queueBackdrop').classList.add('open');
  rememberFocus($('#fpQueuePanel'));
  $('#fpQueuePanel').classList.add('open');
  history.pushState({ layer: 'fpQueuePanel' }, '');
  scrollToNowPlaying($('#fpQueuePanelList'));
  import('./recommendations.js').then(m => m.onPanelOpened());
}

export function closeFpQueuePanel(fromPopstate) {
  if (!store.fpQueuePanelOpen) return;
  $('#queueBackdrop').classList.remove('open');
  const qp = $('#fpQueuePanel');
  qp.classList.remove('open');
  qp.style.transform = '';
  qp.style.transition = '';
  store.fpQueuePanelOpen = false;
  returnFocus(qp);
  if (!fromPopstate) historyBack();
}

// Save: promote current Up Next to a named playlist, then spawn a fresh Up Next.
export async function saveQueueAsPlaylist(btn, ask = showInputModal) {
  // Under remote control: save the TARGET's queue (the list on screen) as a new
  // playlist. Never the Up Next rename — that would rename the target's Up Next
  // without the target spawning a new one — and never touch playlistMode here,
  // which is only this device's scratch while it controls another.
  const remote = !!store.remoteTarget;
  const tracks = remote ? (_remoteView().queue || []).slice() : store.playerQueue;
  if (!tracks.length) return;
  const name = await ask('Save as playlist', '', { okLabel: 'Save', placeholder: 'Playlist name' });
  if (!name || !name.trim()) return;
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    const { apiJson } = await import('./api.js');
    // Promote an existing "Up Next" context via rename; otherwise (no playlist
    // context, or already a named playlist) create a fresh playlist and copy.
    const isUpNext = !remote && !!store.playlistMode && store.playlistMode.name === 'Up Next';
    if (isUpNext) {
      // Rename Up Next → user's chosen name. The Navidrome playlist sheds the
      // __upnext_ prefix, becoming a regular library entry. Tracks unchanged.
      await apiJson(`/api/library/playlist/${store.playlistMode.id}/rename`, {
        method: 'PUT', body: { name: name.trim() },
      });
      store.playlistMode = { id: store.playlistMode.id, name: name.trim() };
      clearDeskMarks(store.playerQueue);      // the renamed playlist holds these rows
      saveQueueDebounced();
      // Spawn a fresh Up Next for the next round of ad-hoc playback.
      const u = await import('./upnext.js');
      // Don't override playlistMode (now points to the named playlist),
      // but ensure a new Up Next exists for later use.
      const prev = store.playlistMode;
      store.playlistMode = null;
      await u.initUpNext();
      store.playlistMode = prev;
      showToast(`Saved as "${name.trim()}"`);
    } else {
      // Already in a named playlist — fall back to the legacy create-and-copy.
      // Guard against name collision: creating is idempotent by name, so re-using
      // an existing name would append the whole queue to that playlist (doubling it).
      const existing = await apiJson('/api/library/playlists');
      if ((existing.playlists || []).some(p => p.name === name.trim())) {
        showToast(`Playlist "${name.trim()}" already exists — pick another name`);
        return;
      }
      await apiJson('/api/library/playlist', { method: 'POST', body: { name: name.trim() } });
      const data = await apiJson('/api/library/playlists');
      const pl = (data.playlists || []).find(p => p.name === name.trim());
      if (!pl) throw new Error('Playlist not created');
      let added = 0;
      for (const track of tracks) {
        try {
          await apiJson(`/api/library/playlist/${pl.id}/add-by-name`, {
            method: 'POST',
            body: { name: track.name || '', artist: track.artist || '', album: track.album || '' },
          });
          added++;
        } catch {}
      }
      showToast(`Saved "${name.trim()}" (${added}/${tracks.length} tracks)`);
      if (remote) return;
      store.playlistMode = { id: pl.id, name: name.trim() };
      clearDeskMarks(store.playerQueue);
      saveQueueDebounced();
    }
    getPlayerModule().then(m => m.updatePlaylistBadge());
    const badge = $('#fpPlaylistBadge');
    if (badge && store.playlistMode) { badge.textContent = store.playlistMode.name; badge.style.display = ''; }
    updateSaveButton();
  } catch (e) {
    showToast('Failed to save: ' + (e.message || ''));
  } finally {
    btn.disabled = false;
    updateSaveButton();
  }
}

// ── Init ──
export function init() {
  window.addEventListener('librarychange', () => { _plRows = { id: null, tracks: null }; });
  $('#playerQueueBtn').addEventListener('click', () => {
    store.queuePanelOpen ? closeQueuePanel() : openQueuePanel();
  });
  for (const id of SAVE_BTN_IDS) {
    const b = $(id);
    if (b) b.addEventListener('click', () => saveQueueAsPlaylist(b));
  }

  // Click playlist badge: if a named playlist is active, switch back to Up Next;
  // otherwise (already in Up Next) it's a no-op. We never leave the unified model.
  const plBadge = $('#fpPlaylistBadge');
  if (plBadge) plBadge.addEventListener('click', async () => {
    if (store.remoteTarget) return;   // the badge is this device's context, not the target's
    if (!store.playlistMode) return;
    if (store.playlistMode.name === 'Up Next') return;
    const u = await import('./upnext.js');
    store.playlistMode = null;
    await u.initUpNext();
    showToast('Switched to Up Next');
  });
  $('#queuePanelClose').addEventListener('click', () => closeQueuePanel());
  $('#clearQueue').addEventListener('click', async () => {
    const remote = !!store.remoteTarget;
    if ((await clearQueueAction()) === false && !remote) return;
    closeQueuePanel();
  });
  $('#fpQueuePanelClose').addEventListener('click', () => closeFpQueuePanel());
  $('#fpQueueClear').addEventListener('click', async () => {
    const local = !store.remoteTarget;
    if ((await clearQueueAction()) === false && local) return;
    closeFpQueuePanel();
    // Nothing is left to play: the big player underneath would show a dead track.
    if (local) (await import('./fullplayer.js')).closeFullPlayer();
  });

  // ── Swipe down from top edge to open queue (not inside full player) ──
  let edgeSy = 0, edgeTracking = false;
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    if (e.touches[0].clientY <= 25 && !store.queuePanelOpen && !store.fullPlayerOpen) {
      edgeSy = e.touches[0].clientY;
      edgeTracking = true;
    }
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!edgeTracking) return;
    const dy = e.touches[0].clientY - edgeSy;
    if (dy > 50) {
      edgeTracking = false;
      e.preventDefault();
      openQueuePanel();
    }
  }, { passive: false });
  document.addEventListener('touchend', () => { edgeTracking = false; }, { passive: true });
  document.addEventListener('touchcancel', () => { edgeTracking = false; }, { passive: true });

  // ── Swipe up to close small queue panel (slides from top) ──
  const qPanel = document.getElementById('queuePanel');
  if (qPanel) {
    let sy = 0, dy = 0, tracking = false;
    qPanel.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      // This panel closes on an upward swipe — the same gesture that scrolls
      // the list *down*. Inside the list that swipe belongs to the list, or
      // the queue can never be scrolled at all (it starts at scrollTop 0, and
      // the old `scrollTop > 0` guard meant it could never leave it).
      const qList = qPanel.querySelector('.queue-list');
      if (qList && qList.contains(e.target) &&
          qList.scrollTop + qList.clientHeight < qList.scrollHeight - 1) return;
      sy = e.touches[0].clientY;
      dy = 0;
      tracking = true;
    }, { passive: true });

    qPanel.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      dy = -(e.touches[0].clientY - sy); // positive = upward
      if (dy > 0) {
        e.preventDefault();
        qPanel.style.transition = 'none';
        qPanel.style.transform = `translateY(${-dy}px)`;
      }
    }, { passive: false });

    qPanel.addEventListener('touchend', () => {
      if (!tracking) return;
      tracking = false;
      if (dy > 60) {
        qPanel.style.transition = 'transform .3s cubic-bezier(.32,.72,0,1)';
        qPanel.style.transform = 'translateY(-100%)';
        setTimeout(() => closeQueuePanel(), 300);
      } else {
        qPanel.style.transition = 'transform .25s ease';
        qPanel.style.transform = 'translateY(0)';
        setTimeout(() => { qPanel.style.transition = ''; qPanel.style.transform = ''; }, 250);
      }
    }, { passive: true });

    qPanel.addEventListener('touchcancel', () => {
      tracking = false;
      qPanel.style.transition = '';
      qPanel.style.transform = '';
    }, { passive: true });
  }

  // ── Swipe down to close big player queue panel (slides from bottom) ──
  const fpQPanel = document.getElementById('fpQueuePanel');
  if (fpQPanel) {
    let sy = 0, dy = 0, tracking = false;
    fpQPanel.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      // Closes on a downward swipe; inside the list that gesture scrolls up,
      // so it only becomes a close once the list sits at its top. Outside the
      // list (handle, header) the drag always closes.
      const qList = fpQPanel.querySelector('.queue-list');
      if (qList && qList.contains(e.target) && qList.scrollTop > 0) return;
      sy = e.touches[0].clientY;
      dy = 0;
      tracking = true;
    }, { passive: true });

    fpQPanel.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      dy = e.touches[0].clientY - sy; // positive = downward
      if (dy > 0) {
        e.preventDefault();
        fpQPanel.style.transition = 'none';
        fpQPanel.style.transform = `translateY(${dy}px)`;
      }
    }, { passive: false });

    fpQPanel.addEventListener('touchend', () => {
      if (!tracking) return;
      tracking = false;
      if (dy > 60) {
        fpQPanel.style.transition = 'transform .3s cubic-bezier(.32,.72,0,1)';
        fpQPanel.style.transform = 'translateY(100%)';
        setTimeout(() => closeFpQueuePanel(), 300);
      } else {
        fpQPanel.style.transition = 'transform .25s ease';
        fpQPanel.style.transform = 'translateY(0)';
        setTimeout(() => { fpQPanel.style.transition = ''; fpQPanel.style.transform = ''; }, 250);
      }
    }, { passive: true });

    fpQPanel.addEventListener('touchcancel', () => {
      tracking = false;
      fpQPanel.style.transition = '';
      fpQPanel.style.transform = '';
    }, { passive: true });
  }
}
