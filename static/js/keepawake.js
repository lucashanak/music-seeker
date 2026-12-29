// keepawake.js — "Keep screen on" for the full player.
// The display is held only while the switch is on, the player says it is wanted
// (update()), the full player is open and the page is visible. Party mode has its
// own lock (party.js) and is not touched here.
//
// Who holds it: the Android app (AndroidBridge.onKeepAwake), the desktop apps (Tauri
// command set_keep_awake), else the browser (navigator.wakeLock). An app older than its
// method counts as "not supported"; there is no second attempt through another way.
import { store } from './store.js';

const KEY = 'ms_keep_awake';
const OFF_DELAY_MS = 10_000;     // a track change is a short stop, not a reason to let go
const RETRY_MS = 30_000;         // after a refused request
const BEAT_MS = 1000;
const BRIDGE_POLL_MS = 500;      // the app adds its bridge 300 ms or more after the start
const BRIDGE_POLLS = 20;

let _on = false;
try { _on = localStorage.getItem(KEY) === '1'; } catch {}
let _wanted = false;
let _offAt = 0;                  // when a holding page stopped being wanted
let _held = false;
let _busy = false;
let _retryAt = 0;
let _beat = null;
let _lock = null;                // WakeLockSentinel
let _tauriOk = false;            // the app answered the probe
let _bridgeMet = false;
let _lastSupported;

const _bridge = () => window.AndroidBridge || null;
const _visible = () => document.visibilityState !== 'hidden';
const _tauri = (on) => window.__TAURI__.core.invoke('set_keep_awake', { on });

export function supported() {
  const b = _bridge();
  if (b) return typeof b.onKeepAwake === 'function';
  if (window.__TAURI__) return _tauriOk;
  return !!navigator.wakeLock;
}

export function isOn() { return _on; }

export function setOn(on) {
  _on = !!on;
  try { localStorage.setItem(KEY, _on ? '1' : '0'); } catch {}
  _retryAt = 0;
  _apply();
}

/** Called often (the player's tick); does nothing natively when nothing changed. */
export function update(wanted) {
  if (_wanted && !wanted) _offAt = Date.now();
  _wanted = !!wanted;
  _meetBridge();
  _apply();
}

function _shouldHold() {
  if (!_on || !store.fullPlayerOpen || !_visible() || !supported()) return false;
  return _wanted || (_held && Date.now() - _offAt < OFF_DELAY_MS);
}

function _notify() {
  const now = supported();
  if (now === _lastSupported) return;
  _lastSupported = now;
  window.dispatchEvent(new Event('keepawakechange'));
}

// One request at a time and the newest wish last: two overlapping calls could be
// carried out in the wrong order and leave the display on.
async function _apply() {
  if (_busy) return;
  _busy = true;
  try {
    for (;;) {
      const want = _shouldHold();
      if (want === _held || (want && Date.now() < _retryAt)) break;
      if (want) {
        try { await _acquire(); _held = true; }
        catch (e) {
          console.warn('keep screen on: refused', e);
          _retryAt = Date.now() + RETRY_MS;
          // The app has the command but this desktop offers no way to do it.
          if (!_bridge() && window.__TAURI__) { _tauriOk = false; _notify(); }
        }
      } else {
        _held = false;
        try { await _release(); } catch {}
      }
    }
  } finally { _busy = false; }
  // Closing the player or the end of the delay must not depend on another update().
  const beat = _held || _shouldHold();
  if (beat && !_beat) _beat = setInterval(_apply, BEAT_MS);
  else if (!beat && _beat) { clearInterval(_beat); _beat = null; }
}

async function _acquire() {
  const b = _bridge();
  if (b) return b.onKeepAwake(true);
  if (window.__TAURI__) return _tauri(true);
  const lock = await navigator.wakeLock.request('screen');
  _lock = lock;
  lock.addEventListener('release', () => {
    if (_lock !== lock) return;    // we let go of it ourselves
    _lock = null;
    _held = false;
    // The browser took it back. Ask again, a moment later so a browser that keeps
    // taking it back is not asked in a loop.
    if (_visible()) _retryAt = Date.now() + BEAT_MS;
    _apply();
  });
}

function _release() {
  const lock = _lock;
  _lock = null;
  const b = _bridge();
  if (b) return b.onKeepAwake(false);
  if (window.__TAURI__) return _tauri(false);
  return lock && lock.release();
}

// "Off" once at the start: the window flag / the desktop's hold outlives a page reload.
function _meetBridge() {
  if (_bridgeMet || !_bridge()) return;
  _bridgeMet = true;
  try { if (supported()) _bridge().onKeepAwake(false); } catch {}
  _notify();
}

async function _probeTauri() {
  try { await _tauri(false); _tauriOk = true; } catch { _tauriOk = false; }
  _notify();
  _apply();
}

function _awaitBridge(left) {
  _meetBridge();
  if (!_bridgeMet && left > 0) setTimeout(_awaitBridge, BRIDGE_POLL_MS, left - 1);
}

_lastSupported = supported();
if (_bridge()) _meetBridge();
else if (window.__TAURI__) {
  _probeTauri();
  if (/Android/i.test(navigator.userAgent)) _awaitBridge(BRIDGE_POLLS);
}
document.addEventListener('visibilitychange', () => { _retryAt = 0; _apply(); });
