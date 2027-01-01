// appupdate.js — updates of the installed app (macOS, Linux, Android), the way claude-remote
// does it: checked at start, offered in a strip at the top, installed from inside the app.
// The same strip is in Settings → App. A browser is never offered anything: it runs the
// server's version.
//
// Who installs: the Android bridge (installApkChecked, older apps installApk) or the Tauri
// commands install_macos_update / install_linux_update. The native side downloads, compares
// the SHA-256 GitHub publishes and reports through window._appUpdateProgress(percent, text):
// below 0 = failed, 100 = downloaded, the installer has it.
import { APP_ASSETS, platformOf, readRelease, formatBytes } from './appupdatefmt.js';

const RELEASES = 'https://github.com/lucashanak/music-seeker/releases/';
const API = 'https://api.github.com/repos/lucashanak/music-seeker/releases/latest';
const RECHECK_MS = 6 * 3600_000;      // the app stays open for days
const RETRY_MS = 10 * 60_000;         // after a check that got no answer
const STALL_MS = 90_000;              // no word from the app: give the buttons back
const DISMISSED = 'ms_app_update_dismissed';

const _param = new URLSearchParams(location.search).get('app_version');
const _platform = platformOf(navigator.userAgent);
const _tauri = () => (window.__TAURI__ && window.__TAURI__.core) || null;

// The shell sends its version with the first address; storage carries it over reloads.
function installedVersion() {
  if (_param) return _param;
  try { return localStorage.getItem('app_installed_version'); } catch { return null; }
}

function inApp() {
  // Not by the address: a browser could carry an old app_version there.
  return !!(window.__TAURI__ || window.AndroidBridge || /; wv\)/.test(navigator.userAgent));
}

// phase: null (hidden) | 'offer' | 'busy' | 'handed' | 'error'
let _s = { phase: null, info: null, text: '', pct: 0 };
let _checking = false;
let _nextCheck = 0;
let _stall = null;

function _set(next) {
  _s = { ..._s, ...next };
  clearTimeout(_stall);
  // Apps up to 1.12.23 have no time limit on a dead connection, and some never report progress.
  if (_s.phase === 'busy') _stall = setTimeout(() => _failed('the app has not reported anything for a while'), _s.pct ? STALL_MS : 2 * STALL_MS);
  _render();
}

function _button(label, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function _render() {
  document.querySelectorAll('.app-update').forEach((host) => {
    host.hidden = !_s.phase;
    let text = host.querySelector('.app-update-text');
    if (!text) {
      host.innerHTML = '<div class="app-update-row"><span class="app-update-text" role="status"></span><span class="app-update-actions"></span></div>'
        + '<div class="app-update-track" hidden><div class="app-update-fill"></div></div>';
      text = host.querySelector('.app-update-text');
    }
    if (!_s.phase) return;
    host.classList.toggle('is-error', _s.phase === 'error');
    if (text.textContent !== _s.text) text.textContent = _s.text;
    const track = host.querySelector('.app-update-track');
    track.hidden = _s.phase !== 'busy';
    track.firstElementChild.style.width = Math.max(0, Math.min(100, _s.pct)) + '%';
    // Rebuilt only on a change of phase: a progress tick must not take the focus away.
    const actions = host.querySelector('.app-update-actions');
    if (actions.dataset.phase === _s.phase) return;
    actions.dataset.phase = _s.phase;
    actions.textContent = '';
    if (_s.phase === 'busy') return;
    if (_s.phase === 'error') actions.append(_button('Open in browser', 'app-update-btn quiet', _openInBrowser));
    actions.append(_button(_s.phase === 'offer' ? 'Install' : 'Retry', 'app-update-btn', install));
    const x = _button('✕', 'app-update-close', dismiss);
    x.setAttribute('aria-label', 'Hide the update');
    actions.append(x);
  });
}

export function dismiss() {
  try { if (_s.info) sessionStorage.setItem(DISMISSED, _s.info.version); } catch {}
  _set({ phase: null });
}

function _versionLine(extra) {
  const el = document.getElementById('appCurrentVersion');
  const v = installedVersion();
  if (el) el.textContent = (inApp() && v ? 'App v' + v : 'macOS 10.15+ / Android 7.0+ / Linux') + (extra ? ' · ' + extra : '');
}

async function _latest(installed) {
  const r = await fetch(API, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined });
  if (!r.ok) throw new Error(r.status === 403 || r.status === 429 ? 'GitHub is limiting requests, try again later' : 'GitHub answered ' + r.status);
  return readRelease(await r.json(), installed, _platform);
}

/** `asked` = the user pressed the button: the answer is always said and an earlier ✕ does not count. */
export async function checkForUpdate(asked = false) {
  if (_checking || _s.phase === 'busy' || (!asked && _s.phase)) return;
  _checking = true;
  _nextCheck = Date.now() + RETRY_MS;
  const btn = document.getElementById('appCheckUpdateBtn');
  if (btn) btn.disabled = true;
  if (asked) _versionLine('checking…');
  try {
    const installed = inApp() ? installedVersion() : null;
    if (inApp() && !installed) { _versionLine('this app does not report its version'); return; }
    const found = await _latest(installed);
    if (found.status !== 'failed') _nextCheck = Date.now() + RECHECK_MS;   // 'failed' = still being built
    if (!installed) { _versionLine('latest app v' + found.version); return; }
    if (found.status === 'available') {
      let hidden = null;
      try { hidden = sessionStorage.getItem(DISMISSED); } catch {}
      _versionLine('v' + found.version + ' is available');
      if (!asked && hidden === found.version) return;
      _set({ phase: 'offer', info: found, pct: 0, text: `Update v${found.version} available` + (found.size ? ` (${formatBytes(found.size)})` : '') });
    } else if (found.status === 'current') {
      _versionLine('this is the latest version');
    } else {
      _versionLine(asked ? found.reason : '');
    }
  } catch (e) {
    _versionLine(asked ? 'check failed: ' + ((e && e.message) || e) : '');
  } finally {
    _checking = false;
    if (btn) btn.disabled = false;
  }
}

function _failed(e) {
  _set({ phase: 'error', text: 'Update failed: ' + String((e && e.message) || e || 'unknown error').slice(0, 200) });
}

const _HANDED = 'Installer opened. Closed it? Try again.';

window._appUpdateProgress = (pct, text) => {
  // A page reloaded during an update of a desktop app does not know about it yet.
  if (_s.phase !== 'busy' && !(_platform !== 'android' && pct >= 0)) return;
  if (pct < 0) _failed(String(text || '').replace(/^Failed: /, ''));
  // On Android 100 % means the system's installer is on top; the desktop apps say it by the
  // command's answer, or restart.
  else if (pct >= 100 && _platform === 'android') _set({ phase: 'handed', text: _HANDED });
  else _set({ phase: 'busy', pct, text: text || _s.text });
};
window._apkProgress = window._appUpdateProgress;       // the name Android apps up to 1.12.23 call

export async function install() {
  if (_s.phase === 'busy') return;
  _set({ phase: 'busy', pct: 0, text: 'Downloading…' });
  try {
    if (!_s.info) {                                    // asked in Settings, or a retry of a failed lookup
      const found = await _latest(null);
      if (found.status !== 'available') throw new Error(found.reason);
      _s.info = found;
    }
    const info = _s.info;
    const bridge = window.AndroidBridge;
    if (_platform === 'android') {
      if (bridge && bridge.installApkChecked) {
        if (!info.sha256) throw new Error('the release has no checksum to verify the download');
        bridge.installApkChecked(info.url, info.sha256);
      } else if (bridge && bridge.installApk) bridge.installApk(info.url);
      // Apps up to 1.12.25 sometimes start without the bridge; the next start has it.
      else throw new Error('close the app completely, open it again and tap Install');
      return;
    }
    if (!_tauri()) throw new Error('this app cannot install updates itself');
    // The app picks and checks the file itself; `url` is only for apps up to 1.12.23.
    const mode = _platform === 'linux'
      ? await _tauri().invoke('install_linux_update')
      : await _tauri().invoke('install_macos_update', { url: info.url });
    if (mode === 'installer') _set({ phase: 'handed', text: 'Installer opened. Finish it, then restart the app.' });
    else _set({ text: 'Restarting…', pct: 100 });
  } catch (e) { _failed(e); }
}

function _copyLink(url, btn) {
  const orig = btn && btn.textContent;
  navigator.clipboard.writeText(url).then(() => {
    if (!btn) return;
    btn.textContent = 'Link copied! Open in browser';
    setTimeout(() => { btn.textContent = orig; }, 4000);
  }).catch(() => { prompt('Copy this link and open in your browser:', url); });
}

// A webview has no download manager: the desktop apps hand the address to the system
// browser, Android has no such command, so the link is copied.
function _download(file, btn) {
  const url = RELEASES + 'latest/download/' + file;
  if (_tauri() && _platform !== 'android') {
    _tauri().invoke('open_external', { url }).catch(() => _copyLink(url, btn));
  } else if (inApp()) _copyLink(url, btn);
  else window.location.href = url;
}

function _openInBrowser(e) { _download(APP_ASSETS[_platform].file, e.currentTarget); }

// The buttons in Settings: this device's file first. In the app its own file is installed
// (also the same version again), any other one is a download.
function _getApp(key, btn) {
  // The trial app (99.x) is another app: the regular one is only downloaded, never put over it.
  const own = inApp() && !String(installedVersion() || '').startsWith('99.') && (key === _platform || (_platform === 'linux' && key === 'arch'));
  if (!own) { _download(APP_ASSETS[key].file, btn); return; }
  if (_s.phase === 'busy') return;
  _s.info = null;
  install();
}

function _renderDownloads() {
  const host = document.getElementById('appDownloadButtons');
  if (!host) return;
  const mine = _platform === 'linux' ? ['linux', 'arch'] : _platform ? [_platform] : [];
  host.textContent = '';
  [...mine, ...Object.keys(APP_ASSETS).filter((k) => !mine.includes(k))].forEach((key, i) => {
    const btn = _button(APP_ASSETS[key].label, 'btn-save' + (i || !mine.length ? ' btn-save-outline' : ''), () => _getApp(key, btn));
    host.append(btn);
  });
  const hint = document.getElementById('macQuarantineHint');
  if (hint) hint.style.display = _platform === 'macos' ? '' : 'none';
}

// "The API exists" and "the call is allowed" are different facts, and a release build has no
// devtools: a refused call would be silent. current_server_url has no side effects.
function _reportBridge() {
  const el = document.getElementById('appIpcStatus');
  if (!el || !_tauri()) return;
  el.style.display = '';
  _tauri().invoke('current_server_url')
    .then((url) => { el.textContent = 'App bridge: OK — server ' + url; })
    .catch((e) => {
      el.textContent = 'App bridge: BLOCKED — ' + ((e && e.message) || e);
      el.style.color = 'var(--red)';
    });
}

export function init() {
  try { if (_param) localStorage.setItem('app_installed_version', _param); } catch {}
  _renderDownloads();
  _reportBridge();
  _versionLine('');
  const btn = document.getElementById('appCheckUpdateBtn');
  if (btn) {
    btn.hidden = !inApp();
    btn.addEventListener('click', () => checkForUpdate(true));
  }
  checkForUpdate();
  if (!inApp()) return;
  setInterval(checkForUpdate, RECHECK_MS);
  // A phone stops the timers of an app in the background, so coming back to it asks as well.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() >= _nextCheck) checkForUpdate();
  });
}
