// offline.js — offline mode of the installed apps. The app's local server
// (desktop/local-server) serves this page, keeps the marked music on the device and answers
// while there is no connection; this module shows it and gives it orders. In a browser
// window.__msLocal is missing and nothing here runs.

import { $, $$, esc, escAttr, showToast, formatSize, showConfirmModal } from './utils.js';
import { apiJson } from './api.js';
import { icon } from './icons.js';
import { store } from './store.js';
import * as state from './offlinestate.js';
import { primeBpmCache } from './bpm.js';
import { opusTried } from './prefetch.js';

const LOCAL = typeof window !== 'undefined' ? window.__msLocal : null;
let _st = null;            // the last status of the local server
let _filesRev = -1;
let _filesAsk = 0;
let _told = '';
let _es = null;

export const available = () => !!LOCAL;

async function _post(what, body) {
  const r = await fetch(`/__local/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error('The app did not accept it');
  _take(await r.json());
}
const _try = (p) => p.catch((e) => showToast(e.message || 'Offline mode does not answer'));

// ── Pins ──

const pinOf = (kind, id) => (_st ? _st.pins.find((p) => p.kind === kind && p.id === String(id)) : null);
const _row = (t) => ({ id: t.id || '', name: t.name, artist: t.artist, album: t.album || '', image: t.image || '', duration_ms: t.duration_ms || 0, type: 'track' });
const _pinId = (kind, it) => (kind === 'liked' ? 'liked' : kind === 'playlist' ? String(it.id) : state.offlineKey(it.name, it.artist));

async function _pin(kind, it, tracks) {
  await _post('pin', { kind, id: _pinId(kind, it), name: it.name || 'Liked Songs', ...(tracks ? { tracks: tracks.map(_row) } : {}) });
  showToast(_st && _st.problem === 'wifi' ? 'Will download on Wi-Fi' : 'Downloading to this device');
}
async function _unpin(kind, id) {
  await _post('unpin', { kind, id });
  showToast('Removed from this device');
}

/** Menu entries for a playlist, an album or a track; [] in a browser. `tracks`: () => the album's tracks. */
export function menuActions(kind, it, tracks) {
  if (!LOCAL || !it || !(kind === 'liked' || it.name)) return [];
  const id = _pinId(kind, it);
  if (pinOf(kind, id)) return [{ label: 'Remove from this device', icon: icon('download'), onClick: () => _try(_unpin(kind, id)) }];
  if (kind !== 'playlist' && kind !== 'liked' && !state.isLocal()) return [];
  return [{ label: 'Make available offline', icon: icon('download'), onClick: () => _try((async () => _pin(kind, it, tracks ? await tracks() : kind === 'track' ? [it] : null))()) }];
}

// ── Status from the local server ──

function _take(st) {
  const was = _st;
  _st = st;
  state.setOnline(st.online);
  if (st.files !== _filesRev || !was || was.user !== st.user) {
    const ask = ++_filesAsk;
    _filesRev = st.files;
    fetch('/__local/files').then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))).then((f) => {
      if (ask === _filesAsk) { state.setStored(f.tracks); _paintRows(); }
    }).catch(() => {
      // Without the list everything would look missing: asked again with the next status.
      if (ask === _filesAsk) { _filesRev = -1; setTimeout(() => { if (_filesRev === -1 && _st) _take(_st); }, 3000); }
    });
  }
  if (was && was.online !== st.online) {
    document.dispatchEvent(new CustomEvent('ms-connection', { detail: { online: st.online } }));
    if (st.online) _back();
  }
  const notices = JSON.stringify(st.notices || []);
  if (notices !== _told) {              // the same ones come again until `seen` arrives
    _told = notices;
    if (st.notices && st.notices.length) { st.notices.forEach((n) => showToast(n)); _post('seen').catch(() => {}); }
  }
  _paint();
  if (!was || was.online !== st.online) _paintRows();
}

// Tempo, energy and the beat grid are stored with each track once. When the server computes them
// anew (a better analysis for the DJ mode), its answer passing through replaces what is stored:
// so all of them are asked for once a day, or by hand. The audio itself is not fetched again.
const FRESH = 'ms_offline_analysis_at', DAY = 86400_000;
let _freshing = false;
async function _refreshAnalysis(byHand) {
  if (_freshing || !_st || !_st.online || !_st.user) return;
  const key = `${FRESH}:${_st.user}`;
  if (!byHand && Date.now() - Number(localStorage.getItem(key) || 0) < DAY) return;
  _freshing = true;
  try {
    const r = await fetch('/__local/files');
    if (!r.ok) throw new Error('Offline mode does not answer');
    const all = (await r.json()).tracks.map(([name, artist]) => ({ name, artist }));
    let n = 0;
    for (let i = 0; i < all.length; i += 60) {
      const data = await apiJson('/api/bpm/lookup-by-name', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tracks: all.slice(i, i + 60) }) });
      primeBpmCache(data.tracks || []);
      n += (data.tracks || []).length;
    }
    localStorage.setItem(key, String(Date.now()));
    if (byHand) showToast(`Tempo and beats of ${n} ${n === 1 ? 'track' : 'tracks'} are up to date`);
  } catch (e) { if (byHand) throw e; }
  finally { _freshing = false; }
}

// Connected again. The local server has already sent what was changed here.
function _back() {
  showToast('Online again');
  if (store.playerQueue.length && !store.remoteTarget) import('./queue.js').then((m) => m.mirrorQueueToTemp()).catch(() => {});
  try { window.dispatchEvent(new CustomEvent('librarychange', { detail: { url: '/api/library/playlists', method: 'SYNC' } })); } catch {}
}

function _listen() {
  if (_es) _es.close();
  _es = new EventSource(`${LOCAL.events}/__local/events`, { withCredentials: true });
  // An error answer closes the stream for good; a dropped connection the browser reopens itself.
  const es = _es;
  es.onerror = () => { if (es.readyState === 2) setTimeout(() => { if (_es === es) _listen(); }, 3000); };
  _es.onmessage = (e) => { try { _take(JSON.parse(e.data)); } catch (err) { console.warn('offline status', err); } };
}

function _reportNet() {
  const c = navigator.connection;
  _post('net', { type: (c && c.type) || 'unknown' }).catch(() => {});
}

// ── What it looks like ──

const _size = (b) => formatSize(b);
const _count = (p) => `${p.ready} / ${p.total}`;

function _paint() {
  const bar = $('#offlineBar');
  if (bar) {
    const text = _st.online ? '' : (_st.forced ? 'Offline mode is on' : 'Offline') + ' — playing what is on this device'
      + (_st.pending ? ` · ${_st.pending} ${_st.pending === 1 ? 'change' : 'changes'} will be sent later` : '');
    bar.hidden = !text;
    if (bar.dataset.text !== text) {
      bar.dataset.text = text;
      bar.innerHTML = text ? `<span>${esc(text)}</span>${_st.forced ? '<button type="button" id="offlineGoOnline">Go online</button>' : ''}` : '';
      const b = $('#offlineGoOnline', bar);
      if (b) b.addEventListener('click', () => _try(_post('offline', { on: false })));
    }
  }
  document.body.classList.toggle('is-offline', !_st.online);
  _paintBadges();
  _paintSettings();
}

function _badge(host, pin) {
  let el = host.querySelector(':scope > .off-badge');
  if (!pin) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('span'); el.className = 'off-badge'; host.appendChild(el); }
  const full = pin.total > 0 && pin.ready === pin.total;
  const text = pin.total ? (full ? 'Offline' : `Offline ${_count(pin)}`) : 'Offline…';
  if (el.textContent !== text) el.textContent = text;
  el.classList.toggle('is-ready', full);
  el.title = `${_count(pin)} tracks on this device`;
}

// The counters on playlist rows, the open playlist and Liked Songs.
function _paintBadges() {
  if (!_st) return;
  $$('#libraryGrid .coll-row').forEach((r) => _badge(r.querySelector('.coll-meta') || r, pinOf('playlist', r.dataset.collId)));
  const open = $('#libDetailCount');
  if (open) _badge(open, store.openLibPlaylistId ? pinOf('playlist', store.openLibPlaylistId) : null);
  const liked = $('#likedSongsCount');
  if (liked) _badge(liked, pinOf('liked', 'liked'));
}

const ROWS = '.card[data-item], .queue-item';
function _paintRow(el) {
  let it = null;
  if (el.dataset.item) { try { it = JSON.parse(el.dataset.item); } catch { return; } if (it.type && it.type !== 'track') return; }
  else if (!store.remoteTarget) it = store.playerQueue[Number(el.dataset.qi)];
  if (!it || !it.name) return;
  el.classList.toggle('is-stored', state.isStored(it));
  const gone = !state.playable(it);
  el.classList.toggle('not-here', gone);
  const note = $('.off-none', el);
  if (gone && !note) {
    const n = document.createElement('span');
    n.className = 'off-badge off-none';
    n.textContent = 'Not on this device';
    el.appendChild(n);
  } else if (!gone && note) note.remove();
}
function _paintRows() { $$(ROWS).forEach(_paintRow); }

// Only rows that were added are painted: the player's clock changes the page four times a
// second, and reading every row of a long list each time cost battery.
let _due = false;
const _added = new Set();
function _watchRows() {
  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && !n.classList.contains('off-badge')) _added.add(n);
    if (_due || !_added.size) return;
    _due = true;
    setTimeout(() => {
      _due = false;
      let badges = false;
      for (const n of _added) {
        if (!n.isConnected) continue;
        if (n.matches(ROWS)) _paintRow(n);
        $$(ROWS, n).forEach(_paintRow);
        badges = badges || n.matches('.coll-row') || !!n.querySelector('.coll-row');
      }
      _added.clear();
      if (badges) _paintBadges();
    }, 150);
  }).observe(document.body, { childList: true, subtree: true });
  // These two are rewritten as plain text, which takes the counter with it.
  for (const el of [$('#libDetailCount'), $('#likedSongsCount')]) {
    if (el) new MutationObserver(() => { if (!el.querySelector('.off-badge')) _paintBadges(); }).observe(el, { childList: true });
  }
}

// ── Settings ──

const PROBLEM = { wifi: 'Waiting for Wi-Fi.', disk: 'Not enough free space on this device.', limit: 'The space limit below is reached.' };
const _opt = (v, now, text) => `<option value="${v}"${String(v) === String(now) ? ' selected' : ''}>${text}</option>`;
const _pick = (id, label, now, opts) => `<div class="setting-group"><label class="setting-label" for="${id}">${label}</label>
  <select class="setting-select" id="${id}">${opts.map(([v, t]) => _opt(v, now, t)).join('')}</select></div>`;
const KIND = { playlist: 'Playlist', album: 'Album', track: 'Track', liked: 'Liked Songs', recent: 'Automatic' };

// The small quality is called "mp3" in the marks, and is Opus where the app plays it.
const _q = (q) => (q === 'original' ? 'Original' : q === 'opus' || _st.small === 'opus' ? 'Opus 160k' : 'MP3 320k');
// An app older than automatic offline knows only `recent_gb`.
const _auto = (s) => s.auto_gb !== undefined;

function _pinRow(p) {
  const left = p.total - p.ready;
  const why = left && p.error && p.failed ? ` · ${p.failed} failed: ${p.error}` : p.converting ? ` · ${p.converting} changing quality` : '';
  return `<div class="off-pin" data-kind="${escAttr(p.kind)}" data-id="${escAttr(p.id)}"><div class="off-pin-info"><div class="off-pin-name">${esc(p.name || KIND[p.kind])}</div>
    <div class="off-pin-meta">${esc(`${p.kind === 'recent' && _auto(_st.settings) ? 'What plays next and what you play often' : KIND[p.kind]} · ${_count(p)} ready · ${_q(p.quality)} · ${_size(p.bytes)}${why}`)}</div></div>
    ${p.kind === 'recent' ? '' : `<select class="setting-select off-pin-q" aria-label="Quality of ${escAttr(p.name)}">${_opt('mp3', p.quality, _q('mp3'))}${_opt('original', p.quality, 'Original')}</select>`}
    ${p.kind === 'recent' && !_auto(_st.settings) ? '' : `<button type="button" class="off-pin-x" aria-label="${p.kind === 'recent' ? 'Clear the automatic music' : `Remove ${escAttr(p.name)} from this device`}">${icon('trash')}</button>`}</div>`;
}

let _drawn = '';
function _paintSettings() {
  const box = $('#pageOffline');
  if (!box || !_st) return;
  const s = _st.settings, act = _st.active || [];
  if (!box.firstElementChild) {
    box.innerHTML = `<h2 class="page-title">Offline</h2><p class="page-subtitle">Music stored on this device.</p>
      <p class="off-status" id="offStatus" aria-live="polite"></p><div id="offAll"></div><div id="offPins"></div>
      <h3 class="off-head">Options</h3><div id="offOptions"></div>
      <div class="setting-group"><button type="button" class="btn-download btn-hero-secondary" id="offFresh">Refresh tempo and beats now</button></div>`;
    const link = $('#offlineSettings');
    link.hidden = false;
    link.innerHTML = `<div class="settings-group-label">Offline</div><p class="off-status">Music on this device, its quality and space are in Library, under Offline.</p>
      <button type="button" class="btn-download btn-hero-secondary" id="offManage">Manage offline music</button>`;
  }
  const turning = _st.pins.reduce((n, p) => n + (p.converting || 0), 0);
  const left = _st.pins.reduce((n, p) => n + p.total - p.ready, 0);
  const now = act.filter((a) => a.size).map((a) => `${a.name} ${Math.round(100 * a.got / a.size)} %`).join(', ');
  const status = !_st.pins.length ? 'Mark a playlist, an album or a track with “Make available offline” in its ⋯ menu.'
    : `${_size(_st.bytes)} used, ${_size(_st.free)} free.` + (left ? ` ${left} ${left === 1 ? 'track' : 'tracks'} to go. ${PROBLEM[_st.problem] || now}` : (turning ? ` ${turning} ${turning === 1 ? 'track is' : 'tracks are'} changing quality. ${PROBLEM[_st.problem] || now}` : ' Everything is ready.'));
  $('#offStatus').textContent = status;
  const pins = JSON.stringify(_st.pins);
  if (pins !== _drawn && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('#offPins select'))) {
    _drawn = pins;
    $('#offPins').innerHTML = _st.pins.map(_pinRow).join('');
    const can = ['mp3', 'original'].filter((q) => _others(q).length);
    $('#offAll').innerHTML = !_st.pins.some((p) => p.kind !== 'recent') ? '' : `<p class="off-hint">${_q('mp3')} takes about ${_st.small === 'opus' ? 5 : 10} MB a track, an original FLAC about ${_st.small === 'opus' ? 'six' : 'three'} times as much.</p>
      <div class="off-all">${can.map((q) => `<button type="button" class="btn-check-new" data-off-all="${q}">Change all to ${_q(q)}</button>`).join('')}</div>`;
  }
  const opts = JSON.stringify([s, _st.forced]);
  const host = $('#offOptions');
  if (host.dataset.sig !== opts) {
    host.dataset.sig = opts;
    const gb = (list) => list.map((n) => [n, `${n} GB`]);
    host.innerHTML = _pick('offQuality', 'Quality for what you mark next', s.quality, [['mp3', _q('mp3')], ['original', 'Original file']])
      + (navigator.connection && navigator.connection.type ? _pick('offWifi', 'Download over', s.wifi_only, [['true', 'Wi-Fi only'], ['false', 'Wi-Fi and mobile data']]) : '')
      + (_auto(s) ? _pick('offAuto', 'Keep music here automatically', s.auto_gb, [[0, 'Off'], ...[1, 2, 5, 10, 20].map((n) => [n, `Up to ${n} GB`])])
        : _pick('offRecent', 'Also keep recently played music', s.recent_gb, [[0, 'No'], ...gb([1, 2, 5, 10, 20])]))
      + _pick('offMax', 'Space limit', s.max_gb, [[0, 'No limit'], ...gb([5, 10, 20, 50, 100])])
      + _pick('offForce', 'Connection', _st.forced, [['false', 'Automatic'], ['true', 'Stay offline']])
      + (_canSwitch() ? '<div class="setting-group"><button type="button" class="btn-download btn-hero-secondary" id="offDisable">Turn offline mode off in this app</button></div>' : '');
  }
}

const _invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const _canSwitch = () => !!(window.__TAURI__ && window.__TAURI__.core);
async function _disable() {
  if (!(await showConfirmModal('Turn offline mode off?', 'The app will open the server directly. The music stored on this device stays and is used again when you turn it back on, in Settings.', { okLabel: 'Turn off', danger: false }))) return;
  await _invoke('set_offline_mode', { on: false });
}

// The server's own page inside the installed app: offline mode is off, could not start, or this
// is its first start. Then everything this page keeps (settings, sign-in, the device's name) moves
// to the local address, which would otherwise begin empty.
export async function handOver() {
  if (LOCAL || !_canSwitch() || !store.authToken) return;
  let mode;
  try { mode = await _invoke('offline_mode'); } catch { return; }   // an app without offline mode
  if (mode === 'on') {
    // Handed over once per account: after that the local address holds the newer state, and
    // this page is only passed through (the return from Spotify, a start without the local server).
    const who = store.currentUser && store.currentUser.username;
    const all = {};
    const fill = () => { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k !== 'ms_handed') all[k] = localStorage.getItem(k); } };
    const go = async () => {
      // Noted first: the call takes this page away.
      if (who) localStorage.setItem('ms_handed', who);
      try { await _invoke('offline_handover', { state: JSON.stringify(all) }); } catch (e) { localStorage.removeItem('ms_handed'); throw e; }
    };
    const before = localStorage.getItem('ms_handed') === who;
    if (!before) fill();
    try {
      try { await go(); } catch (e) { if (!before || String(e) !== 'send all') throw e; fill(); await go(); }
      return;
    } catch (e) { mode = String(e); }
  }
  const box = $('#offlineSettings');
  box.hidden = false;
  box.innerHTML = `<div class="settings-group-label">Offline</div><p class="off-status">${mode === 'off' ? 'Offline mode is off: this app plays from the server only.' : `Offline mode could not start: ${esc(mode)}`}</p>
    <button type="button" class="btn-download btn-hero-secondary">${mode === 'off' ? 'Turn offline mode on' : 'Try again'}</button>`;
  $('button', box).addEventListener('click', () => {
    if (mode === 'off') localStorage.removeItem('ms_handed');      // this page was in use meanwhile: its state goes along
    _try(_invoke('set_offline_mode', { on: true }));
  });
}

// Every marked item has its own quality. Whoever changes the default usually means the music
// that is here or on its way as well, so ask instead of leaving it silently as it was.
const _others = (q) => _st.pins.filter((p) => p.kind !== 'recent' && p.quality !== q);   // the automatic one follows the default by itself
async function _offerQuality(q) {
  const old = _others(q);
  if (!old.length) return;
  const to = q === 'mp3' ? _q(q) : 'the original files';
  const what = old.length === 1 ? (old[0].name || KIND[old[0].kind]) : `${old.length} marked items`;
  if (!(await showConfirmModal(`Change ${what} to ${to} too?`, 'Tracks already stored are downloaded again one by one. Until then they keep playing as they are.', { okLabel: 'Change', danger: false }))) return;
  for (const p of old) await _post('pin', { kind: p.kind, id: p.id, name: p.name, quality: q });
}

async function _clearAuto() {
  if (!(await showConfirmModal('Clear the automatic music?', 'What you marked yourself stays. The space fills again as you listen; to stop that, switch it off in the options below.', { okLabel: 'Clear' }))) return;
  await _post('clear-auto');
}

// What was really listened to, for the automatic part: a track counts once after 30 s of playing.
const HEARD = state.heard();
async function _listening() {
  if (!_st || !_st.user || !_auto(_st.settings) || store.remoteTarget || !store.playerPlaying) return HEARD(null, Date.now());
  const engine = (await import('./player_active.js')).playerModuleNow();
  const s = engine && engine.getRemoteState ? engine.getRemoteState() : null;
  const row = store.playerQueue[store.playerIndex];
  // A mix streamed from its site has no file to keep.
  const mix = row && row.mix_url && s && s.track && row.name === s.track.name;
  const t = s && s.playing && s.track && s.track.name && !mix ? s.track : null;
  if (HEARD(t, Date.now())) _post('played', _row(t)).catch(() => {});
}

function _onSettings(e) {
  const v = e.target.value;
  const row = e.target.closest('.off-pin');
  if (row) {
    const p = pinOf(row.dataset.kind, row.dataset.id);
    e.target.blur();
    if (p) _try(_post('pin', { kind: p.kind, id: p.id, name: p.name, quality: v }));
    return;
  }
  const set = { offQuality: ['quality', v], offWifi: ['wifi_only', v === 'true'], offRecent: ['recent_gb', Number(v)], offAuto: ['auto_gb', Number(v)], offMax: ['max_gb', Number(v)] }[e.target.id];
  if (set) _try(_post('settings', { [set[0]]: set[1] }));
  if (e.target.id === 'offQuality') _try(_offerQuality(v));
  else if (e.target.id === 'offForce') _try(_post('offline', { on: v === 'true' }));
}

/** What is stored here has to play here: the app keeps Opus or MP3 by what this web view really played. */
async function _reportOpus() {
  const plays = await opusTried;
  if (plays === null) return;                    // it did not say: nothing is downloaded again for that
  const { settings } = await (await fetch('/__local/status')).json();
  if (typeof settings.opus === 'boolean' && settings.opus !== plays) await _post('settings', { opus: plays });
}

export function init() {
  if (!LOCAL) return;
  state.setLocal(true);
  _listen();
  _watchRows();
  _reportNet();
  _reportOpus().catch(() => {});
  if (navigator.connection) navigator.connection.addEventListener('change', _reportNet);
  for (const ev of ['online', 'offline']) window.addEventListener(ev, _reportNet);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { _reportNet(); if (_es.readyState === 2) _listen(); } });
  $('#libTabOfflineBtn').hidden = false;
  $('#offlineSettings').addEventListener('click', async (e) => {
    if (!e.target.closest('#offManage')) return;
    const [r, l] = await Promise.all([import('./router.js'), import('./library.js')]);
    r.switchPage('library'); l.switchLibraryTab('offline');
  });
  setInterval(() => _listening().catch(() => {}), 5000);
  setTimeout(_refreshAnalysis, 30_000);          // not into the start-up traffic
  setInterval(_refreshAnalysis, 3600_000);
  const box = $('#pageOffline');
  box.addEventListener('change', _onSettings);
  box.addEventListener('click', (e) => {
    const x = e.target.closest('.off-pin-x');
    if (x) { const r = x.closest('.off-pin'); _try(r.dataset.kind === 'recent' ? _clearAuto() : _unpin(r.dataset.kind, r.dataset.id)); }
    if (e.target.closest('#offFresh')) _try(_st.online ? _refreshAnalysis(true) : Promise.reject(new Error('This needs a connection to the server')));
    const all = e.target.closest('[data-off-all]');
    if (all) _try(_offerQuality(all.dataset.offAll));
    if (e.target.closest('#offDisable')) _try(_disable());
  });
}
