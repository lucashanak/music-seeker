// auth.js — Login, logout, initApp, checkVersion, token management

import { store, forgetUser } from './store.js';
import { $, $$, autoFocus, searchPlaceholder} from './utils.js';
import { apiJson, refreshStreamToken } from './api.js';
import { showToast, historyBack } from './utils.js';
import { requestNotificationPermission } from './utils.js';
import { refreshJobs } from './downloads.js';
import { getPlayerModule } from './player_active.js';
import { initUpNext } from './upnext.js';
import { loadFavoritedArtistIds } from './favorites.js';
import { restoreSearch } from './search.js';
import { loadLikes } from './likes.js';
import { initRemote, stopRemote } from './remote.js';
import { loginErrorText, sessionRefused } from './authmsg.js';

// ── Version Check ──
export async function checkVersion() {
  try {
    const r = await fetch('/api/version');
    const d = await r.json();
    // An error answer has no version; taking that for a new one reloaded the page for ever.
    if (!r.ok || !d.version) return;
    // The version this page is talking to (SHELL-15): Settings › App only ever
    // showed the downloadable app's release, so a bug report could not say what ran.
    const sv = $('#serverVersion');
    if (sv && d.version) sv.textContent = `MusicSeeker ${d.version} (server)`;
    store.searchProvider = d.search_provider || 'deezer';
    store.podcastProvider = d.podcast_provider || 'itunes';
    store.spotifyAvailable = d.spotify_available === true;
    store.spotifyUser = d.spotify_user !== false;
    // Why Spotify is unavailable, when it is — credentials missing is a
    // different situation from the API refusing every request.
    store.spotifyStatus = d.spotify_status || null;
    const stored = localStorage.getItem('ms_version');
    if (stored && stored !== d.version) {
      // Reload to pick up new static assets, but KEEP the session token — the
      // server JWT secret persists across deploys, so the token stays valid and
      // the user stays logged in (persistent login).
      localStorage.setItem('ms_version', d.version);
      location.reload();
      return;
    }
    localStorage.setItem('ms_version', d.version);
  } catch {}
}

// ── Logout ──
// Everything here that belongs to the person signing out. ms_device_id,
// ms_player_engine and ms_dj_* describe the device, not the account, so they
// stay — the next person to sign in on this phone keeps its own settings.
// The list is in store.js (forgetUser).

export async function logout() {
  // The queue is written on a debounce, so without this flush the last seconds
  // of listening would be saved under whoever signs in next. It has to happen
  // while currentUser is still set — that is who the save is attributed to.
  try { await getPlayerModule().then(m => m.flushQueue && m.flushQueue()); } catch {}
  // The headphone feed's goodbye needs the token (cuesend.js, cuelisten.js).
  try { document.dispatchEvent(new CustomEvent('remote:stopped')); } catch {}
  store.authToken = '';
  store.currentUser = null;
  store.streamToken = null;
  if (store.jobsInterval) clearInterval(store.jobsInterval);
  if (store.streamTokenInterval) { clearInterval(store.streamTokenInterval); store.streamTokenInterval = null; }
  try { stopRemote(); } catch {}
  // The app's local server forgets the session too (it downloads with it in the background).
  if (window.__msLocal) { try { await fetch('/__local/logout', { method: 'POST' }); } catch {} }
  // On the server's page in the installed app: the offline page must not open as this person either.
  else if (window.__TAURI__?.core) { try { await window.__TAURI__.core.invoke('offline_signed_out', { local: false }); } catch {} }
  forgetUser();
  // Reload rather than hide the app: just swapping the screens left the audio
  // playing, the system notification showing the signed-out user's track, and
  // every module holding its own copy of their state. A fresh document is the
  // only teardown that cannot be forgotten.
  const appVer = (() => { try { return localStorage.getItem('app_installed_version'); } catch { return null; } })();
  location.href = '/' + (appVer ? '?app_version=' + encodeURIComponent(appVer) : '');
}

// ── Login ──
export async function doLogin() {
  const u = $('#loginUser').value.trim();
  const p = $('#loginPass').value;
  if (!u || !p) {
    $('#loginError').textContent = 'Enter your username and password';
    $(u ? '#loginPass' : '#loginUser').focus();
    return;
  }

  const btn = $('#loginBtn');
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  $('#loginError').textContent = '';

  let res = null;
  let failed = false;
  try {
    res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok || !data.token) throw new Error(loginErrorText(res, data));
    store.authToken = data.token;
    localStorage.setItem('ms_token', store.authToken);
    await initApp();
  } catch (e) {
    $('#loginError').textContent = e.message;
    failed = true;
    _offerServerSwitch();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
  // A tap on Sign In disabled the focused button, which dropped focus to <body>
  // (on a phone the keyboard closed). Give it back (SHELL-12): a wrong password
  // goes to the password field, selected for retyping; anything else (server
  // down, rate limit) to the button, so a retry is one Enter away.
  if (failed) {
    if (res && res.status === 401) { const pw = $('#loginPass'); pw.focus(); pw.select(); }
    else if (document.activeElement === document.body || !document.activeElement) btn.focus();
  }
}

// ── "Wrong server?" escape hatch (native apps only) ──
// The published DMG/APK default to the author's instance, so a self-hoster's
// first experience was a login that failed every time with no hint why — the app
// was talking to a different server than their browser. A failed login inside
// the app is exactly that moment, so the way out is offered there and nowhere
// else: in a browser, or on a successful login, nothing is rendered at all.
function _offerServerSwitch() {
  const inApp = !!(window.__TAURI__ && window.__TAURI__.core);
  if (!inApp || document.getElementById('switchServerBtn')) return;

  const btn = document.createElement('button');
  btn.id = 'switchServerBtn';
  btn.type = 'button';
  btn.textContent = 'Not your server? Change address';
  btn.style.cssText = 'display:block;margin:10px auto 0;background:none;border:0;'
    + 'color:var(--text-muted);font:inherit;font-size:12.5px;text-decoration:underline;cursor:pointer';
  btn.addEventListener('click', () => {
    btn.disabled = true;
    window.__TAURI__.core.invoke('reset_server_url').catch(() => {
      // An app built before this command existed cannot switch servers, and the
      // useful thing to say is how to get one that can — not that it failed.
      btn.disabled = false;
      btn.textContent = 'Update the app first — this version cannot switch servers';
    });
  });
  $('#loginError').insertAdjacentElement('afterend', btn);
}

// ── Server unreachable at start ──
// The session is still good, only nobody answered: say so in the login card and keep
// asking. Used to sign the user out, so a deploy or a tunnel cost a password.
const START_RETRY_MS = 5000;
const START_TIMEOUT_MS = 20000;
let _retryTimer = null;
let _serverDown = false;

// Somebody with a saved session never gets the form: the answer may take START_TIMEOUT_MS,
// and a login typed meanwhile would race the request already on its way.
function _showConnecting() {
  _serverDown = false;
  $('#loginForm').style.display = 'none';
  $('#loginDown').style.display = 'none';
  $('#loginLead').style.display = '';
  $('#loginLead').textContent = 'Connecting…';
}

function _showServerDown() {
  _serverDown = true;
  $('#loginForm').style.display = 'none';
  $('#loginLead').style.display = 'none';
  $('#loginDown').style.display = '';
  $('#loginScreen').style.display = '';
  $('#loginError').textContent = '';
  _offerServerSwitch();
  _retryTimer = setTimeout(initApp, START_RETRY_MS);
}

// Only for a retry the user asked for, and never `disabled`: that drops the keyboard focus.
function _retryBusy(on) {
  const btn = $('#loginRetry');
  btn.setAttribute('aria-busy', String(on));
  btn.textContent = on ? 'Trying…' : 'Try again now';
}

// ── App Init ──
let _askingMe = false;
export async function initApp() {
  if (_askingMe) return;
  _askingMe = true;
  clearTimeout(_retryTimer);
  let me;
  try {
    me = await apiJson('/api/auth/me',
      AbortSignal.timeout ? { signal: AbortSignal.timeout(START_TIMEOUT_MS) } : {});
  } catch (e) {
    // A 401 signs out through auth:logout (api.js), which reloads the page.
    if (!sessionRefused(e, store.authToken)) _showServerDown();
    return;
  } finally {
    _askingMe = false;
    _retryBusy(false);
  }
  if (_serverDown) {
    _showConnecting();
    await checkVersion();   // the one at page load failed along with /me
  }
  import('./offline.js').then((m) => m.handOver()).catch(() => {});   // the installed app only
  // From here on nothing is retried: this part starts timers, SSE and the queue restore,
  // and must run once. A failure in it leaves the app open.
  try {
    store.currentUser = me;
    $('#navUsername').textContent = me.username;
    const accountName = $('#accountUsername');
    if (accountName) accountName.textContent = me.username;
    const pwUser = $('#accountPwUser');   // lets a password manager file the new password
    if (pwUser) pwUser.value = me.username;
    $('#loginScreen').style.display = 'none';
    $('#appContainer').style.display = '';

    // Show admin sections
    $('#usersSection').style.display = me.is_admin ? '' : 'none';
    $('#diskUsageSection').style.display = me.is_admin ? '' : 'none';
    $('#feedbackSection').style.display = me.is_admin ? '' : 'none';
    // Global settings are written by PUT /api/settings (require_admin). A non-admin gets
    // their values read-only; Library and Download Sources are hidden, because the public
    // settings carry none of their values (settings.get_public).
    $('#librarySection').style.display = me.is_admin ? '' : 'none';
    $('#downloadSourcesSection').style.display = me.is_admin ? '' : 'none';
    $$('#downloadsSection .setting-input, #downloadsSection .setting-select, #settingRecommendation, #settingDlnaDevice, #settingDlnaUrl, #dlnaScanBtn')
      .forEach(el => { el.disabled = !me.is_admin; });
    // Downloads is one sentence for them instead of a page of greyed fields (SHELL-16);
    // loadSettings writes it into the section's note.
    $('#downloadsSection').classList.toggle('read-only', !me.is_admin);
    $$('.setting-admin-note').forEach(el => { el.style.display = me.is_admin ? 'none' : ''; });

    // Load defaults
    try {
      const s = await apiJson('/api/settings');
      store.appSettings = s;
    } catch {}

    // Open the page the URL names (a reload, a bookmark) — SHELL-2. Here, not after the
    // queue restore below: that takes seconds, all of them on the wrong page.
    import('./router.js').then(r => r.applyStartRoute()).catch(() => {});

    // Load per-device settings (output mode, device name)
    try {
      const ds = await apiJson('/api/user/device-settings');
      store.deviceName = ds.name || '';
      store.deviceOutputMode = ds.output_mode || 'default';
      store.deviceDlnaRendererUrl = ds.dlna_renderer_url || '';
      // Hide cast buttons immediately if local-only mode
      if (store.deviceOutputMode === 'local') {
        const cb = $('#playerCastBtn');
        const fb = document.getElementById('fpCastBtn');
        if (cb) cb.style.display = 'none';
        if (fb) fb.style.display = 'none';
      }
    } catch {}

    // Show/hide Spotify nav based on per-user settings
    const userHasSpotify = me.has_spotify || store.spotifyUser;
    const playlistsBtn = $('.nav-btn[data-page="playlists"]');
    const playlistsBnavBtn = $('.bnav-btn[data-page="playlists"]');
    if (me.hide_spotify) {
      playlistsBtn.style.display = 'none';
      if (playlistsBnavBtn) playlistsBnavBtn.style.display = 'none';
    } else if (!userHasSpotify) {
      playlistsBtn.style.opacity = '0.4';
      playlistsBtn.title = 'Spotify not connected — connect in Settings';
      if (playlistsBnavBtn) {
        playlistsBnavBtn.style.opacity = '0.4';
        playlistsBnavBtn.title = 'Spotify not connected';
      }
    } else {
      playlistsBtn.style.display = '';
      playlistsBtn.style.opacity = '';
      playlistsBtn.title = '';
      if (playlistsBnavBtn) {
        playlistsBnavBtn.style.display = '';
        playlistsBnavBtn.style.opacity = '';
        playlistsBnavBtn.title = '';
      }
    }
    // Search is always available (Deezer/YTMusic don't need credentials)
    $('#searchInput').placeholder = searchPlaceholder(store.searchProvider);

    // Start jobs polling
    refreshJobs();
    store.jobsInterval = setInterval(refreshJobs, 2000);

    // Mint a stream-scoped token (kept out of the session JWT) and refresh before
    // its 6h TTL expires; await once so the first stream URL has it.
    refreshStreamToken();
    if (store.streamTokenInterval) clearInterval(store.streamTokenInterval);
    store.streamTokenInterval = setInterval(refreshStreamToken, 5 * 3600 * 1000);

    // Restore player queue + initialize Up Next temp playlist (unified queue model)
    // Sequence restore: load the saved queue/index BEFORE Up Next's empty-queue
    // hydration decides whether to overwrite it (was a non-deterministic boot race
    // that could clobber the restored track/position).
    try { await getPlayerModule().then(m => m.loadQueueState()); }
    catch (e) { console.error('Queue restore failed', e); }
    // A cast that outlived the page (reload, discarded tab): take it up again. After the
    // queue, whose rows the server's track is matched against; not from the engine's
    // init(), which runs before login (cast-opravy, finding 2).
    import('./cast.js').then(c => c.restoreCast()).catch(() => {});
    initUpNext().catch(() => {});

    // Remote device control: connect SSE + start state reporting (needs the player
    // module + stream token, which exist by now).
    try { initRemote(); } catch {}

    // Load favorited artist IDs
    loadFavoritedArtistIds();

    // Load liked-songs set (drives every heart icon; re-fetched on each login)
    loadLikes(true).catch(() => {});

    // Restore previous search if any
    restoreSearch();

    autoFocus($('#searchInput'));
    requestNotificationPermission();
  } catch (e) {
    console.error('App start failed', e);
  }
}

// ── Init (called from app.js) ──
export function init() {
  // Run version check immediately (was an IIFE in original)
  checkVersion();

  $('#logoutBtn').addEventListener('click', () => logout());
  // The whole top bar is display:none below 640px, so on a phone this is the
  // only way out that is not the destructive "Reset device & log out".
  const accountLogout = $('#accountLogoutBtn');
  if (accountLogout) accountLogout.addEventListener('click', () => logout());

  $('#loginForm').addEventListener('submit', (e) => { e.preventDefault(); doLogin(); });
  $('#loginRetry').addEventListener('click', () => { _retryBusy(true); initApp(); });
  $('#loginForget').addEventListener('click', () => logout());
  $('#loginUser').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('#loginPass').focus(); }
  });

  // Listen for auth:logout event from api.js (avoids circular import)
  document.addEventListener('auth:logout', logout);

  // Which server this is. The published apps default to the author's instance,
  // so a self-hoster could not tell from the login screen which one answered.
  const instance = $('#loginInstance');
  if (instance) instance.textContent = window.__msLocal ? new URL(window.__msLocal.server).host : location.host;

  // Auto-login if token exists
  if (store.authToken) {
    _showConnecting();
    initApp();
  } else {
    $('#loginScreen').style.display = '';
    // autoFocus is a no-op on touch — raising the keyboard on load is exactly
    // the behaviour it exists to prevent, and that is wanted here too.
    autoFocus($('#loginUser'));
  }
}
