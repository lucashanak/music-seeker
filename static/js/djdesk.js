// djdesk.js — the DJ desk: two physical decks (left = A = #audioElement, right = B),
// headphone cue, crossfader, manual transitions, pitch / sync / nudge / cue points.
//
// The desk owns no audio. It reaches the DJ engine ONLY through the desk* exports of
// player_v3.js, resolved with getPlayerModule() and only when the DJ engine runs — a
// static import of player_v3.js would start a second engine beside the classic one.
// Headphone routing belongs to cuebus.js (imported as a namespace, so a missing export
// cannot break this module's linking). Pure maths live in deskmath.js.
//
// Layer contract: the desk is a fixed overlay (z-index 260, over the full player and
// both queue panels). It pushes one history entry; router.js closes it on Back and on
// Escape through closeDesk(); `store.deskOpen` is the visibility flag (offsetParent is
// always null for a fixed element). Manual mode lives only while the desk is open.

import { store } from './store.js';
import { $, esc, showToast as _toast, historyBack, setArt, trapFocus } from './utils.js';
import { apiJson, authHeaders } from './api.js';
import { getPlayerEngine, getPlayerModule } from './player_active.js';
import { getCachedUrl } from './prefetch.js';
import { getDjData, displayBpm, energyLevel, hydrateBpmByName, fetchTrackBpm } from './bpm.js';
import * as cuebus from './cuebus.js';
import * as cuemath from './cuemath.js';
import * as dm from './deskmath.js';
import * as browser from './deskbrowser.js';
import { songKey as browserKey, parseFilters } from './deskpool.js';
import * as deskdata from './deskdata.js';
import { createController, createHost } from './deskremote.js';
import { playOrder } from './queue.js';
import { deviceName } from './cuesignal.js';
import { deviceLabel } from './devicelist.js';

const KEYS = ['A', 'B'];
const other = (k) => (k === 'A' ? 'B' : 'A');
const fin = (n) => typeof n === 'number' && Number.isFinite(n);
const NUDGE = 0.03;            // ±3 % while a nudge is held
const PITCH_STEP = 0.001;      // keyboard pitch step: 0.1 %
const SYNC_MAX_PCT = 16;       // a sync further than this is refused
const INFO_MS = 200;           // deskInfo() refresh while open
const LIST_MS = 900;           // queue / suggestions refresh check
const WAVE_CACHE_MAX = 24;

let _eng = null;               // the DJ engine module, when it has the desk API
let _graph = null;             // last deskGraph()
let _djmix = null;             // djmix.js (pickSmartNext), loaded with the desk
let _info = null;              // last deskInfo()
let _raf = 0;
let _lastInfoAt = 0, _lastListAt = 0;
let _blocked = null;           // why the desk cannot be used right now, or null
let _mix = null;               // crossfader mix in progress: { from, to, t }
let _faderDrag = false;
let _phrase = null;            // armed "mix on phrase": { key, item, at, boundary, timer }
let _nudge = null;             // { key, base, via }
let _cueHeld = false;          // acquireCue('desk') succeeded and is held (resynced from cueStatus)
let _ramp = null;              // closing mid-mix: the fader glides to its end ({ timer })
let _listDirty = true;        // something the lists show changed: redraw on the next check
let _hydratedFor = null;       // queue array the BPM cache was hydrated for
let _statusTimer = null;
let _loadBind = null;          // Load bound the loaded queue row as next: { item, prev } (prev = the next it replaced)
let _dataAsked = new Set();    // tracks whose DJ data the desk asked the server for
const _ui = { A: null, B: null };
const _range = { A: 8, B: 8 }; // pitch slider range (± %)
const _cues = new Map();       // `${deck}|${track}` → seconds
const _wave = new Map();       // track → { state, peaks, rate, at }
const _barsOf = new WeakMap(); // DJ data → { beats, bars, to } over the whole track

const _ik = (item) => item ? `${(item.artist || '').toLowerCase().trim()}::${(item.name || '').toLowerCase().trim()}` : '';

export function isDeskOpen() { return !!store.deskOpen; }

// ── another device (see deskremote.js) ──
// `_rc`: this device shows ANOTHER device's desk — the same markup drawn from a mirror,
// every control sent as an intention; no engine, no audio, no saved state of this device.
// `_host`: other devices control THIS desk — their intentions run the functions below.
let _rc = null;               // { hostId, name, link, info, queue, lostAt, gest, nudges }
let _host = null;
let _chooser = false;         // "control the desk on <device>?" is on screen
let _capture = null;          // error toasts of the remote intention being applied
let _remoteNudge = null;      // watchdog of a nudge held from another device

function showToast(msg, isError = false, opts) {
  if (_capture && isError) _capture.push(msg);
  _toast(msg, isError, opts);
}
const _queue = () => (_rc ? _rc.queue : store.playerQueue);

// ───────────────────────── engine access ─────────────────────────

function _el(key) {
  if (_rc) return _mirrorEl(key);
  return _graph && _graph.els ? _graph.els[key] || null : null;
}

function _dur(key) {
  if (_rc) return _rc.link.mirror.pos?.[key]?.d || 0;
  let d = 0;
  try { d = _eng && _eng.deskDur ? _eng.deskDur(key) : 0; } catch { d = 0; }
  if (!d) {
    const el = _el(key);
    if (el && fin(el.duration) && el.duration > 0) d = el.duration;
  }
  if (!d && _info) {
    const it = _info.items[key];
    if (it && it.duration_ms > 0) d = it.duration_ms / 1000;
  }
  return d || 0;
}

/** DJ data of what a deck holds: the engine's, else the BPM cache, else ask once. */
function _data(key) {
  if (!_info) return null;
  if (_rc) return _info.data[key] || null;
  const d = _info.data && _info.data[key];
  if (d) return d;
  const it = _info.items[key];
  if (!it) return null;
  const c = getDjData(it.name, it.artist);
  if (c) return c;
  const k = _ik(it);
  if (!_dataAsked.has(k)) { _dataAsked.add(k); fetchTrackBpm(it.name, it.artist).catch(() => {}); }
  return null;
}

/** Queue index of what a deck holds (the lent deck: the engine knows it). */
function _indexOf(key) {
  if (!_info) return -1;
  if (key === _info.loan && Number.isInteger(_info.loanIndex)) return _info.loanIndex;
  const it = _info.items[key];
  if (_rc) return key === _info.active ? _info.index : -1;
  return it ? store.playerQueue.indexOf(it) : -1;
}

async function _attach() {
  _eng = null;
  if (getPlayerEngine() !== 'dj') return;
  let m = null;
  try { m = await getPlayerModule(); } catch { m = null; }
  if (!m || typeof m.deskInfo !== 'function') return;
  _eng = m;
  try { _graph = m.deskGraph ? m.deskGraph() : null; } catch { _graph = null; }
}

function _blockReason() {
  if (getPlayerEngine() !== 'dj') return 'classic';
  if (!_eng) return 'noengine';
  if (store.castDevice || (_info && _info.blocked === 'cast')) return 'cast';
  if (store.remoteTarget || (_info && _info.blocked === 'remote')) return 'remote';
  if (_info && _info.blocked) return _info.blocked;
  return null;
}

const BLOCK_TEXT = {
  classic: ['The DJ desk needs the DJ player', 'Switch “Player” to DJ in the DJ controls of the full player, then open the desk again.'],
  noengine: ['The DJ desk is not available', 'This version of the player has no desk support.'],
  cast: ['Not available while casting', 'The desk and the headphone cue mix on this device only. Stop casting to use them.'],
  remote: ['Not available while controlling another device', 'The desk mixes on this device only. Stop the remote control to use it here.'],
  rjoin: ['Connecting to the desk…', ''],
  rec: ['Not available during a recommendation preview', 'A recommended track is playing outside the queue. The desk comes back when the queue plays again.'],
};

// ───────────────────────── open / close ─────────────────────────

function _show() {
  const root = $('#djDesk');
  if (!root) return false;
  if (!store.deskOpen) {
    store.deskOpen = true;
    history.pushState({ layer: 'desk' }, '');
  }
  root.classList.add('open');
  root.setAttribute('aria-hidden', 'false');
  document.body.classList.add('dd-active');
  _listDirty = true;
  return true;
}

/** `here`: this device's own desk, without asking about other devices. */
export async function openDesk({ here = false } = {}) {
  if (store.deskOpen && !_chooser) return;
  const other_ = !here && !_chooser ? _offer() : null;
  if (!_show()) return;
  if (other_) { _showChooser(other_); return; }
  _hideChooser();
  await _attach();
  if (!store.deskOpen || _rc) return;      // closed while the engine resolved
  try { _djmix = await import('./djmix.js'); } catch { _djmix = null; }
  _refreshInfo();
  _syncMode();
  _syncCueUi();
  _applyKeyLock();
  _acquireCue();
  _hydrate();
  if (!_raf) _raf = requestAnimationFrame(_frame);
  setTimeout(() => { if (store.deskOpen) $('#ddMixNow')?.focus({ preventScroll: true }); }, 60);
}

export function closeDesk(fromPopstate) {
  if (!store.deskOpen) return;
  store.deskOpen = false;
  if (_raf) { cancelAnimationFrame(_raf); _raf = 0; }
  _hideChooser();
  if (_rc) _leaveRemote(); else _leaveLocal('closed');
  _hideDesk(fromPopstate);
}

/** This device's own desk goes: the decks back to the player, controllers told. */
function _leaveLocal(reason) {
  _host?.end(reason);
  _cancelPhrase();
  _nudgeEnd();
  if (_eng) {
    if (_mix) {
      // Settle the hand mix by where the fader is — gliding there, not jumping.
      _rampOut(_mix.t);
      _mix = null;
    }
    try { _eng.deskSetManual(false); } catch {}
    _releaseFreeDeck();
  }
  if (_cueHeld && typeof cuebus.releaseCue === 'function') { cuebus.releaseCue('desk'); }
  _cueHeld = false;
}

function _hideDesk(fromPopstate) {
  _toggleHelp(false);
  const root = $('#djDesk');
  if (root) { root.classList.remove('open'); root.setAttribute('aria-hidden', 'true'); }
  document.body.classList.remove('dd-active');
  if (!fromPopstate) historyBack();
}

/** A track left on the free deck would keep playing in the headphones only; give the
 *  deck back — unless the cue preview (queue / context menu) is what holds it. */
function _releaseFreeDeck() {
  if (!_eng || store.deskOpen) return;
  try {
    const info = _eng.deskInfo();
    const pv = typeof cuebus.previewState === 'function' ? cuebus.previewState() : null;
    if (info.loan && !(pv && pv.key === info.loan)) _eng.deskRelease();
  } catch {}
}

const RAMP_MS = 300;

/** Glide the crossfader from t to the end it is nearer (≥ 0.5: the new deck), then end
 *  the mix there. Runs on timers: the desk is closed, and rAF stops in a hidden page. */
function _rampOut(t) {
  if (_ramp) { clearTimeout(_ramp.timer); _ramp = null; }
  const eng = _eng;
  const commit = t >= 0.5;
  const from = dm.clamp(Number(t) || 0, 0, 1), to = commit ? 1 : 0;
  const t0 = performance.now();
  const ramp = { timer: 0 };
  _ramp = ramp;
  const step = () => {
    if (_ramp !== ramp) return;
    const k = Math.min(1, (performance.now() - t0) / RAMP_MS);
    let ok = false;
    try { ok = eng.deskMixLevel(from + (to - from) * k); } catch { ok = false; }
    if (ok && k < 1) { ramp.timer = setTimeout(step, 16); return; }
    _ramp = null;
    if (ok) { try { eng.deskEndMix(commit); } catch {} }
    // Taken back, the new deck is lent again and still playing — into a cue the closed
    // desk no longer holds.
    _releaseFreeDeck();
    if (store.deskOpen) { _listDirty = true; _refreshInfo(); }
  };
  step();
}

// ───────────────────────── cue (headphones) ─────────────────────────

function _cueApi() {
  return typeof cuebus.cueSettings === 'function' && typeof cuebus.setDeckCue === 'function'
    && typeof cuebus.acquireCue === 'function';
}

/** No headphone output (this desk's, or the shown desk's when controlling another). */
function _cueOff() {
  if (_rc) { const c = _rc.link.mirror?.ui?.cue; return !!(c && (c.off || !c.available)); }
  return _cueMode() === 'off';
}

/** The cue mode as it can be built — the same test cuebus and cuemini use
 *  (cuemath.configuredCueMode: 'devices' needs an explicit headphone device). */
function _cueMode() {
  if (!_cueApi()) return 'off';
  const sup = typeof cuebus.cueSupport === 'function' ? cuebus.cueSupport() : { modes: [] };
  return cuemath.configuredCueMode(cuebus.cueSettings(), sup.modes || []);
}

/** cuebus can drop every owner on its own (unplugged sink, sink error, cast / remote,
 *  a mode change that failed): believe its status, not our flag, and take the cue
 *  again when it can work — not after a failure of the route itself, which would only
 *  fail (and toast) again. */
function _onCueChange(ev) {
  if (!store.deskOpen || _rc) return;
  if (typeof cuebus.cueStatus === 'function') {
    let held = _cueHeld;
    try { held = cuebus.cueStatus().owners.includes('desk'); } catch {}
    const lost = _cueHeld && !held;
    _cueHeld = held;
    const failed = ev && ['sink', 'nodevice', 'samedevice', 'route', 'unsupported', 'unavailable'].includes(ev.reason);
    if (lost && !failed && !_blocked && _cueMode() !== 'off') _acquireCue();
  }
  _syncCueUi();
  _listDirty = true;
}

async function _acquireCue() {
  if (_cueHeld || !_cueApi() || _blocked || _cueMode() === 'off') return _cueHeld;
  let res = null;
  try { res = await cuebus.acquireCue('desk'); } catch { res = null; }
  if (!store.deskOpen) { if (res && res.ok) cuebus.releaseCue('desk'); return false; }
  _cueHeld = !!(res && res.ok);
  _syncCueUi(res && !res.ok ? res.error : null);
  return _cueHeld;
}

async function _openCueSetup() {
  try {
    const m = await import('./cuesetup.js');
    if (typeof m.openCueSetup !== 'function') { showToast('Headphone settings are not available', true); return; }
    await m.openCueSetup();
  } catch { showToast('Headphone settings are not available', true); return; }
  if (!store.deskOpen) return;
  if (!_cueHeld) await _acquireCue();
  _syncCueUi();
}

/** `say` is given for a press from another device: its errors go back to it. */
async function _togglePfl(key, want, say) {
  if (want !== undefined && _cueHeld && want === !!cuebus.cueSettings().pfl[key]) return;
  if (!_cueApi()) { showToast('Headphone cue is not available here', true); return; }
  // A press from another device must not open a dialog here.
  if (_cueMode() === 'off' && say) { say('Headphone output is off on the desk’s device', true); return; }
  if (_cueMode() === 'off') { await _openCueSetup(); if (_cueMode() === 'off') return; }
  if (!_cueHeld) {
    const held = await _acquireCue();
    // Calling the other device again: a PFL that was on stays on, or the feed comes back silent.
    if (held && _cueMode() === 'remote' && cuebus.cueSettings().pfl[key]) { _syncCueUi(); return; }
  }
  const on = want ?? !cuebus.cueSettings().pfl[key];
  cuebus.setDeckCue(key, on);
  _syncCueUi();
}

function _syncCueUi(error) {
  const box = $('#ddCue');
  if (!box) return;
  if (_rc) { _syncMirrorCue(box); return; }
  const api = _cueApi();
  const mode = _cueMode();
  for (const k of KEYS) {
    const b = _ui[k] && _ui[k].pfl;
    if (!b) continue;
    const on = api && mode !== 'off' && !!cuebus.cueSettings().pfl[k];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.disabled = !api;
  }
  const note = $('#ddCueNote');
  if (!api) {
    box.classList.add('dd-cue-na');
    _cueOffRow(box, false);
    if (note) note.textContent = 'Headphone cue is not available in this browser.';
    return;
  }
  box.classList.remove('dd-cue-na');
  // Off: one row with a way to turn it on, not two live sliders that do nothing.
  _cueOffRow(box, mode === 'off', 'Headphones: off', true);
  const s = cuebus.cueSettings();
  const vol = $('#ddCueVol'), mix = $('#ddCueMix');
  if (vol && document.activeElement !== vol) vol.value = Math.round((s.volume ?? 0.8) * 100);
  if (mix && document.activeElement !== mix) mix.value = Math.round((s.mix ?? 0) * 100);
  if (!note) return;
  if (mode === 'off') note.textContent = 'Headphone output is off. Set it up with the headphones button at the top.';
  else if (error) note.textContent = 'The headphone output could not start. Check it with the headphones button at the top.';
  else if (mode === 'remote') note.textContent = _remoteNote(s);
  else if (mode === 'devices' && s.deviceLabel && typeof cuebus.isBluetoothLabel === 'function' && cuebus.isBluetoothLabel(s.deviceLabel)) {
    note.textContent = 'Bluetooth headphones lag 100–300 ms: fine for choosing a track, not for beatmatching by ear.';
  } else {
    const label = { devices: s.deviceLabel || 'second output', multichannel: 'channels 3–4', split: 'right channel (split)' }[mode] || mode;
    note.textContent = `Cue: ${label}`;
  }
}

function _cueOffRow(box, off, text = '', setup = true) {
  box.classList.toggle('dd-cue-isoff', off);
  for (const id of ['#ddCueVol', '#ddCueMix']) { const el = $(id); if (el) el.disabled = off; }
  const row = $('#ddCueOff');
  if (!row) return;
  row.hidden = !off;
  if (!off) return;
  const t = $('#ddCueOffText');
  if (t) t.textContent = text;
  const b = $('#ddCueOffSetup');
  if (b) b.hidden = !setup;
}

function _remoteNote(s) {
  let peer = null;
  try { peer = cuebus.cueStatus().peer; } catch {}
  const tail = {
    inviting: ' — calling…', ringing: ' — tap Listen there', connecting: ' — connecting…',
    live: '', reconnecting: ' — reconnecting…',
  }[peer && peer.phase] ?? ' — not connected';
  return `Cue: ${s.remoteId ? deviceName(s.remoteId, (peer && peer.name) || s.remoteName) : 'another device'}${tail}`;
}

// ───────────────────────── state refresh ─────────────────────────

function _refreshInfo() {
  if (_chooser) return;
  if (_rc) { _refreshMirror(); return; }
  let info = null;
  if (_eng) { try { info = _eng.deskInfo(); } catch { info = null; } }
  _info = info;
  if (_eng && !_graph && info && !store.castDevice && !store.remoteTarget) {
    try { _graph = _eng.deskGraph(); } catch { _graph = null; }
  }
  const reason = _blockReason();
  _showBlocked(reason);
  if (['cast', 'remote', 'classic', 'noengine'].includes(reason)) _host?.end(reason);
  if (reason || !info) return;
  // A mix the engine ended (or one this page did not start) must not be steered blindly.
  if (_mix && !info.mixing) _mix = null;
  if (!_mix && info.mixing && !_ramp) {
    const from = info.fading || other(info.active);
    _mix = { from, to: info.active, t: fin(info.mixLevel) ? info.mixLevel : 0.5 };
  }
  for (const k of KEYS) _syncDeckStatic(k);
  _syncMode();
  _syncTransport();
  _syncFader();
}

function _showBlocked(reason, text) {
  if (reason === _blocked) return;
  _blocked = reason;
  const b = $('#ddBlocked'), main = $('#ddMain');
  if (b) b.hidden = !reason;
  if (main) main.hidden = !!reason;
  if (reason) {
    const [t, m] = text || BLOCK_TEXT[reason] || ['The DJ desk is not available', ''];
    $('#ddBlockedTitle').textContent = t;
    $('#ddBlockedMsg').textContent = m;
    _cancelPhrase();
    _nudgeEnd();
    _mix = null;
  } else {
    _listDirty = true;
    if (!_rc) _acquireCue();
  }
  $('#djDesk')?.classList.toggle('dd-is-blocked', !!reason);
}

function _badgeFor(key) {
  const info = _info;
  if (_mix && key === _mix.from) return ['OUT', 'out'];
  if (key === info.active) return ['LIVE', 'live'];
  if (info.fading === key) return ['OUT', 'out'];
  // Without a headphone output the loaded deck is ready, not being listened to.
  if (info.loan === key) return info.items[key] ? (_cueOff() ? ['READY', 'next'] : ['CUE', 'cue']) : ['FREE', 'free'];
  return info.items[key] ? ['NEXT', 'next'] : ['FREE', 'free'];
}

function _energyHtml(level, energy) {
  if (level == null) return '';
  let bars = '';
  for (let i = 1; i <= 5; i++) bars += i <= level ? '<i class="on"></i>' : '<i></i>';
  const pct = fin(Number(energy)) ? Math.round(Number(energy) * 100) : null;
  return `<span class="energy-badge" data-level="${level}" title="${pct != null ? `Energy ${pct} %` : 'Energy'}" aria-label="Energy ${level} of 5">${bars}</span>`;
}

function _syncDeckStatic(key) {
  const ui = _ui[key];
  if (!ui) return;
  const info = _info;
  const item = info.items[key];
  const data = _data(key);
  const [badge, cls] = _badgeFor(key);
  const live = info.active;
  const rel = (key !== live && data && data.camelot) ? dm.camelotRelation(_data(live)?.camelot, data.camelot) : null;
  const sig = [_ik(item), item && item.image, badge, data ? `${data.bpm}|${data.tempo_feel}|${data.camelot}|${data.energy}|${data.feature_version}` : '-', rel, key === info.loan].join('§');
  ui.root.classList.toggle('is-live', cls === 'live');
  ui.root.classList.toggle('is-empty', !item);
  if (sig === ui.sig) return;
  ui.sig = sig;
  ui.badge.textContent = badge;
  ui.badge.className = 'dd-badge dd-badge-' + cls;
  ui.name.textContent = item ? (item.name || '') : (key === info.loan ? 'Free deck — load a track' : 'Free deck');
  ui.artist.textContent = item ? (item.artist || '') : '';
  setArt(ui.art, item ? item.image : '');
  ui.keyEl.textContent = data && data.camelot ? data.camelot : '';
  ui.keyEl.title = data && data.key ? `Key ${data.key}` : 'Key';
  ui.keyEl.className = 'dd-key' + (rel ? ' rel-' + rel : '');
  if (rel) ui.keyEl.title += ` · ${{ same: 'same key', relative: 'relative key', adjacent: 'next on the wheel', energy: 'two steps on the wheel', clash: 'clashes with the live track' }[rel]}`;
  ui.energy.innerHTML = data ? _energyHtml(energyLevel(data), data.energy) : '';
  ui.bpmBase = data && fin(Number(data.bpm)) ? Number(data.bpm) : null;
  const felt = data ? Number(displayBpm(data)) : NaN;
  ui.feltRatio = ui.bpmBase && fin(felt) && Math.abs(felt - ui.bpmBase) > 0.5 ? felt / ui.bpmBase : null;
}

function _syncMode() {
  const manual = !!(_info && _info.manual);
  for (const b of document.querySelectorAll('#ddMode button[data-v]')) {
    const on = (b.dataset.v === 'manual') === manual;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  }
  $('#djDesk')?.classList.toggle('dd-manual', manual);
}

function _syncTransport() {
  const info = _info;
  const next = $('#ddNext');
  if (next) {
    let txt = '';
    const loanIdx = info.loan && info.items[info.loan] ? _indexOf(info.loan) : -1;
    const ni = info.deskNext != null ? info.deskNext : info.next;
    if (_mix) txt = `Mixing ${_mix.from} → ${_mix.to} by hand`;
    else if (info.crossfading) txt = 'The player is mixing…';
    else if (loanIdx >= 0 && loanIdx === ni) txt = `Ready on ${info.loan}: ${info.items[info.loan].name || ''}`;
    else if (info.loan && info.items[info.loan]) {
      // The deck holds a track the player will NOT take: say what really comes next.
      const up = ni != null && _queue()[ni] ? _queue()[ni].name || '' : '';
      txt = `On ${info.loan}: ${info.items[info.loan].name || ''}`
        + (up ? ` · ${info.manual ? 'Next' : 'Auto plays next'}: ${up}` : ' · nothing queued after this track');
    }
    else if (ni != null && _queue()[ni]) txt = `Next: ${_queue()[ni].name || ''}`;
    else txt = 'Nothing queued after this track';
    if (info.manual && !_mix && !info.crossfading) txt += ' · Manual';
    next.textContent = txt;
  }
  const mixNow = $('#ddMixNow');
  if (mixNow) mixNow.disabled = !!(info.crossfading || info.busy || _mix || info.playing === false);
  const ph = $('#ddMixPhrase');
  if (ph && !_phrase) ph.disabled = !!(info.crossfading || info.busy || _mix || info.playing === false);
}

function _syncFader() {
  const f = $('#ddXfader');
  if (!f) return;
  const info = _info;
  const theirs = _rc && !_rc.link.holds('fader');
  if (!_mix && !_faderDrag && (!_rc || theirs)) f.value = String(dm.sideOf(info.active) * 1000);
  // A mix driven on the desk's device (or by another controller): the fader follows it.
  if (_mix && theirs) f.value = String((_mix.from === 'A' ? _mix.t : 1 - _mix.t) * 1000);
  f.disabled = !!(info.crossfading && !info.mixing);
  const gains = $('#ddXfGains');
  if (gains) {
    let gA, gB;
    if (_mix) { const g = dm.faderGains(_mix.t); gA = _mix.from === 'A' ? g.out : g.in; gB = _mix.from === 'B' ? g.out : g.in; }
    else { gA = info.active === 'A' ? 1 : 0; gB = info.active === 'B' ? 1 : 0; }
    gains.children[0].style.width = `${Math.round(gA * 50)}%`;
    gains.children[1].style.width = `${Math.round(gB * 50)}%`;
  }
}

function _status(msg, ms = 3500) {
  const el = $('#ddStatus');
  if (!el) return;
  el.textContent = msg || '';
  clearTimeout(_statusTimer);
  // A phone shows the sentence on its own line (djdesk.css): give it time to be read.
  if (ms && window.matchMedia && window.matchMedia('(max-width: 640px)').matches) ms = Math.max(ms, 6000);
  if (msg && ms) _statusTimer = setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, ms);
}

// ───────────────────────── per frame ─────────────────────────

function _frame(ts) {
  _raf = store.deskOpen ? requestAnimationFrame(_frame) : 0;
  if (!_raf) return;
  if (ts - _lastInfoAt >= INFO_MS) { _lastInfoAt = ts; _refreshInfo(); }
  if (_blocked || !_info) return;
  if (_rc) _phraseLabel();
  if (ts - _lastListAt >= LIST_MS) { _lastListAt = ts; _renderLists(); }
  for (const k of KEYS) _drawDeck(k);
  _phraseTick();
  _meters();
}

function _meters() {
  if (typeof cuebus.cueLevels !== 'function' || !_cueHeld) return;
  let lv;
  try { lv = cuebus.cueLevels(); } catch { return; }
  const m = $('#ddMeterMaster'), c = $('#ddMeterCue');
  const pct = (v) => `${Math.round(Math.min(1, Math.sqrt(Math.max(0, v || 0)) * 1.6) * 100)}%`;
  if (m) m.style.width = pct(lv.master);
  if (c) c.style.width = pct(lv.cue);
}

function _fit(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

const COL = {
  lane: 'rgba(255,255,255,0.035)', played: 'rgba(162,230,64,0.55)', rest: 'rgba(238,238,245,0.42)',
  beat: 'rgba(255,255,255,0.22)', bar: 'rgba(255,255,255,0.55)', phrase: '#A2E640', head: '#ffffff',
  cue: '#ff9f43', target: '#ffd24d',
};

function _drawDeck(key) {
  const ui = _ui[key];
  if (!ui) return;
  const info = _info;
  const el = _el(key);
  const item = info.items[key];
  const pos = item && el ? (el.currentTime || 0) : 0;
  const rate = el && el.playbackRate > 0 ? el.playbackRate : 1;
  const dur = item ? _dur(key) : 0;
  const data = item ? _data(key) : null;
  const wave = item ? _waveFor(item) : null;

  ui.elapsed.textContent = dm.formatTime(pos, { tenths: true });
  ui.remain.textContent = dm.formatRemaining(pos, dur, rate);
  ui.pitchRead.textContent = dm.formatPitch(rate);
  if (document.activeElement !== ui.pitch && !ui.pitchDrag && !_rc?.link.holds('rate_' + key)) {
    const p = dm.rateToPct(rate);
    if (Math.abs(p) > _range[key]) _setRange(key, SYNC_MAX_PCT);
    ui.pitch.value = String(p);
  }
  if (ui.bpmBase) {
    const b = ui.bpmBase * rate;
    const felt = ui.feltRatio ? ` <small title="Felt tempo">felt ${Math.round(b * ui.feltRatio)}</small>` : '';
    const html = `<b>${b.toFixed(1)}</b> BPM${felt}`;
    if (ui.bpmHtml !== html) { ui.bpmHtml = html; ui.bpm.innerHTML = html; }
  } else if (ui.bpmHtml !== '') { ui.bpmHtml = ''; ui.bpm.innerHTML = item ? '<span class="dd-dim">no BPM</span>' : ''; }
  const playing = !!(item && el && !el.paused);
  if (ui.playing !== playing) {
    ui.playing = playing;
    ui.play.innerHTML = playing
      ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    ui.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }
  const cue = item ? _cues.get(`${key}|${_ik(item)}`) : undefined;
  _drawZoom(ui, pos, data, wave, cue, key);
  _drawOverview(ui, pos, dur, wave, cue, key);
}

function _lowerBound(arr, t) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < t) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Beats and bars of a track over its whole length (the analysis often covers only part
 *  of it), cached per DJ-data object and rebuilt when the known length grows. */
function _gridOf(data, dur) {
  if (!data || !Array.isArray(data.beat_grid) || !data.beat_grid.length) return null;
  const to = Math.max(dur || 0, data.beat_grid[data.beat_grid.length - 1] + 30);
  let g = _barsOf.get(data);
  if (!g || g.to < to - 1) {
    const bpm = Number(data.bpm);
    g = { to, beats: dm.beatTimes(data.beat_grid, bpm, 0, to), bars: dm.barTimes(data.downbeats, data.beat_grid, bpm, 0, to) };
    _barsOf.set(data, g);
  }
  return g;
}

function _drawZoom(ui, pos, data, wave, cue, key) {
  const f = _fit(ui.zoom);
  if (!f) return;
  const { ctx, w, h } = f;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = COL.lane;
  ctx.fillRect(0, 0, w, h);
  const span = w < 420 ? 8 : 12;                 // track seconds across the lane
  const t0 = pos - span / 2, t1 = pos + span / 2;
  const X = (t) => ((t - t0) / span) * w;
  if (wave && wave.state === 'ok') {
    const n = Math.max(1, Math.floor(w / 3));
    const bars = wave.barsFor(wave.peaks, wave.rate, t0, t1, n);
    const bw = w / n;
    for (let i = 0; i < n; i++) {
      const v = bars[i];
      if (!v) continue;
      const bh = Math.max(1, v * h * 0.92);
      ctx.fillStyle = (t0 + (i + 0.5) * (span / n)) < pos ? COL.played : COL.rest;
      ctx.fillRect(i * bw, (h - bh) / 2, Math.max(1, bw - 1), bh);
    }
  }
  const g = _gridOf(data, _dur(key));
  if (g) {
    for (let i = _lowerBound(g.beats, t0); i < g.beats.length && g.beats[i] <= t1; i++) {
      const x = X(g.beats[i]);
      ctx.fillStyle = COL.beat;
      ctx.fillRect(x, 0, 1, h * 0.18);
      ctx.fillRect(x, h * 0.82, 1, h * 0.18);
    }
    for (let i = _lowerBound(g.bars, t0); i < g.bars.length && g.bars[i] <= t1; i++) {
      const phrase = i % 8 === 0;   // bars count from the first bar of the track, as nextPhrase does
      ctx.fillStyle = phrase ? COL.phrase : COL.bar;
      ctx.fillRect(X(g.bars[i]) - (phrase ? 1 : 0.5), 0, phrase ? 2 : 1, h);
    }
  } else if (!wave || wave.state !== 'ok') {
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(_info.items[key] ? 'No waveform or beat grid for this track' : '', w / 2, h / 2 + 4);
  }
  if (_phrase && _phrase.key === key && _phrase.boundary >= t0 && _phrase.boundary <= t1) {
    ctx.fillStyle = COL.target;
    ctx.fillRect(X(_phrase.boundary) - 1.5, 0, 3, h);
  }
  if (fin(cue) && cue >= t0 && cue <= t1) {
    const x = X(cue);
    ctx.fillStyle = COL.cue;
    ctx.fillRect(x - 1, 0, 2, h);
    ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 7); ctx.closePath(); ctx.fill();
  }
  ctx.fillStyle = COL.head;
  ctx.fillRect(w / 2 - 1, 0, 2, h);
}

function _drawOverview(ui, pos, dur, wave, cue, key) {
  const f = _fit(ui.over);
  if (!f) return;
  const { ctx, w, h } = f;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = COL.lane;
  ctx.fillRect(0, 0, w, h);
  const total = dur || (wave && wave.duration) || 0;
  if (!total) return;
  const px = Math.min(w, (pos / total) * w);
  if (wave && wave.state === 'ok') {
    const n = Math.max(1, Math.floor(w / 2));
    const bars = wave.barsFor(wave.peaks, wave.rate, 0, total, n);
    const bw = w / n;
    for (let i = 0; i < n; i++) {
      const bh = Math.max(1, bars[i] * h);
      ctx.fillStyle = i * bw < px ? COL.played : COL.rest;
      ctx.fillRect(i * bw, h - bh, Math.max(1, bw - 0.5), bh);
    }
  } else {
    ctx.fillStyle = COL.played;
    ctx.fillRect(0, h - 3, px, 3);
  }
  if (_phrase && _phrase.key === key) { ctx.fillStyle = COL.target; ctx.fillRect((_phrase.boundary / total) * w - 1, 0, 2, h); }
  if (fin(cue)) { ctx.fillStyle = COL.cue; ctx.fillRect((cue / total) * w - 1, 0, 2, h); }
  ctx.fillStyle = COL.head;
  ctx.fillRect(px - 1, 0, 2, h);
}

// ───────────────────────── waveform data ─────────────────────────

function _waveFor(item) {
  const k = _ik(item);
  let w = _wave.get(k);
  if (w && w.state === 'none' && Date.now() - w.at > 120000) { _wave.delete(k); w = null; }
  if (w) return w;
  if (_wave.size >= WAVE_CACHE_MAX) _wave.delete(_wave.keys().next().value);
  w = { state: 'loading', at: Date.now() };
  _wave.set(k, w);
  _loadWave(item, w);
  return w;
}

async function _loadWave(item, w) {
  try {
    const mc = await import('./mixcut.js');
    const q = new URLSearchParams({ name: item.name || '', artist: item.artist || '' });
    const d = await apiJson(`/api/desk/waveform?${q}`);
    if (d && d.peaks) {
      w.peaks = mc.decodePeaks(d.peaks);
      w.rate = 1 / (Number(d.step) || 0.1);
      w.duration = Number(d.duration) || w.peaks.length / w.rate;
      w.barsFor = mc.barsFor;
      w.state = w.peaks.length ? 'ok' : 'none';
      w.at = Date.now();
      return;
    }
  } catch { /* no endpoint / no audio: the lane shows the beat grid only */ }
  w.state = 'none';
  w.at = Date.now();
}

// ───────────────────────── deck actions ─────────────────────────

/** A deck the desk may drive: the live one, the lent one, or either side of its own mix. */
function _canDrive(key, what) {
  const info = _info;
  if (!info || _blocked) return false;
  if (info.crossfading && !info.mixing) { showToast('Wait until the player finishes its transition', true); return false; }
  if (!info.items[key]) { showToast(`Deck ${key} is empty — load a track from the queue`, true); return false; }
  if (key !== info.active && key !== info.loan && !(_mix && key === _mix.from)) {
    showToast(`Deck ${key} is the player's — ${what || 'try again'} after its transition`, true);
    return false;
  }
  return true;
}

function _togglePlay(key) {
  if (!_canDrive(key, 'play it')) return;
  const el = _el(key);
  if (!el) return;
  try { if (_graph && _graph.ctx && _graph.ctx.state !== 'running') _graph.ctx.resume(); } catch {}
  if (key === _info.active) {
    // The live deck goes through the player's own play / pause: it settles a running
    // transition, stops a pending retry, and tells the Android shell and the media
    // session — a bare el.pause() mid-mix said "paused" while the other deck played.
    const b = document.getElementById('playerPlayPause');
    if (b) b.click();
    return;
  }
  if (_mix && key === _mix.from) {
    // Stopping the outgoing deck of a hand mix = finishing the mix on the new deck.
    const to = _mix.to;
    _mix = null;
    try { _eng.deskEndMix(true); } catch {}
    const f = $('#ddXfader');
    if (f) f.value = String(dm.sideOf(to) * 1000);
    _status(`Deck ${to} is live`);
    _listDirty = true;
    _refreshInfo();
    return;
  }
  if (el.paused) el.play().catch(() => {}); else el.pause();     // the lent deck: the desk's own
}

function _setCue(key) {
  const item = _info && _info.items[key];
  const el = _el(key);
  if (!item || !el) { showToast(`Deck ${key} is empty`, true); return; }
  const t = el.currentTime || 0;
  _cues.set(`${key}|${_ik(item)}`, t);
  _status(`Cue ${key} set at ${dm.formatTime(t, { tenths: true })}`);
}

function _togglePlayTo(key, on) {
  const el = _el(key);
  if (on !== undefined && el && on === !el.paused) return;
  _togglePlay(key);
}

function _jumpCue(key) {
  const item = _info && _info.items[key];
  if (!item) { showToast(`Deck ${key} is empty`, true); return; }
  const t = _cues.get(`${key}|${_ik(item)}`);
  if (!fin(t)) { _setCue(key); return; }
  if (!_canDrive(key, 'jump')) return;
  if (!_eng.deskSeek(key, t)) showToast('The player cannot move this deck right now', true);
}

function _setRate(key, rate, quiet) {
  if (!_eng) return false;
  let ok = false;
  try { ok = _eng.deskSetRate(key, rate); } catch { ok = false; }
  if (!ok && !quiet) showToast('The player owns the tempo during its transition', true);
  return ok;
}

// Key lock: off by default — with it Chromium clicks whenever the tempo leaves or returns
// to the original (see deskSetKeyLock in player_v3.js). One setting for both decks.
function _keyLockOn() { try { return localStorage.getItem('ms_desk_keylock') === '1'; } catch { return false; } }
function _applyKeyLock() {
  const on = _keyLockOn();
  try { if (_eng && typeof _eng.deskSetKeyLock === 'function') _eng.deskSetKeyLock(on); } catch {}
  for (const k of KEYS) {
    const b = _ui[k] && _ui[k].keylock;
    if (!b) continue;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}
function _toggleKeyLock(want) {
  try { localStorage.setItem('ms_desk_keylock', (want ?? !_keyLockOn()) ? '1' : '0'); } catch {}
  _applyKeyLock();
}

function _setRange(key, r) {
  _range[key] = r;
  const ui = _ui[key];
  if (!ui) return;
  ui.pitch.min = String(-r);
  ui.pitch.max = String(r);
  ui.rangeBtn.textContent = `±${r}`;
}

function _pitchBy(key, delta) {
  if (!_canDrive(key, 'change its tempo')) return;
  const el = _el(key);
  const rate = dm.clamp((el ? el.playbackRate : 1) + delta, 1 - SYNC_MAX_PCT / 100, 1 + SYNC_MAX_PCT / 100);
  _setRate(key, rate);
}

function _nudgeStart(key, dir, via) {
  if (_nudge) _nudgeEnd();
  if (!_info || !_info.items[key]) return;
  if (key !== _info.active && key !== _info.loan) return;
  const el = _el(key);
  if (!el) return;
  const base = el.playbackRate || 1;
  if (_setRate(key, base * (1 + dir * NUDGE), true)) _nudge = { key, base, via, dir };
}

function _nudgeEnd(via) {
  if (!_nudge || (via && _nudge.via !== via)) return;
  const { key, base } = _nudge;
  _nudge = null;
  _setRate(key, base, true);
}

function _sync(slave) {
  const master = other(slave);
  const info = _info;
  if (!info || _blocked) return;
  if (!info.items[slave] || !info.items[master]) { showToast('Load a track on both decks first', true); return; }
  if (!_canDrive(slave, 'sync it')) return;
  const ds = _data(slave), dmst = _data(master);
  if (!ds || !ds.bpm || !dmst || !dmst.bpm) { showToast('One of the tracks has no BPM yet', true); return; }
  const es = _el(slave), em = _el(master);
  if (!es || !em) return;
  const r = dm.syncRate(Number(dmst.bpm), em.playbackRate || 1, Number(ds.bpm));
  if (!r) return;
  const pct = dm.rateToPct(r.rate);
  if (Math.abs(pct) > SYNC_MAX_PCT) { showToast(`Tempos too far apart to sync (${dm.formatPitch(r.rate)})`, true); return; }
  if (!_setRate(slave, r.rate)) return;
  if (Math.abs(pct) > _range[slave]) _setRange(slave, SYNC_MAX_PCT);
  if (slave === info.active) { _status('Tempo synced. The beat is moved only on the deck that is not live.'); return; }
  if (es.paused || em.paused) { _status('Tempo synced. Play both decks to line up the beat.'); return; }
  const shift = dm.phaseShift(
    { grid: dmst.beat_grid, pos: em.currentTime, rate: em.playbackRate || 1, bpm: Number(dmst.bpm) },
    { grid: ds.beat_grid, pos: es.currentTime, rate: r.rate, bpm: Number(ds.bpm) },
  );
  if (shift != null && Math.abs(shift) > 0.004) _eng.deskSeek(slave, Math.max(0, es.currentTime + shift));
  _status(`Deck ${slave} synced to deck ${master}`);
}

function _seekFraction(key, frac) {
  if (!_canDrive(key, 'seek')) return;
  const dur = _dur(key);
  if (!dur) return;
  if (!_eng.deskSeek(key, dm.clamp(frac, 0, 1) * dur)) showToast('The player cannot move this deck right now', true);
}

// ───────────────────────── transport ─────────────────────────

function _mixNow() {
  const info = _info;
  if (!_eng || !info || _blocked) return false;
  if (_mix) { showToast('Finish the crossfader mix first', true); return false; }
  // Ask the engine as it is NOW (the cached info is up to 200 ms old): a refused mix
  // must not leave the deck's track bound as next behind the user's back.
  let fresh = info;
  try { fresh = _eng.deskInfo() || info; } catch {}
  if (fresh.blocked || fresh.crossfading || fresh.busy || fresh.mixing || fresh.playing === false) {
    showToast(fresh.playing === false && !fresh.crossfading && !fresh.busy ? 'The live deck is not playing' : 'The player cannot mix right now', true);
    return false;
  }
  let startAt = null;
  let rebound = false;
  let fromStart = false;      // the cue position cannot be used (see below)
  const prevNext = fresh.deskNext;
  const prep = fresh.loan;
  if (prep && fresh.items[prep]) {
    _info = fresh;
    _ensureQueued(prep);
    const idx = _indexOf(prep);
    if (idx >= 0 && idx !== fresh.index) {
      try { rebound = !!_eng.deskSetNext(idx); } catch { rebound = false; }
      const el = _el(prep);
      if (el && el.currentTime > 0.5) startAt = el.currentTime;
      // The engine starts the incoming track at startAt only from a downloaded copy. A
      // headphone preview does not download (warm:false); Load does.
      const it = fresh.items[prep];
      if (startAt != null && !getCachedUrl(_decode(it.name || ''), _decode(it.artist || ''), it.id)) fromStart = true;
    }
  }
  let ok = false;
  try { ok = _eng.deskMixNow(startAt != null ? { startAt } : {}); } catch { ok = false; }
  if (!ok) {
    if (rebound) { try { _eng.deskSetNext(prevNext ?? null); } catch {} }
    showToast(fresh.next == null && !rebound ? 'Nothing to mix into — the queue ends here' : 'The player cannot mix right now', true);
    return false;
  }
  _status(fromStart ? 'Mixing in from the track’s start — the cue position needs the track downloaded (Load downloads it)'
    : 'Mixing into the next track…', fromStart ? 6000 : 3500);
  _listDirty = true;
  return true;
}

/** The engine keys its download cache by the decoded name (player_v3 _decodeEntities). */
function _decode(s) {
  if (!s || !s.includes('&')) return s;
  const t = document.createElement('textarea');
  t.innerHTML = s;
  return t.value;
}

function _togglePhrase() {
  if (_phrase) { _cancelPhrase('Phrase mix cancelled'); return; }
  const info = _info;
  if (!info || _blocked) return;
  if (_mix || info.crossfading) { showToast('A transition is already running', true); return; }
  const key = info.active;
  const el = _el(key);
  const d = _data(key);
  if (!el || el.paused) { showToast('The live deck is not playing', true); return; }
  const p = d ? dm.nextPhrase(el.currentTime, { downbeats: d.downbeats, beatGrid: d.beat_grid, bpm: Number(d.bpm) }) : null;
  if (!p) { showToast('No beat grid for the live track — use Mix now', true); return; }
  const dur = _dur(key);
  if (dur && p.at >= dur - 1) { showToast('The track ends before its next phrase — use Mix now', true); return; }
  _phrase = { key, item: info.items[key], at: p.at, boundary: p.boundary, timer: setInterval(_phraseTick, 50) };
  $('#ddMixPhrase')?.classList.add('armed');
  _phraseTick();
}

function _cancelPhrase(msg) {
  if (!_phrase) return;
  clearInterval(_phrase.timer);
  _phrase = null;
  const b = $('#ddMixPhrase');
  if (b) { b.classList.remove('armed'); b.textContent = 'Mix on phrase'; }
  if (msg) _status(msg);
}

function _phraseTick() {
  const p = _phrase;
  if (!p || !store.deskOpen || _rc) return;
  let info = _info;
  if (_eng) { try { info = _eng.deskInfo(); } catch {} }
  if (!info || info.active !== p.key || info.items[p.key] !== p.item || info.crossfading || _blocked) {
    _cancelPhrase('Phrase mix cancelled — the live track changed');
    return;
  }
  const el = _el(p.key);
  if (!el) return;
  const pos = el.currentTime || 0;
  const rate = el.playbackRate > 0 ? el.playbackRate : 1;
  const d = _data(p.key);
  if (pos >= p.at) {
    if (pos - p.at < 1.5) {
      _cancelPhrase();
      _info = info;
      _mixNow();
      return;
    }
    // A seek jumped over the trigger: aim at the phrase after it instead.
    const n = d ? dm.nextPhrase(pos, { downbeats: d.downbeats, beatGrid: d.beat_grid, bpm: Number(d.bpm) }) : null;
    if (!n) { _cancelPhrase('Phrase mix cancelled'); return; }
    p.at = n.at; p.boundary = n.boundary;
  } else if (d && p.at - pos > 60) {
    // A seek back: the nearest phrase may be much closer now.
    const n = dm.nextPhrase(pos, { downbeats: d.downbeats, beatGrid: d.beat_grid, bpm: Number(d.bpm) });
    if (n && n.at < p.at) { p.at = n.at; p.boundary = n.boundary; }
  }
  const b = $('#ddMixPhrase');
  if (b) b.textContent = `Mix in ${((p.at - pos) / rate).toFixed(1)} s · cancel`;
}

function _setManual(on) {
  if (!_eng || _blocked) return;
  try { _eng.deskSetManual(!!on); } catch {}
  _refreshInfo();
  _status(on ? 'Manual: only you start a transition. A track that ends still goes on to the next one.' : 'Auto: the player mixes into the next track by itself.', 5000);
}

// ───────────────────────── crossfader ─────────────────────────

function _onFader(x) {
  const info = _info;
  const f = $('#ddXfader');
  if (!_eng || !info || _blocked) return;
  if (!_mix) {
    const live = info.active;
    const t = dm.mixAmount(x, live);
    if (t < 0.02) return;
    const prep = info.loan;
    const snap = (msg) => { if (f) f.value = String(dm.sideOf(live) * 1000); _faderDrag = false; if (msg) showToast(msg, true); };
    if (info.crossfading) { snap('Wait until the player finishes its transition'); return; }
    if (prep) _ensureQueued(prep);
    if (!prep || !info.items[prep] || _indexOf(prep) < 0) { snap('Load a track onto the free deck first'); return; }
    const el = _el(prep);
    if (el && el.paused) { el.play().catch(() => {}); }
    let ok = false;
    try { ok = _eng.deskBeginMix(); } catch { ok = false; }
    if (!ok) { snap(el && el.paused ? 'Press play on the free deck first' : 'The player cannot start a mix right now'); return; }
    _cancelPhrase();
    _mix = { from: live, to: prep, t };
    _eng.deskMixLevel(t);
    _status(`Mixing ${live} → ${prep}`);
    _listDirty = true;
    _refreshInfo();
    return;
  }
  const t = dm.mixAmount(x, _mix.from);
  _mix.t = t;
  if (t >= 0.995) {
    const to = _mix.to;
    _mix = null;
    _eng.deskEndMix(true);
    if (f) f.value = String(dm.sideOf(to) * 1000);
    _status(`Deck ${to} is live`);
    _listDirty = true;
    _refreshInfo();
  } else if (t <= 0.005) {
    const from = _mix.from;
    _mix = null;
    _eng.deskEndMix(false);
    if (f) f.value = String(dm.sideOf(from) * 1000);
    _status('Mix taken back');
    _listDirty = true;
    _refreshInfo();
  } else {
    _eng.deskMixLevel(t);
    _syncFader();
  }
}

function _faderStep(dir) {
  const f = $('#ddXfader');
  if (!f || f.disabled) return;
  const v = dm.clamp(Number(f.value) + dir * 100, 0, 1000);
  f.value = String(v);
  if (_rc) _rc.link.release('fader', v / 1000);
  else _onFader(v / 1000);
}

// ───────────────────────── lists ─────────────────────────

async function _hydrate() {
  const q = _queue();
  if (!q.length || _hydratedFor === q) return;
  _hydratedFor = q;
  try { await hydrateBpmByName(q); } catch {}
  browser.render(true);
}

/** Queue rows a deck other than the live one holds: {queue index: deck letter}. */
function _loadedRows() {
  const out = {};
  for (const k of KEYS) { const i = _indexOf(k); if (i >= 0 && _info && k !== _info.active) out[i] = k; }
  return out;
}

function _renderLists(force) {
  if (!_info) return;
  if (_hydratedFor !== _queue()) _hydrate();
  browser.render(force || _listDirty);
  _listDirty = false;
}

/** A track taken from outside the queue goes INTO the queue before it can be mixed. */
function _ensureQueued(key) {
  const item = _info && _info.items[key];
  if (!item || _indexOf(key) >= 0) return;
  try { if (_eng.deskInsert(item) != null) _info = _eng.deskInfo(); } catch {}
}

function _addRow(item) {
  if (!_eng || _blocked) return;
  const k = browserKey(item);
  const from = store.shuffleEnabled ? 0 : Math.max(0, store.playerIndex);
  if (store.playerQueue.slice(from).some((t) => browserKey(t) === k)) { showToast('Already in the queue'); return; }
  let at = null;
  try { at = _eng.deskInsert(item); } catch { at = null; }
  if (at == null) showToast('Cannot add that to the queue', true); else _status(`Added to the queue: ${item.name || ''}`);
  _listDirty = true;
}

async function _loadToFree(item, idx = null, say = showToast) {
  const info = _info;
  if (!_eng || !info || _blocked || !item) return;
  if (idx === info.index) { say('That track is playing', true); return; }
  if (_mix) { say('Finish the crossfader mix first', true); return; }
  let key = info.loan;
  if (!key) { try { key = _eng.deskLend(); } catch { key = null; } }
  if (!key) {
    let b = null;
    try { b = _eng.deskInfo().blocked; } catch {}
    say(b === 'rec' ? 'Not available while a recommendation plays' : 'The free deck is busy — try again after the transition', true);
    return;
  }
  // A cue preview that sat on this deck is replaced by the desk's own load.
  try { const pv = cuebus.previewState && cuebus.previewState(); if (pv && pv.key === key) cuebus.stopPreview(); } catch {}
  if (!_eng.deskInfo().loan) { try { key = _eng.deskLend(); } catch { key = null; } if (!key) return; }
  if (_cueApi() && _cueMode() !== 'off') {
    // A device that turned the headphones down is not rung again by a load.
    if (!_cueHeld && !(cuebus.cueStatus && cuebus.cueStatus().refused)) await _acquireCue();
    cuebus.setDeckCue(key, true);
    _syncCueUi();
  }
  _status(`Loading on deck ${key}…`, 0);
  let ok = false;
  // warm: this track is prepared to be MIXED — its file is fetched whole for the transition.
  try { ok = await _eng.deskLoad(item, { index: idx, play: true, warm: true }); } catch { ok = false; }
  if (!store.deskOpen) return;
  const bound = ok ? _bindLoaded(key) : false;
  _status(ok ? `Deck ${key}: ${item.name || ''}${bound ? ' — plays next' : ''}` : '');
  if (!ok) say('Could not load the track', true);
  _listDirty = true;
  _refreshInfo();
  return ok;
}

/** What Load puts on the free deck is what plays next — in Auto (the transition takes it)
 *  and in Manual (a track that ends goes on to it). Only a queue row can be bound: a track
 *  from outside the queue joins it when it is mixed (Mix now / crossfader), and until then
 *  the mixer says what Auto will really play. The next it replaced comes back when the
 *  deck is given back unused (_unbindLoaded). */
function _bindLoaded(deck) {
  let fresh;
  try { fresh = _eng.deskInfo(); } catch { return false; }
  _info = fresh;
  // Under shuffle a bind moves the saved permutation, which giving the deck back cannot
  // undo: Load leaves the next alone there (the mixer says what Auto plays next).
  if (store.shuffleEnabled) return false;
  let idx = _indexOf(deck);
  if (idx < 0 || idx === fresh.index) return false;
  const q = store.playerQueue;
  if (idx < fresh.index) {
    // An already-played row (History tab, or the same song earlier in the queue): binding
    // it would send the player back and replay everything after it. Only a later copy of
    // the same song may be bound.
    const held = (fresh.items && fresh.items[deck]) || q[idx];
    const k = held ? browserKey(held) : null;
    idx = k ? q.findIndex((t, i) => i > fresh.index && t && browserKey(t) === k) : -1;
    if (idx < 0) return false;
  }
  // A second Load keeps the next the FIRST one replaced.
  const prev = _loadBind ? _loadBind.prev : (fresh.deskNext != null ? q[fresh.deskNext] || null : null);
  let ok = false;
  try { ok = !!_eng.deskSetNext(idx); } catch { ok = false; }
  _loadBind = ok ? { item: q[idx], prev } : null;
  return ok;
}

/** The loaded deck went back unused: the next Load chose is undone, if it still stands.
 *  Not for a device that turns into a silent remote or a cast sender: restoring the next
 *  would warm (prefetch) a track this device is not going to play. */
function _unbindLoaded(reason) {
  const b = _loadBind;
  _loadBind = null;
  if (!b || !_eng || reason === 'remote' || reason === 'cast') return;
  let fresh;
  try { fresh = _eng.deskInfo(); } catch { return; }
  const q = store.playerQueue;
  if (fresh.deskNext == null || q[fresh.deskNext] !== b.item) return;   // already played, or the user picked another
  const back = b.prev ? q.indexOf(b.prev) : -1;
  try { _eng.deskSetNext(back >= 0 && back !== fresh.index ? back : null); } catch {}
}

async function _cueRow(item, idx = null, say = showToast) {
  if (!item) return;
  if (typeof cuebus.previewItem !== 'function') { _loadToFree(item, idx, say); return; }
  const pv = cuebus.previewState ? cuebus.previewState() : null;
  if (pv && pv.item === item) { cuebus.stopPreview(); _listDirty = true; return; }
  if (_mix) { say('Finish the crossfader mix first', true); return; }
  await cuebus.previewItem(item, { index: idx });
  _listDirty = true;
}

function _setNext(item, idx = null) {
  if (!_eng || _blocked || !item) return;
  let ok = false;
  try {
    if (idx == null) idx = _eng.deskInsert(item, { asNext: true });
    ok = idx != null && _eng.deskSetNext(idx);
  } catch { ok = false; }
  if (ok) { _loadBind = null; _status(`Plays next: ${item.name || ''}`); } else showToast('Cannot set that as next', true);
  _listDirty = true;
}

function _rowAction(act, item, idx) {
  _cmd(act === 'cue' ? 'cueRow' : act, { item, qi: idx });
}

// ───────────────────────── one table of intentions ─────────────────────────
// A control pressed here and one pressed on another device end in the same function.

const _DO = {
  play: ({ key, on }) => _togglePlayTo(key, on),
  cue: ({ key }) => _jumpCue(key),
  setcue: ({ key }) => _setCue(key),
  pfl: ({ key, on, say }) => _togglePfl(key, on, say),
  sync: ({ key }) => _sync(key),
  pitch0: ({ key }) => { if (_canDrive(key, 'change its tempo')) _setRate(key, 1); },
  keylock: ({ on }) => _toggleKeyLock(on),
  seek: ({ key, frac }) => _seekFraction(key, Number(frac)),
  mixNow: () => _mixNow(),
  phrase: ({ on }) => { if (on === undefined || on !== !!_phrase) _togglePhrase(); },
  manual: ({ on }) => _setManual(!!on),
  load: ({ item, qi, say }) => _loadToFree(item, qi ?? null, say),
  cueRow: ({ item, qi, say }) => _cueRow(item, qi ?? null, say),
  next: ({ item, qi }) => _setNext(item, qi ?? null),
  add: ({ item }) => _addRow(item),
  filters: ({ f }) => { deskdata.setFilters(parseFilters(JSON.stringify(f || {}))); _settingsChanged(); },
  pool: ({ v }) => { deskdata.setPoolKind(String(v)); _settingsChanged(); },
  lists: ({ ids }) => { deskdata.setChosenLists((ids || []).map(String)); _settingsChanged(); },
  outside: ({ on }) => { deskdata.setOutside(!!on); _settingsChanged(); },
  energy: ({ v }) => import('./djpanel.js').then((m) => { if (['auto', 'up', 'hold', 'down'].includes(v)) m.setEnergyDirection(v); }),
};

function _settingsChanged() {
  if (deskdata.outsideOn()) { try { _eng?.reachOutside?.(); } catch {} }
  browser.invalidate();
}

function _cmd(name, args = {}) {
  return _rc ? _sendCmd(name, args) : _DO[name](args);
}

// ───────────────────────── controlling another device ─────────────────────────

const _devName = (id) => deviceName(id);

/** A device of this user whose desk can be controlled: the one being remote controlled,
 *  else one that is playing. */
function _candidate() {
  const devs = store.remoteDevices || {};
  const ids = Object.keys(devs).filter((id) => id !== store.deviceId && devs[id].online && devs[id].desk_host);
  if (store.remoteTarget && ids.includes(store.remoteTarget)) return store.remoteTarget;
  return ids.find((id) => devs[id].playing) || null;
}

/** Offered instead of this device's desk only when this device is not the one playing. */
function _offer() {
  if (getPlayerEngine() === 'dj' && !store.remoteTarget && store.playerPlaying) return null;
  return _candidate();
}

function _showChooser(id) {
  _chooser = true;
  _blocked = null;
  const name = _devName(id);
  $('#ddBlocked').hidden = false;
  $('#ddMain').hidden = true;
  $('#ddBlockedTitle').textContent = `Control the desk on ${name}?`;
  $('#ddBlockedMsg').textContent = 'The music and the mix stay on that device. This one stays silent.';
  const go = $('#ddControlBtn'), here = $('#ddHereBtn');
  go.hidden = false;
  go.dataset.device = id;
  go.textContent = `Control desk on ${name}`;
  here.hidden = getPlayerEngine() !== 'dj' || !!store.remoteTarget;
  $('#djDesk').classList.add('dd-is-blocked');
}

function _hideChooser() {
  if (!_chooser) return;
  _chooser = false;
  for (const id of ['#ddControlBtn', '#ddHereBtn']) { const b = $(id); if (b) b.hidden = true; }
  const b = $('#ddBlocked'), m = $('#ddMain');
  if (b) b.hidden = true;
  if (m) m.hidden = false;
  $('#djDesk')?.classList.remove('dd-is-blocked');
}

async function _postDesk(body) {
  return apiJson('/api/remote/desk', {
    method: 'POST', body: { ...body, tab_id: store.tabId },
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
  });
}

function _resetView() {
  for (const k of KEYS) {
    const ui = _ui[k];
    if (ui) { ui.sig = ''; ui.bpmHtml = null; ui.playing = null; }
  }
  _info = null; _mix = null; _phrase = null; _faderDrag = false;
  _cues.clear(); _hydratedFor = null; _listDirty = true;
  $('#ddMixPhrase')?.classList.remove('armed');
  const ph = $('#ddMixPhrase');
  if (ph) { ph.textContent = 'Mix on phrase'; ph.disabled = false; }
}

export async function openRemoteDesk(hostId) {
  if (!hostId || hostId === store.deviceId) return;
  // This device's own desk goes first (the overlay and its history entry stay).
  if (store.deskOpen && !_rc && !_chooser) { _toggleHelp(false); _leaveLocal('remote'); } else _host?.end('remote');
  _leaveRemote();
  if (!_show()) return;
  _hideChooser();
  _blocked = null;
  _resetView();
  const rc = { hostId, name: _devName(hostId), queue: [], queueSeen: null, lostAt: 0, gest: new Map(), nudges: new Map() };
  _rc = rc;
  _silence();
  rc.link = createController({
    post: _postDesk, hostId,
    onState: () => { if (_rc === rc) { _refreshInfo(); } },
    onStatus: (status, reason) => { if (_rc === rc) _linkStatus(status, reason); },
    onFail: (msg) => _toast(msg, true),
  });
  $('#djDesk').classList.add('dd-remote');
  _linkStatus('joining');
  rc.link.start();
  try { _djmix = await import('./djmix.js'); } catch { _djmix = null; }
  if (_rc !== rc) return;
  if (!_raf) _raf = requestAnimationFrame(_frame);
}

/** A controller makes no sound: its player is paused, and the engines refuse to start it
 *  while `store.deskControlling`. Queue, saved state and mirrors are not touched. */
function _silence() {
  store.deskControlling = true;
  getPlayerModule().then((m) => { if (store.deskControlling) m.silenceForRemote?.(); }).catch(() => {});
}

function _leaveRemote() {
  const rc = _rc;
  if (!rc) return;
  _clearGestures();
  rc.link.stop();
  _rc = null;
  store.deskControlling = false;      // nothing resumes by itself: it stays paused
  _resetView();
  _blocked = null;
  const root = $('#djDesk');
  root?.classList.remove('dd-remote', 'dd-lost', 'dd-is-blocked');
  const banner = $('#ddLink'), b = $('#ddBlocked'), m = $('#ddMain'), again = $('#ddRejoinBtn');
  if (banner) banner.hidden = true;
  if (again) again.hidden = true;
  if (b) b.hidden = true;
  if (m) m.hidden = false;
  _status('');
  browser.invalidate();
}

const END_TEXT = {
  closed: (n) => `The desk was closed on ${n}.`,
  cast: (n) => `${n} started casting.`,
  remote: (n) => `${n} started controlling another device.`,
  classic: (n) => `${n} is not using the DJ player.`,
  noengine: (n) => `${n} is not using the DJ player.`,
  full: (n) => `Too many devices are controlling the desk on ${n}.`,
  gone: (n) => `${n} is no longer connected.`,
};

function _linkStatus(status, reason) {
  const rc = _rc;
  const root = $('#djDesk'), banner = $('#ddLink');
  root.classList.toggle('dd-lost', status === 'lost');
  if (banner) {
    banner.hidden = status !== 'lost' && status !== 'live';
    banner.textContent = status === 'lost' ? `Disconnected from ${rc.name} — reconnecting…` : `Controlling the desk on ${rc.name}`;
  }
  const again = $('#ddRejoinBtn');
  if (again) again.hidden = status !== 'ended';
  if (status === 'lost') {
    rc.lostAt = rc.link.serverNow();
    _clearGestures();
  } else if (status === 'live') rc.lostAt = 0;
  else if (status === 'joining') _showBlocked('rjoin');
  else if (status === 'ended') {
    store.deskControlling = false; // the link is over: this player is the user's again
    _clearGestures();
    _blocked = null;
    _showBlocked('rended', ['Desk control ended', (END_TEXT[reason] || END_TEXT.gone)(rc.name)]);
  }
}

/** The host's position, carried forward to now (frozen while the link is down). */
function _mirrorEl(key) {
  const p = _rc.link.mirror.pos?.[key];
  if (!p) return null;
  const now = _rc.lostAt || _rc.link.serverNow();
  let t = p.p + (p.paused ? 0 : Math.max(0, now - p.at) * p.r);
  if (p.d > 0) t = Math.min(t, p.d);
  return { currentTime: t, playbackRate: p.r, paused: p.paused, duration: p.d };
}

function _refreshMirror() {
  const m = _rc.link.mirror;
  if (_rc.link.status === 'ended' || !m.info) return;
  if (m.queue && m.queue !== _rc.queueSeen) {
    _rc.queueSeen = m.queue;
    const head = Array.from({ length: m.queue.off || 0 }, () => ({ name: '', artist: '' }));
    _rc.queue = head.concat(m.queue.rows || []);
    _listDirty = true;
    browser.invalidate();
  }
  if (m.prefs !== _rc.prefsSeen) { _rc.prefsSeen = m.prefs; browser.invalidate(); }
  const items = { A: m.decks?.A?.item || null, B: m.decks?.B?.item || null };
  const data = { A: m.decks?.A?.data || null, B: m.decks?.B?.data || null };
  _info = { ...m.info, items, data };
  _showBlocked(m.info.blocked || null);
  if (_blocked) return;
  _mix = m.mix ? { ...m.mix } : null;
  const ph = m.ui?.phrase || null;
  if (!ph && _phrase) _cancelPhrase();
  _phrase = ph ? { ...ph } : null;
  $('#ddMixPhrase')?.classList.toggle('armed', !!ph);
  _cues.clear();
  for (const k of KEYS) if (items[k] && fin(m.decks[k].cue)) _cues.set(`${k}|${_ik(items[k])}`, m.decks[k].cue);
  for (const k of KEYS) {
    _syncDeckStatic(k);
    const b = _ui[k]?.keylock;
    if (b) { b.classList.toggle('on', !!m.ui?.keylock); b.setAttribute('aria-pressed', m.ui?.keylock ? 'true' : 'false'); }
  }
  _syncMode();
  _syncTransport();
  _syncFader();
  _syncCueUi();
  const st = $('#ddStatus');
  if (st && st.textContent !== (m.ui?.status || '')) st.textContent = m.ui?.status || '';
}

function _phraseLabel() {
  const b = $('#ddMixPhrase'), p = _phrase;
  if (!b) return;
  const el = p && _mirrorEl(p.key);
  const txt = el ? `Mix in ${Math.max(0, (p.at - el.currentTime) / el.playbackRate).toFixed(1)} s · cancel` : 'Mix on phrase';
  if (b.textContent !== txt) b.textContent = txt;
}

function _syncMirrorCue(box) {
  const c = _rc.link.mirror.ui?.cue;
  if (!c) return;
  for (const k of KEYS) {
    const b = _ui[k]?.pfl;
    if (!b) continue;
    const on = !!c['pfl' + k];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.disabled = !c.available;
  }
  box.classList.toggle('dd-cue-na', !c.available);
  _cueOffRow(box, !!c.off, 'Headphones: off on the desk’s device', false);
  const vol = $('#ddCueVol'), mix = $('#ddCueMix'), note = $('#ddCueNote');
  if (vol && !_rc.link.holds('cuevol')) vol.value = Math.round((c.volume ?? 0.8) * 100);
  if (mix && !_rc.link.holds('cuemix')) mix.value = Math.round((c.mix ?? 0) * 100);
  if (note) note.textContent = c.note || '';
}

/** The queue and desk settings the track browser draws while another desk is shown. */
let _env = null;
function _mirrorEnv() {
  if (!_rc) return null;
  const prefs = () => _rc.link.mirror.prefs || {};
  const queue = () => _rc.link.mirror.queue || {};
  return (_env ||= {
    get queue() { return _rc.queue; },
    order: () => queue().order || _rc.queue.map((_, i) => i).slice(queue().off || 0), // not the unsent head
    get shuffle() { return !!prefs().shuffle; },
    get repeat() { return prefs().repeat || 'off'; },
    get radio() { return !!prefs().radio; },
    get playlistId() { return prefs().playlistId || ''; },
    get smart() { return prefs().smart || null; },
    get energyDir() { return prefs().energy || 'auto'; },
    setEnergyDir: (v) => _cmd('energy', { v }),
    filters: () => parseFilters(JSON.stringify(prefs().filters || {})),
    setFilters: (f) => _cmd('filters', { f }),
    poolKind: () => prefs().pool || 'queue',
    setPoolKind: (v) => _cmd('pool', { v }),
    chosenLists: () => prefs().lists || [],
    setChosenLists: (ids) => _cmd('lists', { ids }),
    outsideOn: () => !!prefs().outside,
    setOutside: (on) => _cmd('outside', { on }),
    history: () => queue().history || [],
    get unplayed() { return queue().unplayed || null; },
    get pick() { return queue().pick ?? null; },
  });
}

/** A press here → an intention sent. Toggles go out as the state wanted, and name the
 *  track they were aimed at, so nothing lands on a deck that has changed meanwhile. */
function _sendCmd(name, args) {
  const rc = _rc;
  if (!_info || _blocked) return;
  const a = { ...args };
  if (a.key) {
    const it = _info.items[a.key];
    if (it) a.track = _ik(it);
    const el = _mirrorEl(a.key);
    if (name === 'play') a.on = !el || el.paused;
    if (name === 'pfl') a.on = !rc.link.mirror.ui?.cue?.['pfl' + a.key];
  }
  if (name === 'keylock') { delete a.key; delete a.track; a.on = !rc.link.mirror.ui?.keylock; }
  if (name === 'phrase') a.on = !_phrase;
  if (a.item) {
    const { data, ...item } = a.item;
    a.item = item;
    if (a.qi == null || a.qi < 0) delete a.qi;
  }
  return rc.link.act(name, a);
}

/** A slider being moved here. */
function _gesture(control, v) {
  _rc.gest.set(control, v);
  _rc.link.move(control, v);
}
function _gestureEnd(control) {
  if (!_rc || !_rc.gest.has(control)) return;
  const v = _rc.gest.get(control);
  _rc.gest.delete(control);
  _rc.link.release(control, v).then((r) => { if (_rc && !r.ok) _refreshInfo(); });
}

function _sendPitchStep(key, delta) {
  const el = _mirrorEl(key);
  if (el) _rc.link.release('rate_' + key, dm.clamp(el.playbackRate + delta, 1 - SYNC_MAX_PCT / 100, 1 + SYNC_MAX_PCT / 100));
}
function _sendNudge(key, dir, via) {
  _endSentNudge(via);
  const rc = _rc, c = 'nudge_' + key;
  rc.link.move(c, dir);
  rc.nudges.set(via, { c, timer: setInterval(() => rc.link.move(c, dir), 250) });
}
function _endSentNudge(via) {
  const n = _rc?.nudges.get(via);
  if (!n) return false;
  clearInterval(n.timer);
  _rc.nudges.delete(via);
  _rc.link.release(n.c, 0);
  return true;
}
function _clearGestures() {
  if (!_rc) return;
  // The entries stay: the release still to come must reach the link, or it goes on
  // ignoring that control — the whole next drag.
  for (const n of _rc.nudges.values()) clearInterval(n.timer);
  _faderDrag = false;
  for (const k of KEYS) if (_ui[k]) _ui[k].pitchDrag = false;
}

// ───────────────────────── being controlled ─────────────────────────

const _slim = (it, art = true) => (it ? {
  name: it.name, artist: it.artist, id: it.id, type: it.type, mix_url: it.mix_url, duration_ms: it.duration_ms,
  album: art ? it.album : undefined, image: art ? it.image : undefined,
} : null);
const _round = (v) => Math.round(v * 1000) / 1000;
const _slimData = (d) => (d ? {
  bpm: d.bpm, tempo_feel: d.tempo_feel, camelot: d.camelot, key: d.key, energy: d.energy, feature_version: d.feature_version,
  beat_grid: d.beat_grid?.map(_round), downbeats: d.downbeats?.map(_round),
} : null);

let _queueSig = '', _queueSec = null;
const QUEUE_ROWS = 2000;
const QUEUE_BYTES = 300_000;      // of the 512 KB a state message may be (desk_remote.py)
function _queueSection(info) {
  const q = store.playerQueue;
  const off = Math.max(0, Math.min(info.index - 100, q.length - QUEUE_ROWS));
  const order = store.shuffleEnabled ? playOrder() : null;
  const live = info.data[info.active];
  const smart = localStorage.getItem('ms_dj_smart_queue');
  const history = deskdata.history();
  const rows = q.slice(off, off + QUEUE_ROWS);
  const sig = [q.length, off, info.index, info.next, smart, !!_djmix, live?.bpm, live?.camelot, history.length,
    rows.map((t) => `${t.name}${t.artist}`).join(''), order?.join(',')].join('|');
  if (sig === _queueSig) return _queueSec;
  _queueSig = sig;
  let unplayed = null, pick = null;
  if (_djmix && smart && smart !== 'off' && !order && live?.bpm) {
    unplayed = _djmix.rankSmartCandidates(q, info.index, live, smart, false, { includePlayed: false }).map((r) => r.index);
    pick = _djmix.pickSmartNext(q, info.index, live, smart, false);
  }
  const utf8 = new TextEncoder();
  const slim = rows.map((t) => _slim(t, false));
  const sizes = slim.map((r) => utf8.encode(JSON.stringify(r)).length + 1);
  // Too big: what is dropped must not be the playing row and what follows it.
  let from = sizes.reduce((a, b) => a + b, 0) > QUEUE_BYTES ? Math.max(0, info.index - 100 - off) : 0;
  const first = off + from, sent = [];
  for (let bytes = 0; from < slim.length && (bytes += sizes[from]) <= QUEUE_BYTES; from++) sent.push(slim[from]);
  // Everything that names a row names one that was sent: a controller has no other.
  const inSent = (i) => i >= first && i < first + sent.length;
  return (_queueSec = { off: first, rows: sent, order: order && order.filter(inSent), unplayed: unplayed && unplayed.filter(inSent),
    pick: inSent(pick) ? pick : null, history: history.slice(-100).map((t) => _slim(t)) });
}

/** What controllers are shown (sections; only changed ones are sent). */
function _snapshot(now) {
  if (!store.deskOpen || _rc || _chooser) return null;
  _refreshInfo();
  const info = _info;
  if (_blocked || !info) return { info: { blocked: _blocked || 'noengine', items: undefined }, pos: {} };
  const decks = {}, pos = {};
  for (const k of KEYS) {
    const it = info.items[k], el = _el(k);
    decks[k] = { item: _slim(it), data: it ? _slimData(_data(k)) : null, cue: it ? _cues.get(`${k}|${_ik(it)}`) ?? null : null };
    pos[k] = it && el ? { p: el.currentTime || 0, r: el.playbackRate > 0 ? el.playbackRate : 1, paused: !!el.paused, d: _dur(k), at: now } : null;
  }
  const { items, data, ...rest } = info;
  const api = _cueApi(), mode = _cueMode();
  const s = api ? cuebus.cueSettings() : null;
  const note = $('#ddCueNote')?.textContent || '';
  return {
    info: rest,
    mix: _mix ? { from: _mix.from, to: _mix.to, t: _mix.t } : null,
    decks,
    pos,
    ui: {
      keylock: _keyLockOn(),
      status: $('#ddStatus')?.textContent || '',
      phrase: _phrase ? { key: _phrase.key, at: _phrase.at, boundary: _phrase.boundary } : null,
      cue: {
        available: api, pflA: mode !== 'off' && !!s?.pfl.A, pflB: mode !== 'off' && !!s?.pfl.B,
        volume: s?.volume ?? 0.8, mix: s?.mix ?? 0,
        note: mode === 'off' ? 'Headphone output is off on the desk’s device.' : note,
        off: api && mode === 'off',
      },
    },
    prefs: {
      filters: deskdata.filters(), pool: deskdata.poolKind(), lists: deskdata.chosenLists(), outside: deskdata.outsideOn(),
      energy: localStorage.getItem('ms_dj_energy_dir') || 'auto',
      smart: ((v) => (v && v !== 'off' ? v : null))(localStorage.getItem('ms_dj_smart_queue')),
      shuffle: !!store.shuffleEnabled, repeat: store.repeatMode, radio: !!store.radioMode,
      playlistId: store.playlistMode?.id || '',
    },
    queue: _queueSection(info),
  };
}

/** Why the desk cannot be driven from outside right now, or null. */
function _cannot() {
  if (getPlayerEngine() !== 'dj') return 'classic';
  if (store.castDevice) return 'cast';
  if (store.remoteTarget || _rc) return 'remote';
  return null;
}

/** An intention from another device, run by the same functions the desk's own controls call. */
async function _applyRemote(name, args) {
  if (!store.deskOpen || _rc || !_eng) return { ok: false, msg: 'The desk is not open' };
  _refreshInfo();
  if (_blocked || !_info) return { ok: false, msg: 'The desk cannot be used right now' };
  const a = { ...args };
  const fn = Object.prototype.hasOwnProperty.call(_DO, name) ? _DO[name] : null;
  if (!fn) return { ok: false, msg: 'Unknown action' };
  if (['play', 'cue', 'setcue', 'sync', 'pitch0', 'seek', 'pfl'].includes(name)) {
    if (!KEYS.includes(a.key)) return { ok: false, msg: 'Unknown deck' };
    if (a.track && _ik(_info.items[a.key]) !== a.track) return { ok: false, msg: 'The deck changed — try again' };
  }
  if (['load', 'cueRow', 'next', 'add'].includes(name)) {
    if (!a.item || !a.item.name) return { ok: false, msg: 'No track' };
    if (a.qi != null) {
      // A queue row: the desk's own object, found by name if the queue moved since.
      const q = store.playerQueue;
      const k = browserKey(a.item);
      const i = q[a.qi] && browserKey(q[a.qi]) === k ? a.qi : q.findIndex((t) => browserKey(t) === k);
      a.qi = i >= 0 ? i : null;
      if (i >= 0) a.item = q[i];
    }
  }
  // 8: every message brings a new object, and the preview compares its own.
  if (name === 'cueRow' && a.qi == null) {
    const pv = cuebus.previewState ? cuebus.previewState() : null;
    if (pv?.item && browserKey(pv.item) === browserKey(a.item)) a.item = pv.item;
  }
  const errors = [];
  a.say = (msg, isError, opts) => { if (isError) errors.push(msg); _toast(msg, isError, opts); };
  // The global capture covers the synchronous part only: what runs while a load is
  // awaited may be a press on this device, and its errors are not the controller's.
  let run;
  _capture = errors;
  try { run = fn(a); } finally { _capture = null; }
  const done = await run;
  return { ok: !errors.length && done !== false, msg: errors[0] || (done === false ? 'Could not load the track' : undefined) };
}

/** A value from another device's slider or nudge button. */
function _moveRemote(control, v) {
  if (!store.deskOpen || _rc || !_eng) return { ok: false, msg: 'The desk is not open' };
  _refreshInfo();
  if (_blocked || !_info) return { ok: false, msg: 'The desk cannot be used right now' };
  const errors = (_capture = []);
  try {
    const [what, key] = control.split('_');
    if (what === 'fader') {
      const f = $('#ddXfader');
      if (!f || f.disabled) return { ok: false, msg: 'Wait until the player finishes its transition' };
      // A fader being held here is not yanked; the mix still follows the last move.
      if (!_faderDrag) f.value = String(Math.round(v * 1000));
      _onFader(dm.clamp(v, 0, 1));
    } else if (what === 'rate') {
      if (_canDrive(key, 'change its tempo')) _setRate(key, dm.clamp(v, 1 - SYNC_MAX_PCT / 100, 1 + SYNC_MAX_PCT / 100));
    } else if (what === 'nudge') {
      const via = 'remote:' + key;
      clearTimeout(_remoteNudge);
      if (!v) _nudgeEnd(via);
      else {
        if (!_nudge || _nudge.via !== via || _nudge.dir !== Math.sign(v)) _nudgeStart(key, Math.sign(v), via);
        // The release may never come (the link drops while the button is held).
        _remoteNudge = setTimeout(() => _nudgeEnd(via), 700);
      }
    } else if (_cueApi()) {
      cuebus.setCueSettings({ [control === 'cuevol' ? 'volume' : 'mix']: dm.clamp(v, 0, 1) });
      _syncCueUi();
    }
  } finally { _capture = null; }
  return { ok: !errors.length, msg: errors[0] };
}

function _ensureHost() {
  return (_host ||= createHost({
    post: _postDesk, snapshot: _snapshot, apply: _applyRemote, move: _moveRemote,
    nameOf: deviceName,
    onControllers: (names) => {
      const b = $('#ddRemoteBadge');
      if (!b) return;
      b.hidden = !names.length;
      b.textContent = names.length ? `Controlled by ${names.map((n) => n || 'another device').join(', ')}` : '';
    },
  }));
}

/** A message of the desk link (remote.js, SSE `desk`). */
async function _onDeskMessage(msg) {
  if (!msg || typeof msg.kind !== 'string') return;
  if (msg.kind === 'state' || msg.kind === 'end') { _rc?.link.receive(msg); return; }
  const refuse = (reason) => _postDesk({ kind: 'end', sid: msg.sid, to: [{ device: msg.from, tab: msg.from_tab, sid: msg.sid }], data: { reason } }).catch(() => {});
  if (msg.kind === 'attach') {
    const why = _cannot();
    if (why) { refuse(why); return; }
    // A first attach opens the desk here; one that follows a desk closed here does not.
    if (!store.deskOpen || _chooser) {
      if (msg.host_sid) { refuse('closed'); return; }
      await openDesk({ here: true });
      if (!store.deskOpen) return;
      _status(`Opened by ${msg.from ? deviceName(msg.from, msg.from_name) : 'another device'}`, 5000);
    } else if (!_eng) await _attach();
  } else if (!store.deskOpen) {
    if (msg.kind === 'ping' || msg.kind === 'sync') refuse('closed');
    return;
  }
  _ensureHost().receive(msg);
}

function _initRemoteEvents() {
  // One at a time: an attach that opens the desk must finish before what follows it.
  let chain = Promise.resolve();
  document.addEventListener('remote:desk', (e) => {
    const msg = e.detail;
    chain = chain.then(() => _onDeskMessage(msg)).catch(() => {});
  });
  document.addEventListener('remote:stopped', () => { if (_rc) closeDesk(); });
  document.addEventListener('remote:inbound', () => { if (_rc) closeDesk(); });
  window.addEventListener('offline', () => _rc?.link.offline());
  window.addEventListener('pagehide', () => {
    const body = _host?.end('gone');
    if (!body) return;
    try {
      fetch('/api/remote/desk', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify(body) }).catch(() => {});
    } catch {}
  });
}

// ───────────────────────── keyboard ─────────────────────────

function _typing(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') return !['range', 'checkbox', 'radio', 'button'].includes(el.type);
  return false;
}

let _helpBack = null;   // what had focus when the help opened

/** `from`: the button that opened the sheet (WebKit does not focus a clicked button). */
function _toggleHelp(on, from) {
  const h = $('#ddHelp');
  if (!h) return;
  const show = on == null ? h.hidden : !!on;
  const was = !h.hidden;
  if (show && !was) _helpBack = from || document.activeElement;
  h.hidden = !show;
  const shade = $('#ddHelpShade');
  if (shade) shade.hidden = !show;
  $('#ddHelpBtn')?.setAttribute('aria-expanded', show ? 'true' : 'false');
  // Focus goes to the sheet itself, not to a button in it: Enter and Space keep meaning
  // Mix now and play / pause while it is read. Closing puts focus back where it was — on
  // Mix now, the desk's own default, when that place is gone.
  if (show && !was) { h.scrollTop = 0; h.focus({ preventScroll: true }); }
  else if (!show && was) {
    const at = document.activeElement, back = _helpBack;
    _helpBack = null;
    if (at && at !== document.body && !h.contains(at)) return;   // focus was moved on meanwhile
    const ok = back && back !== document.body && back.isConnected && !back.disabled && back.getClientRects().length > 0;
    (ok ? back : $('#ddMixNow'))?.focus({ preventScroll: true });
  }
}

const KEYMAP = {
  KeyQ: ['pfl', 'A'], KeyP: ['pfl', 'B'],
  KeyW: ['cue', 'A'], KeyO: ['cue', 'B'],
  KeyE: ['sync', 'A'], KeyI: ['sync', 'B'],
  KeyD: ['pitch', 'A', -1], KeyF: ['pitch', 'A', 1], KeyH: ['pitch', 'B', -1], KeyJ: ['pitch', 'B', 1],
  KeyA: ['nudge', 'A', -1], KeyS: ['nudge', 'A', 1], KeyK: ['nudge', 'B', -1], KeyL: ['nudge', 'B', 1],
  KeyC: ['fader', null, -1], KeyV: ['fader', null, 1],
  KeyM: ['mode'], KeyN: ['phrase'],
};

const ARROWS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

function _onKey(e) {
  if (!store.deskOpen) return;
  if (ARROWS.includes(e.key)) {
    // The player's global arrows (seek, Shift = previous / next track, master volume) must not fire
    // under the desk. A slider or select keeps its own arrows (the global handler skips
    // those anyway), and so does the Auto / Manual radio group, which handles them on
    // its own element — a stop here, in the capture phase, would never let them reach it.
    const a = document.activeElement;
    const own = a && (['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName) || a.isContentEditable || a.closest?.('#ddMode, #ddTabs'));
    if (!own) e.stopPropagation();       // no preventDefault: the lists still scroll
    return;
  }
  if (store.dialogStack && store.dialogStack.length) return;   // a dialog on top owns the keys
  if (_typing(document.activeElement)) return;
  const help = $('#ddHelp');
  if (e.key === 'Escape' && help && !help.hidden) { e.preventDefault(); e.stopPropagation(); _toggleHelp(false); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const stop = () => { e.preventDefault(); e.stopPropagation(); };
  if (e.key === '?') { stop(); _toggleHelp(); return; }
  if (e.key === '/') { stop(); return; }                      // the global search jump would land under the desk
  if (_blocked) return;
  // The controller's own player is not to start under the desk of another device.
  if (_rc && e.code === 'Space' && document.activeElement?.tagName !== 'BUTTON') { stop(); return; }
  const onButton = document.activeElement && document.activeElement.tagName === 'BUTTON';
  // Space / Enter on a focused desk button press that button, and only that: the global
  // Space (play / pause) must not fire as well.
  if (onButton && !e.shiftKey && (e.code === 'Space' || e.key === 'Enter') && $('#djDesk').contains(document.activeElement)) {
    e.stopPropagation();
    return;
  }
  if (e.key === 'Enter') {
    stop();
    if (e.repeat) return;
    _cmd(e.shiftKey ? 'phrase' : 'mixNow');
    return;
  }
  const m = KEYMAP[e.code];
  if (!m) return;
  stop();
  const [act, key, dir] = m;
  if (act === 'nudge') { if (!e.repeat) { if (_rc) _sendNudge(key, dir, 'key:' + e.code); else _nudgeStart(key, dir, 'key:' + e.code); } return; }
  if (act === 'pitch') { if (_rc) _sendPitchStep(key, dir * PITCH_STEP); else _pitchBy(key, dir * PITCH_STEP); return; }
  if (act === 'fader') { _faderStep(dir); return; }
  if (e.repeat) return;
  if (act === 'pfl') _cmd('pfl', { key });
  else if (act === 'cue') _cmd(e.shiftKey ? 'setcue' : 'cue', { key });
  else if (act === 'sync') _cmd('sync', { key });
  else if (act === 'mode') _cmd('manual', { on: !(_info && _info.manual) });
  else if (act === 'phrase') _cmd('phrase');
}

function _onKeyUp(e) {
  if (_nudge && _nudge.via === 'key:' + e.code) { e.stopPropagation(); _nudgeEnd(); }
  if (_rc && _endSentNudge('key:' + e.code)) e.stopPropagation();
}

// ───────────────────────── build + init ─────────────────────────

function _buildDeck(key) {
  const root = $('#ddDeck' + key), tpl = $('#ddDeckTpl');
  if (!root || !tpl) return;
  root.appendChild(tpl.content.cloneNode(true));
  const q = (s) => root.querySelector(s);
  const ui = {
    root, art: q('.dd-art'), name: q('.dd-name'), artist: q('.dd-artist'), badge: q('.dd-badge'),
    bpm: q('.dd-bpm'), keyEl: q('.dd-key'), energy: q('.dd-energy'), pitchRead: q('.dd-pitch-read'),
    zoom: q('.dd-zoom'), over: q('.dd-over'), elapsed: q('.dd-elapsed'), remain: q('.dd-remain'),
    pitch: q('.dd-pitch-range'), rangeBtn: q('[data-act="range"]'), keylock: q('[data-act="keylock"]'), pfl: q('[data-act="pfl"]'),
    play: q('[data-act="play"]'), sig: '', bpmHtml: null, playing: null, pitchDrag: false,
  };
  q('.dd-letter').textContent = key;
  // A cover URL that fails: the app's srcless placeholder (base.css img:not([src])).
  ui.art.addEventListener('error', () => ui.art.removeAttribute('src'));
  _ui[key] = ui;

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || !root.contains(b)) return;
    const act = b.dataset.act;
    if (act === 'range') _setRange(key, _range[key] === 8 ? 16 : 8);
    else if (act in _DO) _cmd(act, { key });
  });
  for (const b of root.querySelectorAll('.dd-nudge')) {
    const dir = b.dataset.act === 'nudge+' ? 1 : -1;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { b.setPointerCapture(e.pointerId); } catch {}
      if (_rc) _sendNudge(key, dir, 'ptr:' + key); else _nudgeStart(key, dir, 'ptr');
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(t, () => { if (_rc) _endSentNudge('ptr:' + key); else _nudgeEnd('ptr'); });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  const pitch = ui.pitch;
  pitch.addEventListener('pointerdown', () => { ui.pitchDrag = true; });
  pitch.addEventListener('input', () => {
    if (_rc) { _gesture('rate_' + key, dm.pctToRate(Number(pitch.value))); return; }
    if (!_canDrive(key, 'change its tempo')) return;
    _setRate(key, dm.pctToRate(Number(pitch.value)));
  });
  const endPitch = () => { ui.pitchDrag = false; pitch.blur(); _gestureEnd('rate_' + key); };
  pitch.addEventListener('change', () => _gestureEnd('rate_' + key));
  pitch.addEventListener('pointerup', endPitch);
  pitch.addEventListener('pointercancel', endPitch);
  pitch.addEventListener('dblclick', () => _cmd('pitch0', { key }));
  ui.over.addEventListener('click', (e) => {
    const r = ui.over.getBoundingClientRect();
    if (r.width > 0) _cmd('seek', { key, frac: (e.clientX - r.left) / r.width });
  });
}

export function init() {
  const root = $('#djDesk');
  if (!root) return;
  _buildDeck('A');
  _buildDeck('B');
  // aria-modal means Tab stays on the desk: the page under it (nav, Logout, search) is
  // hidden behind a full-screen overlay. Not pushDialog — the desk is its own history
  // layer and its shortcuts stop while anything is on the dialog stack. The desk stays in
  // the document, so the trap stays too and acts only while the desk is open and on top.
  trapFocus(root, () => !!store.deskOpen && !(store.dialogStack && store.dialogStack.length));

  $('#ddClose')?.addEventListener('click', () => closeDesk());
  $('#ddHelpBtn')?.addEventListener('click', () => _toggleHelp(null, $('#ddHelpBtn')));
  $('#ddHelpClose')?.addEventListener('click', () => _toggleHelp(false));
  // A tap anywhere else puts the sheet away (a phone has no Esc). The shade takes that tap:
  // it must not seek the live deck or start a mix under it. On click, not pointerdown — a
  // shade gone by the time the finger lifts would let the click through.
  $('#ddHelpShade')?.addEventListener('click', () => _toggleHelp(false));
  $('#ddCueSetupBtn')?.addEventListener('click', () => _openCueSetup());
  $('#ddCueOffSetup')?.addEventListener('click', () => _openCueSetup());
  $('#ddMixNow')?.addEventListener('click', () => _cmd('mixNow'));
  $('#ddMixPhrase')?.addEventListener('click', () => _cmd('phrase'));
  $('#ddControlBtn')?.addEventListener('click', () => { const id = $('#ddControlBtn').dataset.device; if (id) openRemoteDesk(id); });
  $('#ddHereBtn')?.addEventListener('click', () => openDesk({ here: true }));
  $('#ddRejoinBtn')?.addEventListener('click', () => { if (_rc) openRemoteDesk(_rc.hostId); });

  const mode = $('#ddMode');
  mode?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (b) _cmd('manual', { on: b.dataset.v === 'manual' });
  });
  mode?.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault(); e.stopPropagation();
    const manual = !(_info && _info.manual);
    _cmd('manual', { on: manual });
    mode.querySelector(`button[data-v="${manual ? 'manual' : 'auto'}"]`)?.focus();
  });

  const f = $('#ddXfader');
  if (f) {
    // A finger (or pen) moves the fader only from its thumb: a tap on the track — a stray
    // one while scrolling the phone desk — would start a hand mix and switch the live
    // track at once. The browser still moves the input; the value is put back until the
    // finger lifts. A mouse keeps the jump-to-click. Both this desk and a controller.
    let held = null;   // value to keep while a touch that missed the thumb is down
    f.addEventListener('pointerdown', (e) => {
      held = null;
      if (e.pointerType && e.pointerType !== 'mouse') {
        const r = f.getBoundingClientRect();
        if (!dm.onThumb(e.clientX, r.left, r.width, Number(f.value) / 1000)) { held = { v: f.value }; return; }
      }
      _faderDrag = true;
    });
    f.addEventListener('input', () => {
      if (held) { f.value = held.v; return; }
      if (_rc) _gesture('fader', Number(f.value) / 1000); else _onFader(Number(f.value) / 1000);
    });
    const end = () => {
      if (held) {
        // The browser may still report the tap's jump after the lift: keep it back a moment.
        const h = held; f.value = h.v;
        setTimeout(() => { if (held === h) { f.value = h.v; held = null; } }, 300);
        return;
      }
      _faderDrag = false; f.blur(); _gestureEnd('fader');
    };
    f.addEventListener('pointerup', end);
    f.addEventListener('pointercancel', end);
    f.addEventListener('change', () => { if (held) { f.value = held.v; return; } _faderDrag = false; _gestureEnd('fader'); });
  }
  for (const [id, control, setting] of [['#ddCueVol', 'cuevol', 'volume'], ['#ddCueMix', 'cuemix', 'mix']]) {
    const el = $(id);
    el?.addEventListener('input', () => {
      if (_rc) _gesture(control, Number(el.value) / 100);
      else if (_cueApi()) cuebus.setCueSettings({ [setting]: Number(el.value) / 100 });
    });
    for (const t of ['pointerup', 'pointercancel', 'change']) el?.addEventListener(t, () => { if (t === 'pointerup') el.blur(); _gestureEnd(control); });
  }

  browser.init({
    info: () => _info,
    live: () => (_info ? _data(_info.active) : null),
    loaded: _loadedRows,
    djmix: () => _djmix,
    engine: () => _eng,
    env: _mirrorEnv,
    act: _rowAction,
  });
  _initRemoteEvents();

  // Entry points: the full player's action row and the DJ controls drawer (DJ engine only;
  // switching the engine reloads the page, so this is decided once).
  const isDj = getPlayerEngine() === 'dj';
  const fpBtn = $('#fpDeskBtn');
  if (fpBtn) { fpBtn.style.display = isDj ? '' : 'none'; fpBtn.addEventListener('click', () => openDesk()); }
  // A device without the DJ player gets the button while there is a desk to control.
  if (fpBtn && !isDj) document.addEventListener('remote:devices', () => {
    const id = _candidate();
    fpBtn.style.display = id ? '' : 'none';
    // Not this device's desk: say whose, and mark the button.
    const label = id ? `DJ desk on ${deviceLabel(store.remoteDevices[id], id)}` : 'DJ desk';
    fpBtn.title = label;
    fpBtn.setAttribute('aria-label', label);
    fpBtn.classList.toggle('desk-remote', !!id);
  });
  const drawerBtn = $('#fpDjDeskOpen');
  if (drawerBtn) {
    drawerBtn.addEventListener('click', () => {
      import('./djpanel.js').then(m => m.closeDjPanelFromRouter && m.closeDjPanelFromRouter()).catch(() => {});
      openDesk();
    });
  }

  document.addEventListener('desk:engine', (e) => {
    const d = (e && e.detail) || {};
    // The deck is mixed in (or the player takes it): what Load bound is being served. Given
    // back unused (closed desk, cast, …): the next it replaced comes back.
    if (d.type === 'revoked') { if (['mixnow', 'advance'].includes(d.reason)) _loadBind = null; else _unbindLoaded(d.reason); }
    if (d.type === 'mixend' && d.commit) _loadBind = null;
    if (!store.deskOpen || _rc) return;
    if (d.type === 'revoked' && d.reason && !['release', 'mixnow', 'advance'].includes(d.reason)) {
      _status(`Deck ${d.key || ''} went back to the player (${d.reason})`);
    }
    if (d.type === 'revoked' && d.reason === 'advance' && _info && d.key && _info.items[d.key]) {
      // The player's own transition took the deck back with another track on it.
      const held = _info.items[d.key];
      const ni = _info.deskNext != null ? _info.deskNext : _info.next;
      const up = ni != null ? _queue()[ni] : null;
      if (up && _ik(up) !== _ik(held)) _status(`Deck ${d.key} went back to the player — it mixes into ${up.name || 'the next track'}`, 6000);
    }
    if (d.type === 'outside') { _status(`Smart Queue added: ${d.name || ''}`); _listDirty = true; }
    if (d.type === 'mixend' || d.type === 'revoked' || d.type === 'swap') { _mix = (d.type === 'mixend') ? null : _mix; _listDirty = true; }
    _refreshInfo();
  });
  if (typeof cuebus.onCueChange === 'function') cuebus.onCueChange(_onCueChange);

  window.addEventListener('keydown', _onKey, true);
  window.addEventListener('keyup', _onKeyUp, true);
  window.addEventListener('blur', () => { _nudgeEnd(); for (const via of [...(_rc?.nudges.keys() || [])]) _endSentNudge(via); });
}
