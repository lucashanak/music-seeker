// offlinestate.js — what can play right now. Pure: no DOM, no network, no imports, so both
// player engines, the queue and the tests can ask it.
//
// Two situations share one answer:
//  - the installed app without a connection (local): what is stored on the device plays;
//  - a browser tab without a network: what the player has already fetched plays.
// With a connection everything plays and every function here steps aside.

const _s = { local: false, online: true, keys: new Set() };
let _fetched = () => false;

function _plain(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .normalize('NFC').trim().toLowerCase();
}
/** The same key as tkey() in desktop/local-server/src/db.rs. */
export function offlineKey(name, artist) { return `${_plain(artist)}\u0001${_plain(name)}`; }

export function setLocal(on) { _s.local = !!on; }
export function isLocal() { return _s.local; }
const _back = [];
/** Called when the connection returns. */
export function onBack(fn) { _back.push(fn); }
export function setOnline(on) {
  const was = _s.online;
  _s.online = !!on;
  if (on && !was) for (const fn of _back) fn();
}
/** rows: [[name, artist], …] stored on this device */
export function setStored(rows) { _s.keys = new Set((rows || []).map(([n, a]) => offlineKey(n, a))); }
/** prefetch.js: is this track already in the player's memory? */
export function onFetched(fn) { _fetched = fn; }

export function isStored(it) { return !!it && _s.keys.has(offlineKey(it.name, it.artist)); }
/** Is only a part of the music reachable? */
export function limited() {
  if (_s.local) return !_s.online;
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
export function playable(it) {
  return !!it && (!limited() || isStored(it) || (!it.mix_url && !!_fetched(it)));
}

/** Index after `i` in queue order. Limited: the nearest one that can play; past the last such
 *  one the app stops (null), a browser tab waits for the network on the next row, as it always did. */
export function nextInOrder(q, i, wrap) {
  const plain = i + 1 < q.length ? i + 1 : (wrap && q.length > 1 ? 0 : null);
  if (!limited()) return plain;
  for (let k = i + 1; k < q.length; k++) if (playable(q[k])) return k;
  if (wrap) for (let k = 0; k < i; k++) if (playable(q[k])) return k;
  return _s.local ? null : plain;
}
export function prevInOrder(q, i) {
  if (limited()) for (let k = i - 1; k >= 0; k--) if (playable(q[k])) return k;
  if (limited() && _s.local) return null;   // nothing before it is on this device
  return i > 0 ? i - 1 : null;
}
/** Position in a shuffle tail (a list of rows) to take next; -1 = nothing. */
export function nextInTail(tail) {
  if (!tail.length) return -1;
  if (!limited()) return 0;
  const k = tail.findIndex(playable);
  return k >= 0 ? k : (_s.local ? -1 : 0);
}

/** Counts how long a track has been playing: (track or null, ms clock) => true once it has been
 *  heard for 30 s. A page asleep is not listening time beyond one long step. */
export function heard(need = 30_000) {
  let key = '', sum = 0, last = 0, told = false;
  return (t, now) => {
    const step = last ? Math.min(now - last, 60_000) : 0;
    last = t ? now : 0;
    if (!t) return false;
    const k = offlineKey(t.name, t.artist);
    if (k !== key) { key = k; sum = 0; told = false; return false; }
    sum += step;
    if (told || sum < need) return false;
    told = true;
    return true;
  };
}
