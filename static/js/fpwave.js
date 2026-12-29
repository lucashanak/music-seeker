// fpwave.js — the waveform on the full player's seek bar (wide layouts only).
//
// It paints no position. The played part is a canvas INSIDE #fpProgressFill (and one inside
// #fpProgressDrag, which stands in for the fill during a drag): both are as wide as the
// whole bar and are cut off by the fill, whose width the engines, the cast, remote control
// and the arrow keys set as they always did.

import { apiJson } from './api.js';

export const WAVE_SETTLE_MS = 1500;
const ASK_TIMEOUT_MS = 90000;      // the proxy gives up after 60 s; the build goes on without us
const NOT_OWNED_MS = 10 * 60000;   // "owned: false" is asked again after this: it may be downloaded by then
const FAILED_MS = 5 * 60000;       // a network blip, a redeploy, the proxy's cut: the wave may be built by then
const MEMORY = 30;
const BAR_PX = 4, GAP_PX = 1.5;

/** The server answers with the first file of that name it finds, possibly another
 *  recording: a wave is only this track's when it is as long as what plays. */
export function lengthMatches(waveSec, playingSec) {
  return waveSec > 0 && playingSec > 0 && Math.abs(waveSec - playingSec) <= Math.max(3, playingSec * 0.02);
}

/** Decides when to ask. A build costs the server a decode of the whole file and builds run
 *  one at a time for everybody (the DJ desk and the clip editor wait in the same line), so:
 *  only for a track that has settled, one request at a time, never twice for one track. */
export function createWaveSource(ask, now = Date.now) {
  const memory = new Map();        // key -> { wave | null, at }
  const failed = new Map();        // key -> when it may be asked again; a refusal (4xx) never
  let cur = null, since = 0, busy = false;

  function known(key) {
    const m = memory.get(key);
    if (m && !m.wave && now() - m.at > NOT_OWNED_MS) { memory.delete(key); return null; }
    return m || null;
  }
  return {
    /** The wave of `key`, or null. `eligible`: it plays, on a page somebody looks at. */
    get(key, item, eligible) {
      if (key !== cur) { cur = key; since = now(); }
      if (!key) return null;
      const m = known(key);
      if (m) return m.wave;
      if (!eligible || busy || now() < (failed.get(key) || 0) || now() - since < WAVE_SETTLE_MS) return null;
      busy = true;
      ask(item).then((wave) => {
        if (memory.size >= MEMORY) memory.delete(memory.keys().next().value);
        memory.set(key, { wave, at: now() });
      }, (e) => { failed.set(key, e?.status >= 400 && e.status < 500 ? Infinity : now() + FAILED_MS); }).finally(() => { busy = false; });
      return null;
    },
  };
}

async function _ask(item) {
  const q = new URLSearchParams({ name: item.name || '', artist: item.artist || '' });
  let timer;
  const timeout = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), ASK_TIMEOUT_MS); });
  try {
    const d = await Promise.race([apiJson(`/api/desk/waveform?${q}`), timeout]);
    if (!d || !d.peaks) return null;
    const mc = await import('./mixcut.js');
    const peaks = mc.decodePeaks(d.peaks);
    const rate = 1 / (Number(d.step) || 0.1);
    const duration = Number(d.duration) || peaks.length / rate;
    return peaks.length ? { peaks, rate, duration, barsFor: mc.barsFor } : null;
  } finally { clearTimeout(timer); }
}

const _source = createWaveSource(_ask);
let _canvases = null;    // { base, played, drag }: made on first use, so a phone has none
let _shown = null, _drawn = '';

function _make() {
  const add = (parent, cls) => {
    const c = document.createElement('canvas');
    c.className = 'fp-wave ' + cls;
    parent.appendChild(c);
    return c;
  };
  const bar = document.getElementById('fpProgressBar');
  _canvases = {
    bar,
    base: add(bar, 'fp-wave-base'),
    played: add(document.getElementById('fpProgressFill'), 'fp-wave-played'),
    drag: add(document.getElementById('fpProgressDrag'), 'fp-wave-played'),
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => _draw()).observe(bar);
}

function _draw() {
  if (!_shown) return;
  const { bar, base, played, drag } = _canvases;
  const w = bar.clientWidth, h = bar.clientHeight, dpr = window.devicePixelRatio || 1;
  if (!w || !h) return;
  const key = [w, h, dpr].join('x');
  if (key === _drawn) return;
  _drawn = key;
  const n = Math.floor(w / BAR_PX);
  const bars = _shown.barsFor(_shown.peaks, _shown.rate, 0, _shown.duration, n);
  const top = Math.max(0.05, ...bars);
  const step = w / n;
  const accent = getComputedStyle(bar).getPropertyValue('--accent').trim() || '#A2E640';
  for (const [c, color] of [[base, 'rgba(255,255,255,.34)'], [played, accent], [drag, accent]]) {
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    c.style.width = w + 'px'; c.style.height = h + 'px';
    const g = c.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = color;
    for (let i = 0; i < n; i++) {
      const bh = Math.max(2, (bars[i] / top) * h);
      g.fillRect(i * step, (h - bh) / 2, step - GAP_PX, bh);
    }
  }
}

/** Bring the bar up to date. `track`: { key, item, mix, duration } or null; `eligible` as in get(). */
export function paintWave(track, eligible) {
  const wave = track && !track.mix ? _source.get(track.key, track.item, eligible) : _source.get(null);
  const show = wave && lengthMatches(wave.duration, track.duration) ? wave : null;
  if (show !== _shown) {
    if (show && !_canvases) _make();
    _shown = show;
    _drawn = '';
    document.querySelector('#fullPlayer .fp-progress')?.classList.toggle('has-wave', !!show);
  }
  _draw();
}
