// fpinfo.js — what the big full player shows besides the controls: the chips (tempo, energy,
// what plays next), the blurred cover behind it, the waveform and "Keep screen on".
// On a phone none of it runs: no timer, no request, no extra element on screen.

import { store, remoteTrack } from './store.js';
import { $ } from './utils.js';
import { playerModuleNow } from './player_active.js';
import { getCachedBpm, energyBadgeFor, hydrateBpmByName } from './bpm.js';
import { isWideLayout } from './fplayout.js';
import { paintWave, WAVE_SETTLE_MS } from './fpwave.js';
import * as keepAwake from './keepawake.js';

const _same = (a, b) => !!a && !!b && a.name === b.name && a.artist === b.artist;
const _key = (t) => (t ? `${t.name || ''}\u0001${t.artist || ''}` : '');

// ── What plays next ──

/** The text of the Next chip, or '' when it is not known.
 *    next      what the engine (or the remote target) reports
 *    castMix   casting, and that next is a streamed mix: the receiver is never given one
 *    virtual   a recommendation plays outside the queue: it goes on along that list
 *    peek()    the recommender's next pick, or null */
export function nextText({ repeat, remote, radio, next, castMix, virtual, peek }) {
  // Both engines replay the track, while `next` goes on naming the row after it.
  if (repeat === 'one') return 'Repeat one';
  if (!remote && (virtual || (!next && repeat === 'off' && !radio))) next = peek();
  if (!next || !next.name || castMix) return '';
  return `Next: ${next.name}` + (next.artist ? ` · ${next.artist}` : '');
}

/** Smart Queue names the following row until its pick is ready, and says nothing when it
 *  changes its mind: only a value read twice in a row is shown. */
export function createSteady() {
  let last, shown = '';
  return {
    read(v) { if (v === last) shown = v; last = v; return shown; },
    /** A value there is no doubt about (repeat one, or its end). */
    set(v) { last = shown = v; return v; },
    reset() { last = undefined; shown = ''; },
  };
}

// ── What plays now ──

function _now() {
  if (store.remoteTarget) {
    const dev = store.remoteDevices[store.remoteTarget] || {};
    const item = remoteTrack();
    return { item, playing: !!dev.playing && dev.online !== false, next: dev.next || null, repeat: dev.repeat || 'off',
      duration: Number(dev.duration) || (item && item.duration_ms / 1000) || 0 };
  }
  const st = playerModuleNow()?.getRemoteState?.() || {};
  const row = store.playerQueue[store.playerIndex] || null;
  // The report carries no mix_url; the queue row does. Another track than the row's is a
  // recommendation playing outside the queue.
  const virtual = !!st.track && !_same(st.track, row);
  return { item: virtual ? st.track : (st.track && row), playing: !!st.playing, next: st.next || null, virtual,
    repeat: store.repeatMode, duration: Number(st.duration) || 0 };
}

let _recs = null;
function _peek() {
  if (!_recs) { import('./recommendations.js').then((m) => { _recs = m; }, () => {}); return null; }
  const l = _recs.peekNextRecs(1);
  return (l && l[0]) || null;
}

// ── Painting ──

let _timer = null, _trackKey = null, _wasOne = false;
const _next = createSteady();
const _bpmAsked = new Set();

function _chip(id, content) {
  const el = $(id);
  if (!el) return;
  el.hidden = !content;
  if (typeof content === 'string') {
    if (el.textContent !== content) { el.textContent = content; el.title = content; }
  } else if (content && el.dataset.level !== content.dataset.level) {
    el.dataset.level = content.dataset.level;
    el.title = content.title;
    el.replaceChildren('Energy', content);
  }
}

function _paint(counted) {
  if (!store.fullPlayerOpen || !isWideLayout() || document.hidden) return;
  const now = _now();
  const t = now.item;
  const key = _key(t);
  if (key !== _trackKey) {
    _trackKey = key;
    _next.reset();
    _restart();
  }
  const bpm = t ? getCachedBpm(t.name, t.artist) : null;
  const energy = t ? energyBadgeFor(t.name, t.artist) : null;
  _chip('#fpChipBpm', bpm == null ? '' : `${Math.round(bpm)} BPM`);
  _chip('#fpChipEnergy', energy);
  if (counted && t && !t.mix_url && bpm == null && !_bpmAsked.has(key)) {
    _bpmAsked.add(key);
    hydrateBpmByName([t]).then(() => _paint(false));   // cached values only, no analysis
  }
  const nx = now.next;
  const text = !t ? '' : nextText({
    repeat: now.repeat, remote: !!store.remoteTarget, radio: store.radioMode, next: nx, virtual: now.virtual, peek: _peek,
    castMix: !!store.castDevice && store.playerQueue.some((r) => r.mix_url && _same(r, nx)),
  });
  // Only the timer's reads count towards "twice in a row"; two repaints of one moment do not.
  const one = now.repeat === 'one';
  if (one || _wasOne) _chip('#fpChipNext', _next.set(text));
  else if (counted) _chip('#fpChipNext', _next.read(text));
  _wasOne = one;

  paintWave(t && { key, item: t, mix: !!t.mix_url, duration: now.duration }, now.playing);
  _paintAwake();
  keepAwake.update(now.playing);
}

function _restart() {
  clearInterval(_timer);
  _timer = setInterval(() => _paint(true), WAVE_SETTLE_MS + 20);
  _chip('#fpChipNext', '');
}

function _stop() {
  clearInterval(_timer);
  _timer = null;
  _trackKey = null;
  paintWave(null, false);
  keepAwake.update(false);
}

/** Start or stop with the player, the layout and the page's visibility. */
function _sync() {
  const live = store.fullPlayerOpen && isWideLayout() && !document.hidden;
  if (!live) { if (_timer) _stop(); return; }
  _paintBackdrop();
  if (!_timer) _paint(false);   // a track it has not seen starts the timer
}

// ── Keep screen on ──

function _paintAwake() {
  const b = $('#fpKeepAwake');
  if (!b) return;
  const on = keepAwake.isOn();
  b.classList.toggle('available', keepAwake.supported());
  b.classList.toggle('active', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? 'Keep screen on: on while music plays here' : 'Keep screen on';
}

// ── The cover behind it all ──
// Blurred here, once per cover, on a 64 px copy, and stretched by the browser: a CSS blur
// would work on every pixel of the window. Covers come from other sites without CORS, so
// their pixels cannot be read; drawing the copy over itself shifted by a pixel at a time,
// the k-th copy at 1/k, averages them without reading.
const BG = 64;

function _smear(g, src, dx, dy, r) {
  for (let i = -r, k = 1; i <= r; i++, k++) {
    g.globalAlpha = 1 / k;
    // Drawn oversized by the shift, so that no empty edge comes into the average.
    g.drawImage(src, dx * i - r, dy * i - r, BG + 2 * r, BG + 2 * r);
  }
  g.globalAlpha = 1;
}

function _paintBackdrop() {
  const img = $('#fpImg'), out = $('#fpBg');
  if (!img || !out) return;
  const have = !!img.getAttribute('src');
  if (!have || (img.complete && !img.naturalWidth)) { out.classList.remove('on'); out.dataset.src = ''; return; }
  if (!img.complete || out.dataset.src === img.src) return;   // its load event comes back here
  out.dataset.src = img.src;
  const layer = () => { const c = document.createElement('canvas'); c.width = c.height = BG; return c; };
  let a = layer(), b = layer();
  a.getContext('2d').drawImage(img, 0, 0, BG, BG);
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 0], [0, 1]]) {
    _smear(b.getContext('2d'), a, dx, dy, 7);
    [a, b] = [b, a];
  }
  out.width = out.height = BG;
  out.getContext('2d').drawImage(a, 0, 0);
  out.classList.add('on');
}

// ── Wiring ──

export function onOpen() { _sync(); }
export function onClose() { _sync(); }

export function init() {
  window.addEventListener('fplayout', _sync);
  document.addEventListener('visibilitychange', _sync);
  window.addEventListener('keepawakechange', _paintAwake);
  window.addEventListener('partylockchange', _paintAwake);   // the lock switches it on
  $('#fpKeepAwake')?.addEventListener('click', () => {
    keepAwake.setOn(!keepAwake.isOn());
    _paint(false);
  });
  $('#fpRepeat')?.addEventListener('click', () => { if (_timer) setTimeout(() => _paint(false), 0); });
  const img = $('#fpImg');
  const cover = () => { if (_timer) _paintBackdrop(); };
  img?.addEventListener('load', cover);
  img?.addEventListener('error', cover);
  // Five places paint the title and the art (both engines, cast, remote control, this
  // player); watching the elements covers them all.
  if (typeof MutationObserver !== 'undefined' && img) {
    new MutationObserver(cover).observe(img, { attributes: true, attributeFilter: ['src'] });
    const seen = new MutationObserver(() => { if (_timer) _paint(false); });
    for (const id of ['#fpTitle', '#fpArtist']) seen.observe($(id), { childList: true, characterData: true, subtree: true });
  }
}
