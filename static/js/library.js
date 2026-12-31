// library.js — Navidrome library playlists management

import { store } from './store.js';
import { $, $$, esc, escAttr, showToast, historyBack, showPlaylistPicker, showInputModal, showPlaylistFormModal, showConfirmModal, setArt, keyActivate, fmtTotal } from './utils.js';
import { batchAddMessage } from './pladdmsg.js';
import { apiJson, libraryWritesInFlight } from './api.js';
import { renderSongList } from './search.js';
import { renderCollRows, collSkeleton } from './collrow.js';
import { fetchPlaylistBpm, addBpmBadges, createBpmFilter, removeTempoFilter, mountedTempoFilter, addScanButton, hydrateBpmByName, initTempoFilter } from './bpm.js';
import { mountEnergySort, applyEnergySort, renderEnergySummary, clearEnergySummary, inViewOrder, energySortMode, playViewThroughUpNext, energySortFor, viewRange } from './plenergy.js';
import { attachContextMenu, buildActionsFor, showContextMenu, wasLongPress, makeKebabButton, playNext } from './contextmenu.js';
import { getPlayerModule } from './player_active.js';
import { loadLikes, getLikedTracks, likedCount } from './likes.js';
import { menuActions as offlineActions, available as offlineAvailable } from './offline.js';
import { playlistMenuActions } from './libmenu.js';
import { addOutsidePlaylist, remoteDeviceName } from './queue.js';
import { icon } from './icons.js';
import { shouldAsk, askReplace } from './partylock.js';

let libraryCache = null;
// Saved imported playlists (app-side store, NOT Navidrome). The render reads
// this array by index rather than a closure, so re-rendering after a
// rename/delete can never act on a stale copy.
let savedImportsCache = null;

// ── Library sub-tabs (Downloaded / Spotify / Podcasts / Mixes / Favorites) ──
// The former "My Spotify", "My Podcasts" and "Favorites" pages now live as
// sub-views inside #pageLibrary. Each sub-view is lazy-loaded the first time its
// tab is opened; the matching loader is imported dynamically to avoid load-order
// coupling. Container IDs are preserved from the old pages so their existing JS
// keeps working unchanged.
const _LIB_TABS = {
  downloaded: '#libTabDownloaded',
  offline:    '#pageOffline',
  spotify:    '#pagePlaylists',
  podcasts:   '#pagePodcasts',
  mixes:      '#pageMixes',
  manager:    '#pagePlManager',
  favorites:  '#pageFavorites',
};
let _activeLibTab = null;
const _loadedLibTabs = new Set();
// One-shot: the sub-tab loadLibraryPage should restore next time Library is
// (re)entered. Set by showLibrarySubView when a detail overlay borrows another
// sub-view's container. See showLibrarySubView / loadLibraryPage.
let _returnLibTab = null;

function _spotifyHidden() {
  // A known API outage hides the tab regardless of per-user OAuth: the 403 is
  // app-level (expired Premium on the app owner's account), so a user's own
  // refresh token does not rescue it. Only a *reported* outage counts — absent
  // status means "no information", which must not hide anything.
  if (store.spotifyStatus && store.spotifyStatus.available === false) return true;
  return !!(store.currentUser && store.currentUser.hide_spotify);
}

// Show/hide the Spotify sub-tab button per the hide_spotify user setting. The
// settings.js #settingHideSpotify handler can't be edited, so we re-read the
// setting whenever the Library page is (re)entered rather than reacting live.
function _applySpotifyTabVisibility() {
  const tabBtn = $('#libraryTabs .sp-tab[data-lib-tab="spotify"]');
  if (tabBtn) tabBtn.style.display = _spotifyHidden() ? 'none' : '';
}

// Toggle which sub-view container + tab button is active (no loading).
function _setActiveLibTab(name, bypassGate = false) {
  if (!_LIB_TABS[name] || (name === 'offline' && !window.__msLocal)) name = 'downloaded';
  if (!bypassGate && name === 'spotify' && _spotifyHidden()) name = 'downloaded';
  _activeLibTab = name;
  $$('#libraryTabs .sp-tab').forEach(t => {
    const on = t.dataset.libTab === name;
    t.classList.toggle('active', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  Object.entries(_LIB_TABS).forEach(([key, sel]) => {
    const el = $(sel);
    if (el) el.style.display = key === name ? '' : 'none';
  });
}

// Reveal the Library page + a sub-view container WITHOUT (re)loading it. Used by
// cross-module detail openers (e.g. opening a Spotify playlist from search) that
// render their own content into a moved sub-view.
export function showLibrarySubView(name) {
  const page = $('#pageLibrary');
  if (page) page.style.display = '';
  // Revealing a sub-view to host a detail overlay must not permanently move the
  // user's sub-tab: an imported playlist renders into #playlistDetail, which
  // lives inside the Spotify sub-view, so without this an import opened from
  // Downloaded (or from Search) would leave Library sitting on Spotify's tab.
  // `|| 'downloaded'`: with no sub-tab opened yet the user's place is the
  // default one, NOT the container we're about to borrow.
  if (name !== _activeLibTab) _returnLibTab = _activeLibTab || 'downloaded';
  // bypassGate: a caller is about to render detail into this container, so show
  // it even if its tab is gated (e.g. Spotify hidden) — else detail renders hidden.
  _setActiveLibTab(name, true);
}

// Switch sub-tab: activate it and lazy-load its content the first time.
export function switchLibraryTab(name, force) {
  _setActiveLibTab(name);
  name = _activeLibTab; // normalized (may have fallen back to 'downloaded')
  if (!force && _loadedLibTabs.has(name)) {
    // A mix downloaded since the last visit belongs in the Downloaded list.
    if (name === 'mixes') _lazyTab(name, () => import('./mixes.js'), m => m.refreshMixLibrary());
    // Playlists may have changed in another view since the last visit.
    if (name === 'manager') _lazyTab(name, () => import('./plmanager.js'), m => m.loadPlManager());
    // …and so may the Downloaded list, from any page (GitHub #12).
    if (name === 'downloaded' && _gridDirty) _quietReloadGrid();
    return;
  }
  _loadedLibTabs.add(name);
  _clearTabError(name);
  if (name === 'downloaded') loadLibrary();
  else if (name === 'spotify') _lazyTab(name, () => import('./spotify.js'), m => m.loadPlaylists());
  else if (name === 'podcasts') _lazyTab(name, () => import('./podcasts.js'), m => m.loadPodcasts());
  else if (name === 'mixes') _lazyTab(name, () => import('./mixes.js'), m => m.loadMixesPage());
  else if (name === 'manager') _lazyTab(name, () => import('./plmanager.js'), m => m.loadPlManager());
  else if (name === 'favorites') _lazyTab(name, () => import('./favorites.js'), m => m.loadFavorites());
}

// A tab's module that does not arrive (offline, a flaky phone connection, a
// deploy that replaced the file) used to leave a blank tab and an uncaught
// error — and Spotify, Podcasts and Artists stayed blank for the session, since
// the tab already counted as loaded (SHELL-8). Only the IMPORT is caught here:
// the loader's own failures are the module's to show.
//
// Chromium remembers a failed import for the life of the page: the same import()
// fails again without a request (measured 2026-12-29). So the files only these tabs
// load are FETCHED first — a failure there poisons nothing, Try again really tries,
// and the music plays on (a page reload would stop it). The other tabs' modules
// are part of the start-up graph. tests/js/library_menu.test.mjs checks the list.
const _LAZY_FILES = {
  mixes: ['./mixes.js', './mixfilter.js', './mixjobs.js', './mixdjs.js'],
  manager: ['./plmanager.js', './plmdrop.js'],
};
const _lazyArrived = new Set();

async function _lazyTab(name, load, run) {
  let m;
  try {
    if (!_lazyArrived.has(name)) {
      await Promise.all((_LAZY_FILES[name] || []).map(async f => {
        const r = await fetch(new URL(f, import.meta.url));
        if (!r.ok) throw new Error(`${f}: ${r.status}`);
      }));
    }
    m = await load();
    _lazyArrived.add(name);
  } catch {
    _loadedLibTabs.delete(name);
    _showTabError(name);
    return;
  }
  _clearTabError(name);
  run(m);
}

// A box ON TOP of the tab's own markup, never instead of it: the module that
// failed to load owns that markup and needs it intact when Retry brings it in.
function _showTabError(name) {
  const host = $(_LIB_TABS[name]);
  if (!host) return;
  _clearTabError(name);
  const box = document.createElement('div');
  box.className = 'empty-state lib-tab-error';
  box.innerHTML = `<p>${navigator.onLine === false ? "You're offline, so" : 'Something went wrong, and'} this tab couldn't load.</p>
    <div class="empty-state-actions">
      <button type="button" class="btn-check-new" data-act="retry">Try again</button>
      <button type="button" class="btn-check-new" data-act="reload">Reload app</button>
    </div>`;
  box.querySelector('[data-act="retry"]').addEventListener('click', () => {
    if (_activeLibTab === name) switchLibraryTab(name, true);
  });
  // A deploy that replaced the module needs the new page, not another try.
  box.querySelector('[data-act="reload"]').addEventListener('click', () => location.reload());
  host.prepend(box);
}

function _clearTabError(name) {
  const host = $(_LIB_TABS[name]);
  const old = host && host.querySelector(':scope > .lib-tab-error');
  if (old) old.remove();
}

// A failed load in the Library itself (SHELL-9): say so, and offer the retry.
function _loadError(el, what, retry) {
  el.innerHTML = `<div class="empty-state"><p>Couldn't load ${esc(what)}${navigator.onLine === false ? " — you're offline" : ' — the server did not answer'}.</p>
    <div class="empty-state-actions"><button type="button" class="btn-check-new" data-act="retry">Try again</button></div></div>`;
  el.querySelector('[data-act="retry"]').addEventListener('click', retry);
}

// The playlist manager changed a playlist: the Downloaded list (track counts,
// covers) reloads the next time its tab is opened.
export function markLibraryStale() {
  _loadedLibTabs.delete('downloaded');
}

// Restore the borrowed sub-tab after a detail overlay closes via Back.
// closePlaylistDetail re-enters an already-current 'library' page, and
// switchPage early-returns there WITHOUT running the page loader — so
// loadLibraryPage never gets the chance to put the sub-tab back. Same
// discipline as playlistimport.js's popstate re-assert.
function _restoreLibTabAfterOverlay() {
  if (!_returnLibTab) return;
  const page = $('#pageLibrary');
  if (!page || page.offsetParent === null) return;   // not on Library right now
  const pd = $('#playlistDetail');
  if (pd && pd.offsetParent !== null) return;        // overlay still open
  const back = _returnLibTab;
  _returnLibTab = null;
  switchLibraryTab(back);
}

// Page loader registered with the router for 'library'. Applies the Spotify-tab
// visibility gate, then shows the active sub-tab (defaulting to Downloaded).
export function loadLibraryPage() {
  _applySpotifyTabVisibility();
  const back = _returnLibTab;
  _returnLibTab = null;
  switchLibraryTab(back || _activeLibTab || 'downloaded');
}

// Set the opened-playlist header: track count + total length (summed from the
// live track list, each track carries duration_ms from the playlist endpoint).
function _setLibDetailCount() {
  $('#libDetailCount').textContent = _countText(currentLibPlaylistTracks);
}

// "4 tracks · 20 min" — a playlist and Liked Songs say it the same way (LIBRARY-11).
function _countText(tracks, n = tracks.length) {
  const totalSec = tracks.reduce((a, t) => a + ((t && t.duration_ms) || 0), 0) / 1000;
  const total = fmtTotal(totalSec);
  return `${n} ${n === 1 ? 'track' : 'tracks'}` + (total ? ` · ${total}` : '');
}
let currentLibPlaylistId = null;
let currentLibPlaylistName = '';
let currentLibPlaylistDesc = '';
let currentLibPlaylistTracks = [];

// ── Multi-select state for playlist detail tracks ──
// Separate from the bulk-checkbox mode; lives only while detail view is open.
let _selectSet = new Set(); // indices of selected cards
let _lastSelectIdx = -1;    // last single-clicked index for shift-range

// Current playlist context for the (persistent) #libraryTracks context menu.
// The menu listener is attached ONCE on the persistent node; each detail load
// just updates this var so the handler reads the current playlist — avoids
// re-attaching (and leaking) listeners on every visit.
let _ctxPlaylistId = null;
let _ctxPlaylistName = '';

// ── Load Playlists ──
export async function loadLibrary() {
  const grid = $('#libraryGrid');
  if (!grid) return;
  $('#libraryDetail').style.display = 'none';
  const likedDetail = $('#likedSongsDetail');
  if (likedDetail) likedDetail.style.display = 'none';
  $('#libraryList').style.display = '';
  _refreshLikedCount();
  loadLikes().then(_refreshLikedCount);
  // Its own section, its own store — loaded in parallel so a Navidrome outage
  // doesn't take the imported playlists down with it (or vice versa).
  loadSavedImports();
  collSkeleton(grid, 6);
  try {
    const data = await apiJson('/api/library/playlists');
    libraryCache = (data.playlists || []).filter(p => !_pendingPlaylistDeletes.has(p.id));
    _gridDirty = false;
    renderLibraryGrid(libraryCache, grid);
  } catch (e) {
    _loadError(grid, 'your playlists', () => loadLibrary());
  }
}

// ── Saved imported playlists ──
// An imported playlist can't be a Navidrome playlist (Navidrome only holds
// tracks the user owns), so saved imports live in an app-side store and get
// their own clearly-labelled section under the Navidrome grid. They stream;
// they enter Navidrome only via the explicit "Download All" on the playlist.
const _IMPORT_SOURCE_LABEL = { spotify: 'Spotify', deezer: 'Deezer', paste: 'Pasted links' };

async function loadSavedImports() {
  if (!$('#importedGrid')) return;
  try {
    const data = await apiJson('/api/import/saved');
    savedImportsCache = data.playlists || [];
  } catch (e) {
    // Nothing saved / no store on this server: the section simply isn't there.
    savedImportsCache = [];
  }
  renderImportedGrid();
}

function renderImportedGrid() {
  const section = $('#importedSection');
  const grid = $('#importedGrid');
  if (!section || !grid) return;
  const playlists = savedImportsCache || [];
  // No saved imports → the whole section (heading and subtitle included) is out.
  if (!playlists.length) {
    section.style.display = 'none';
    grid.innerHTML = '';
    return;
  }
  section.style.display = '';
  const countEl = $('#importedCount');
  if (countEl) countEl.textContent = playlists.length === 1 ? '1 playlist' : `${playlists.length} playlists`;
  renderCollRows(grid, playlists, {
    thumb: (pl) => pl.image || '',
    fallback: () => '&#9835;',
    title: (pl) => pl.name,
    meta: (pl) => `${pl.count || 0} track${pl.count === 1 ? '' : 's'}${pl.source ? ' · ' + (_IMPORT_SOURCE_LABEL[pl.source] || pl.source) : ''} · Imported`,
    onClick: (pl) => _openSavedImport(pl),
    menu: (pl) => _savedImportMenu(pl),
  });
}

function _savedImportMenu(pl) {
  if (!pl) return null;
  return {
    title: pl.name,
    actions: [
      { label: 'Open', icon: icon('open'), onClick: () => _openSavedImport(pl) },
      { label: 'Play all', icon: icon('play'), onClick: () => _playSavedImport(pl, true) },
      { label: 'Add all to queue', icon: icon('queueAdd'), onClick: () => _playSavedImport(pl, false) },
      { divider: true },
      { label: 'Rename…', icon: icon('edit'), onClick: () => _renameSavedImport(pl) },
      { label: 'Remove from library', icon: icon('close'), danger: true, onClick: () => _deleteSavedImport(pl) },
    ],
  };
}

// The list endpoint carries no tracks — the detail one does.
function _fetchSavedImport(id) {
  return apiJson(`/api/import/saved/${encodeURIComponent(id)}`);
}

async function _openSavedImport(pl) {
  try {
    const full = await _fetchSavedImport(pl.id);
    const m = await import('./playlistimport.js');
    m.openSavedImport(full, 'library');
  } catch (e) {
    showToast(e.message || 'Failed to open imported playlist', true);
  }
}

async function _playSavedImport(pl, playNow) {
  try {
    const full = await _fetchSavedImport(pl.id);
    // Player-shaped, and deliberately WITHOUT the source track id — these are
    // Spotify/Deezer ids, not Navidrome song ids, and the stream resolver must
    // match by name/artist (falling back to YouTube) as it does for any import.
    const tracks = (full.tracks || []).map(t => ({
      name: t.name,
      artist: t.artist || '',
      album: t.album || '',
      image: t.image || '',
      duration_ms: t.duration_ms || 0,
      type: 'track',
    }));
    if (!tracks.length) { showToast('Empty playlist'); return; }
    if (playNow && shouldAsk() && !(await askReplace({ tracks, title: pl.name }))) return;
    // Not a Navidrome playlist — clear any playlist mode so nothing tries to
    // write the queue back to one.
    store.playlistMode = null;
    if (playNow) {
      const u = await import('./upnext.js');
      u.playTracks(tracks, 0, { allowed: true });
    } else {
      const m = await getPlayerModule();
      m.addToQueue(tracks);
    }
  } catch (e) {
    showToast('Failed: ' + (e.message || ''), true);
  }
}

async function _renameSavedImport(pl) {
  const name = await showInputModal('Rename imported playlist', pl.name, { okLabel: 'Rename' });
  if (!name || name === pl.name) return;
  try {
    await apiJson(`/api/import/saved/${encodeURIComponent(pl.id)}`, { method: 'PUT', body: { name } });
    pl.name = name;            // the cache is what renderImportedGrid reads
    renderImportedGrid();
    showToast('Renamed');
  } catch (e) {
    showToast('Rename failed', true);
  }
}

async function _deleteSavedImport(pl) {
  const ok = await showConfirmModal('Remove imported playlist?',
    `"${pl.name}" will be removed from your Library. Any tracks you already downloaded stay in Navidrome.`,
    { okLabel: 'Remove' });
  if (!ok) return;
  try {
    await apiJson(`/api/import/saved/${encodeURIComponent(pl.id)}`, { method: 'DELETE' });
    savedImportsCache = (savedImportsCache || []).filter(p => p.id !== pl.id);
    renderImportedGrid();
    showToast(`Removed "${pl.name}"`);
  } catch (e) {
    showToast('Remove failed', true);
  }
}

function renderLibraryGrid(playlists, grid) {
  renderCollRows(grid, playlists, {
    emptyHtml: '<div class="empty-state"><p>No playlists yet — tap + New playlist above, or download an album to get started.</p></div>',
    thumb: (pl) => pl.image || '',
    fallback: () => '&#9835;',
    title: (pl) => pl.name,
    meta: (pl) => `${pl.songCount} tracks${pl.duration ? ' · ' + fmtTotal(pl.duration) : ''}`,
    onClick: (pl) => loadLibraryDetail(pl.id),
    menu: (pl) => _libraryPlaylistMenu(pl),
  }).forEach((row, i) => {
    const pl = playlists[i];
    // An empty playlist has nothing to play: no ▶ that could only say so.
    if (pl && pl.songCount > 0) _addRowPlay(row, `Play ${pl.name}`, () => _playLibraryPlaylist(pl, true));
  });
}

// ▶ on a row of the Library list (LIBRARY-16): the most common action on this
// page without opening the playlist or its menu. Same play as ⋯ → Play all.
function _addRowPlay(row, label, onPlay) {
  if (row.querySelector(':scope > .coll-play-btn')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'coll-play-btn';
  btn.title = 'Play';
  btn.setAttribute('aria-label', label);
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  // The row opens the playlist on a click; this one only plays.
  btn.addEventListener('click', (e) => { e.stopPropagation(); onPlay(); });
  row.insertBefore(btn, row.querySelector(':scope > .kebab-btn'));
}

function _libraryPlaylistMenu(pl) {
  if (!pl) return null;
  return { title: pl.name, actions: _playlistActions(pl, false) };
}

// One ⋯ menu for a playlist wherever it opens (LIBRARY-9): the same actions,
// words and icons from its row in the list and from its open hero. Each handler
// takes the playlist it was opened for, so a row's menu never acts on whatever
// playlist happened to be open last.
function _playlistActions(pl, inHero) {
  return playlistMenuActions({
    play: () => _playLibraryPlaylist(pl, true),
    queue: () => _playLibraryPlaylist(pl, false),
    edit: () => _editLibPlaylist(pl),
    cover: () => _changeLibCover(pl),
    duplicate: () => _duplicateLibPlaylist(pl),
    merge: () => _mergeIntoLibPlaylist(pl),
    share: () => _exportLibPlaylist(pl),
    offline: offlineActions('playlist', pl),
    remove: () => (inHero ? _deleteOpenLibPlaylist() : _deleteLibraryPlaylist(pl)),
  }, { inHero });
}

// The playlist the hero shows, in the shape the list rows carry.
function _openPl() {
  return currentLibPlaylistId
    ? { id: currentLibPlaylistId, name: currentLibPlaylistName, description: currentLibPlaylistDesc }
    : null;
}

function _isOpen(id) {
  return id === currentLibPlaylistId && _visible('#libraryDetail');
}

// After an edit: the open playlist redraws itself, the list reads itself again.
function _afterPlaylistEdit(id) {
  libraryCache = null;
  if (_isOpen(id)) loadLibraryDetail(id);
  else _quietReloadGrid();
}

async function _fetchPlaylistTracks(id) {
  const data = await apiJson(`/api/library/playlist/${id}`);
  return data.tracks || [];
}

async function _playLibraryPlaylist(pl, playNow) {
  try {
    const tracks = await _fetchPlaylistTracks(pl.id);
    if (!tracks.length) { showToast('Empty playlist'); return; }
    if (playNow) {
      if (shouldAsk() && !(await askReplace({ tracks, title: pl.name }))) return;
      // Mode is named playlist — playTracks will not mirror (guarded by isUpNextActive)
      store.playlistMode = { id: pl.id, name: pl.name };
      const u = await import('./upnext.js');
      u.playTracks(tracks, 0, { allowed: true });
    } else {
      await _queueTracks(tracks);
    }
  } catch (e) {
    showToast('Failed: ' + e.message);
  }
}

// Undoable playlist deletes: the actual DELETE fires only after a 5s window
// elapses without the user tapping "Undo". Keyed by id so Undo can cancel it.
const _pendingPlaylistDeletes = new Map(); // id -> timeout handle

function _schedulePlaylistDelete(id, name, onRestore) {
  if (_pendingPlaylistDeletes.has(id)) return; // already pending
  const timer = setTimeout(async () => {
    _pendingPlaylistDeletes.delete(id);
    try {
      await apiJson(`/api/library/playlist/${id}`, { method: 'DELETE' });
    } catch (e) {
      showToast('Delete failed');
      if (onRestore) onRestore();
    }
  }, 5000);
  _pendingPlaylistDeletes.set(id, timer);
  showToast(`Deleted "${name}"`, false, {
    actionLabel: 'Undo',
    duration: 5000,
    onAction: () => {
      const t = _pendingPlaylistDeletes.get(id);
      if (t) { clearTimeout(t); _pendingPlaylistDeletes.delete(id); }
      if (onRestore) onRestore();
      showToast('Restored');
    },
  });
}

async function _deleteLibraryPlaylist(pl) {
  const ok = await showConfirmModal('Delete playlist?', `"${pl.name}" will be deleted.`, { okLabel: 'Delete' });
  if (!ok) return;
  // Optimistically drop the card; the DELETE fires after the undo window.
  if (Array.isArray(libraryCache)) {
    libraryCache = libraryCache.filter(p => p.id !== pl.id);
    const grid = $('#libraryGrid');
    if (grid) renderLibraryGrid(libraryCache, grid);
  }
  _schedulePlaylistDelete(pl.id, pl.name, _restoreLibraryGrid);
}

// Undo, or a delete that failed, up to 5 s later: another playlist may be open by now,
// and loadLibrary would close it.
function _restoreLibraryGrid() {
  libraryCache = null;
  _quietReloadGrid();
}

// ── Playlist Detail ──
// `again` = { name }: opened by the router on the entry it had before a reload.
export async function loadLibraryDetail(id, again) {
  currentLibPlaylistId = id; store.openLibPlaylistId = id;
  // A reload of the open detail keeps its history entry: a second one is a dead Back.
  const reload = _visible('#libraryDetail');
  $('#libraryList').style.display = 'none';
  $('#libraryDetail').style.display = '';
  if (!reload) {
    const known = (Array.isArray(libraryCache) && libraryCache.find(p => p.id === id)) || again || {};
    const entry = { layer: 'libraryDetail', open: { kind: 'playlist', id, name: known.name || '', user: store.currentUser?.username || '' } };
    if (again) history.replaceState(entry, ''); else history.pushState(entry, '');
    _openLibTools(false);
    // The header and the hero's ⋯ act on THIS playlist while it loads and if that
    // fails: never the one that was open before, under this one's id.
    const pl = known;
    currentLibPlaylistTracks = [];
    currentLibPlaylistName = pl.name || '';
    currentLibPlaylistDesc = '';
    $('#libDetailName').textContent = currentLibPlaylistName;
    $('#libDetailCount').textContent = '';
    const oldDesc = $('#libDetailDesc');
    if (oldDesc) oldDesc.style.display = 'none';
    setArt($('#libDetailImg'), pl.image);
    clearEnergySummary('#libDetailCount');
  }
  const noMatch = $('#libraryDetail .bpm-empty');
  if (noMatch) noMatch.remove();
  const tracksEl = $('#libraryTracks');
  tracksEl.classList.remove('grid');
  tracksEl.innerHTML = Array(10).fill('<div class="skeleton skeleton-row"></div>').join('');
  // Nothing to play until the rows are here (and none if it is empty).
  ['#playLibPlaylist', '#queueLibPlaylist', '#shuffleLibPlaylist'].forEach(sel => { const b = $(sel); if (b) b.disabled = true; });
  try {
    const data = await apiJson(`/api/library/playlist/${id}`);
    if (currentLibPlaylistId !== id) return;   // another playlist was opened meanwhile
    currentLibPlaylistTracks = data.tracks || [];
    currentLibPlaylistName = data.name || '';
    currentLibPlaylistDesc = data.description || '';
    $('#libDetailName').textContent = data.name || '';
    const descEl = $('#libDetailDesc');
    if (descEl) {
      descEl.textContent = currentLibPlaylistDesc;
      descEl.style.display = currentLibPlaylistDesc ? '' : 'none';
    }
    setArt($('#libDetailImg'), data.image);
    _setLibDetailCount();
    clearEnergySummary('#libDetailCount');
    energySortFor(id);
    _renderLibDetailTracks(id);
    // BPM: filter bar with scan button, fetch cached BPM, add badges
    const bpmFilter = _initBpmFilter(id);
    mountEnergySort('#libraryTracks', id, () => _refreshEnergyView(id));
    _syncLibTools();
    fetchPlaylistBpm(id).then(() => {
      if (currentLibPlaylistId !== id) return;
      addBpmBadges('#libraryTracks');
      if (bpmFilter && bpmFilter._refreshCoverage) bpmFilter._refreshCoverage();
      _refreshEnergyView(id);
    });
  } catch (e) {
    if (currentLibPlaylistId !== id) return;
    _loadError(tracksEl, 'this playlist', () => loadLibraryDetail(id));
  }
}

// Render + (re)attach all per-card handlers for the opened playlist. Factored out
// of loadLibraryDetail so a drag-reorder can re-render locally (instant feedback)
// without a refetch, keeping index-based checkbox/remove handlers in sync.
function _renderLibDetailTracks(id) {
  // Rows, like every other track list — the per-row controls below hang off
  // the elements this returns, which carry .card exactly as the old grid did.
  renderSongList(currentLibPlaylistTracks, '#libraryTracks', { withArt: true, check: false, emptyText: 'This playlist is empty' });
  _syncEmptyPlaylist();
  // Hold the array element itself, so every per-row action can ask the data
  // where this track is now instead of trusting the order it was rendered in.
  $$('#libraryTracks .card').forEach((card, i) => { card._libTrack = currentLibPlaylistTracks[i]; });
  // Tracks from a Navidrome playlist are definitively in the library —
  // mark them so openModal shows the Delete button without waiting for checkLibrary.
  _markTracksInLibrary('#libraryTracks', currentLibPlaylistTracks);
  // Override context menu: inject libraryPlaylistId/Name so right-click offers
  // "Remove from playlist" and "Delete from library" actions.
  _attachLibraryTrackContextMenu(id, currentLibPlaylistName);
  _attachLibraryKebabs(id, currentLibPlaylistName);
  _addBulkCheckboxes();
  _addSelectListeners();
  _addRemoveButtons(id);
  _addDragHandles(id);
  // Restore BPM badges from cache (fetchPlaylistBpm populates it on first load;
  // a local re-render after reorder would otherwise drop them).
  addBpmBadges('#libraryTracks');
  applyEnergySort('#libraryTracks');
}

// An empty playlist (LIBRARY-8): nothing to play, so the hero's Play All, Add all
// and Shuffle are disabled, and the empty state says how to fill it. The tools above
// the list hide in CSS (`#libraryTracks > .empty-state`), so the CTA keeps that class.
function _syncEmptyPlaylist() {
  const empty = !currentLibPlaylistTracks.length;
  ['#playLibPlaylist', '#queueLibPlaylist', '#shuffleLibPlaylist'].forEach(sel => {
    const b = $(sel);
    if (b) b.disabled = empty;
  });
  if (!empty) return;
  const box = $('#libraryTracks > .empty-state');
  if (!box) return;
  box.classList.add('lib-empty-cta');
  box.innerHTML = `<p>This playlist is empty.</p>
    <p class="lib-empty-how">Search for a song and choose &#8942; &rarr; Add to playlist, or bring a whole playlist in by its link.</p>
    <div class="empty-state-actions">
      <button type="button" class="btn-check-new" data-act="search">Search</button>
      <button type="button" class="btn-check-new" data-act="import">Import a playlist link</button>
    </div>`;
  box.querySelector('[data-act="search"]').addEventListener('click', async () => {
    const r = await import('./router.js');
    r.switchPage('search');
    const input = $('#searchInput');
    if (input) setTimeout(() => input.focus(), 50);
  });
  box.querySelector('[data-act="import"]').addEventListener('click', () => {
    import('./playlistimport.js').then(m => m.openImportModal());
  });
}

// The energy order and the header summary read the BPM cache; call once it holds
// this playlist (a later playlist may have been opened meanwhile).
function _refreshEnergyView(id) {
  if (id !== currentLibPlaylistId) return;
  applyEnergySort('#libraryTracks');
  renderEnergySummary(currentLibPlaylistTracks, '#libDetailCount');
}

// ── Drag-to-reorder (mouse + touch via Pointer Events) ──
// A dedicated per-card handle drives reordering; the card itself stays
// non-draggable so the existing bulk-select checkbox + modifier-click capture
// handlers are untouched.
function _addDragHandles(playlistId) {
  $$('#libraryTracks .card').forEach(card => {
    if (card.querySelector('.card-drag-handle')) return;
    const handle = document.createElement('span');
    handle.className = 'card-drag-handle';
    handle.title = 'Drag to reorder';
    handle.innerHTML = '&#x2630;';
    // Swallow clicks so the handle never opens the track modal.
    handle.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
    card.style.position = 'relative';
    card.appendChild(handle);
    _wireDragHandle(handle, card, playlistId);
  });
}

function _wireDragHandle(handle, card, playlistId) {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const container = $('#libraryTracks');
    if (!container) return;
    const cards0 = () => Array.from(container.querySelectorAll('.card'));
    const start = cards0();
    const fromIdx = start.indexOf(card);
    if (fromIdx < 0) return;
    // A handle of a selected row takes the whole selection along, in its own order.
    const block = _selectSet.has(fromIdx) ? start.filter((c, i) => _selectSet.has(i)) : [card];
    block.forEach(c => c.classList.add('lib-dragging'));
    let moved = false;
    const onMove = (ev) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const overCard = el && el.closest('#libraryTracks .card');
      if (!overCard || block.includes(overCard)) return;
      const sibs = cards0();
      const overIdx = sibs.indexOf(overCard);
      const curIdx = sibs.indexOf(card);
      if (overIdx < 0 || curIdx < 0) return;
      // Move the dragged rows toward the hovered card (works for list + grid).
      // Into the hovered card's OWN parent: since the playlist became a row list the
      // rows sit in a wrapper inside #libraryTracks, and inserting into the outer
      // container threw NotFoundError ("not a child of this node") on every move —
      // the row never left its place. Only a drop past the last row, where the
      // reference node is null and the call degrades to an append, did anything.
      const parent = overCard.parentNode;
      const ref = overIdx < curIdx ? overCard : overCard.nextSibling;
      // The next row may itself be selected: skip to the first one that stays.
      let at = ref;
      while (at && block.includes(at)) at = at.nextSibling;
      block.forEach(c => parent.insertBefore(c, at));
      moved = true;
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      block.forEach(c => c.classList.remove('lib-dragging'));
      if (!moved) return;
      const order = cards0().map(c => start.indexOf(c));   // new place -> old place
      // A redraw during the drag left other rows here: nothing of it can be saved.
      if (order.length !== start.length || order.includes(-1)) return;
      if (order.every((from, to) => from === to)) return;
      _commitLibReorder(playlistId, order, block.length > 1 ? block.map(c => start.indexOf(c)) : []);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  });
}

async function _commitLibReorder(playlistId, order, selected = []) {
  if (order.length !== currentLibPlaylistTracks.length) { loadLibraryDetail(playlistId); return; }
  const before = currentLibPlaylistTracks.map(t => t.id).filter(Boolean);   // what was drawn before this drag
  // Bring the local model to the order the drag already produced in the DOM.
  currentLibPlaylistTracks = order.map(i => currentLibPlaylistTracks[i]);
  // Re-render locally so index-based checkbox/remove handlers resync to new order.
  _renderLibDetailTracks(playlistId);
  const filter = $('#libraryDetail .bpm-filter');   // fresh rows: hide the filtered ones again
  if (filter) filter._refreshCoverage();
  _setLibDetailCount();
  // The moved rows stay selected, so they can be moved on or acted on.
  if (selected.length) {
    selected.forEach(i => _selectSet.add(order.indexOf(i)));
    _updateSelectUI();
  }
  const songIds = currentLibPlaylistTracks.map(t => t.id).filter(Boolean);
  try {
    await apiJson(`/api/library/playlist/${playlistId}/reorder`, {
      method: 'PUT', body: { song_ids: songIds, read_ids: before },
    });
  } catch (e) {
    showToast('Failed to reorder — reloading');
    loadLibraryDetail(playlistId);
  }
}

// ── Fix #1: mark Navidrome playlist tracks as inLibrary so openModal shows Delete ──
function _markTracksInLibrary(containerSelector, tracks) {
  $$(`${containerSelector} .card`).forEach((card, i) => {
    try {
      const item = JSON.parse(card.dataset.item);
      item.inLibrary = true;
      card.dataset.item = JSON.stringify(item);
      // Add visual badge if not already present
      if (!card.querySelector('.in-library-badge')) {
        card.classList.add('in-library');
        const badge = document.createElement('div');
        badge.className = 'in-library-badge';
        badge.textContent = 'In Library';
        card.appendChild(badge);
      }
    } catch {}
  });
}

// ── Fix #2: override context menu on libraryTracks with playlist context ──
// Re-attaches with augmented getItem that adds "Remove from playlist" and
// "Delete from library" actions. Resets __ctxAttached so attachContextMenu
// replaces the previous handler from renderResults.
// Build the menu info for a library-detail track card. Shared by both the
// right-click/long-press context menu and the visible ⋯ kebab so they offer
// identical actions (including multi-select and Remove/Delete from library).
function _libTrackIndex(cardEl) {
  return cardEl && cardEl._libTrack ? currentLibPlaylistTracks.indexOf(cardEl._libTrack) : -1;
}

function _libraryTrackInfo(targetEl, playlistId, playlistName) {
  try {
    const item = JSON.parse(targetEl.dataset.item);
    const idx = _libTrackIndex(targetEl);
    // If this card is part of a multi-selection, build a multi-track menu.
    // _selectSet is keyed by DOM position (the checkboxes), not by track index.
    const domIdx = Array.from($$('#libraryTracks .card')).indexOf(targetEl);
    if (_selectSet.size > 1 && _selectSet.has(domIdx)) {
      return _buildMultiSelectMenu(playlistId, playlistName);
    }
    const type = item.type || 'track';
    const base = buildActionsFor(item, type, { inLibrary: true });
    // Inject "Remove from this playlist" before Delete at the end
    const removeAction = {
      label: `Remove from "${playlistName}"`, icon: icon('close'), danger: false,
      onClick: () => _removeTrackFromPlaylist(playlistId, item, idx),
    };
    const deleteAction = {
      label: 'Delete from library', icon: icon('trash'), danger: true,
      onClick: () => _deleteTrackFromLibrary(item),
    };
    return {
      item,
      type,
      actions: [...base, { divider: true }, removeAction, deleteAction],
    };
  } catch { return null; }
}

function _attachLibraryTrackContextMenu(playlistId, playlistName) {
  const el = $('#libraryTracks');
  if (!el) return;
  // Update the current playlist context; the listener below reads these module
  // vars, so re-renders only refresh the context — never reset __ctxAttached.
  _ctxPlaylistId = playlistId;
  _ctxPlaylistName = playlistName;
  // Attach the listener exactly once on the persistent #libraryTracks node.
  attachContextMenu(el, {
    selector: '.card[data-item]',
    getItem: (targetEl) => _libraryTrackInfo(targetEl, _ctxPlaylistId, _ctxPlaylistName),
  });
}

// Replace the generic kebabs (added by renderResults) with library-context ones
// so the ⋯ button offers the same Remove/Delete actions as right-click.
function _attachLibraryKebabs(playlistId, playlistName) {
  $$('#libraryTracks .card').forEach(card => {
    const old = card.querySelector('.kebab-btn');
    if (old) old.remove();
    const kebab = makeKebabButton(() => _libraryTrackInfo(card, playlistId, playlistName), { className: 'kebab-lib' });
    card.appendChild(kebab);
  });
}

async function _removeTrackFromPlaylist(playlistId, item, idx) {
  if (!(idx >= 0)) { showToast('That track is no longer in this playlist'); return; }
  const ok = await showConfirmModal('Remove from playlist?',
    `"${item.artist ? item.artist + ' - ' : ''}${item.name || ''}" stays in your library.`,
    { okLabel: 'Remove', danger: false });
  if (!ok) return;
  try {
    // remove-by-name, WITH the index. The index alone (DELETE /tracks) goes
    // straight to Subsonic's songIndexToRemove, so a view that has drifted from
    // the server (another device reordered the playlist) deletes a DIFFERENT
    // row. remove-by-name re-reads the playlist and only honours the index when
    // the name and artist still sit on it; otherwise it falls back to the name
    // match, and removes nothing (404) when there is none.
    await apiJson(`/api/library/playlist/${playlistId}/remove-by-name`, {
      method: 'POST',
      body: { name: item.name || '', artist: item.artist || '', index: idx },
    });
    showToast('Removed from playlist');
    loadLibraryDetail(playlistId);
  } catch (e) {
    showToast('Failed: ' + (e.message || ''));
  }
}

async function _deleteTrackFromLibrary(item) {
  try {
    const check = await apiJson('/api/library/track/check-playlists', {
      method: 'POST',
      body: { name: item.name || '', artist: item.artist || '' },
    });
    let msg = 'This removes it from the library permanently.';
    if (check.in_playlists && check.in_playlists.length) {
      msg += `\n\nThis track is in ${check.in_playlists.length} playlist(s):\n` +
        check.in_playlists.map(p => `• ${p.name}`).join('\n');
    }
    const ok = await showConfirmModal(`Delete "${item.artist} - ${item.name}"?`, msg, { okLabel: 'Delete' });
    if (!ok) return;
    await apiJson('/api/library/track/delete', {
      method: 'POST',
      body: { name: item.name || '', artist: item.artist || '' },
    });
    showToast('Track deleted');
    if (currentLibPlaylistId) loadLibraryDetail(currentLibPlaylistId);
  } catch (e) {
    showToast(e.message || 'Failed to delete');
  }
}

// ── Fix #3: Multi-select (shift/cmd-click) on playlist detail tracks ──
function _addSelectListeners() {
  // _selectSet and _lastSelectIdx already reset by _addBulkCheckboxes()
  $$('#libraryTracks .card').forEach((card, i) => {
    // Use capture=true so this fires BEFORE the card's bubble-phase click
    // handler (added by renderResults) — modifier clicks are intercepted here
    // and stopImmediatePropagation prevents the modal from opening.
    card.addEventListener('click', (e) => {
      // Checkbox clicks are handled by their own change handler — don't interfere
      if (e.target.classList.contains('lib-bulk-cb')) return;
      // So are the row's own buttons: the ⋯ of a selected row opens the menu for the selection.
      if (!e.shiftKey && !e.metaKey && !e.ctrlKey && e.target.closest('button, .card-drag-handle')) return;
      if (e.shiftKey || e.metaKey || e.ctrlKey) {
        // Modifier click → select only, never open modal
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.shiftKey && _lastSelectIdx >= 0) {
          // Range select — between the two rows as SHOWN (an energy order moves
          // rows on screen only; DOM indices stay playlist positions).
          for (const j of viewRange($$('#libraryTracks .card'), _lastSelectIdx, i)) _selectSet.add(j);
        } else {
          // Cmd/Ctrl toggle
          if (_selectSet.has(i)) _selectSet.delete(i); else _selectSet.add(i);
          _lastSelectIdx = i;
        }
        _updateSelectUI();
      } else {
        // Plain click: clear selection, let normal handler proceed
        if (_selectSet.size > 0) {
          _selectSet.clear();
          _updateSelectUI();
        }
        _lastSelectIdx = i;
      }
    }, true); // capture phase
  });
}

function _updateSelectUI() {
  $$('#libraryTracks .card').forEach((card, i) => {
    if (_selectSet.has(i)) {
      card.dataset.selected = 'true';
    } else {
      delete card.dataset.selected;
    }
    // Keep checkbox in sync with _selectSet
    const cb = card.querySelector('.lib-bulk-cb');
    if (cb) cb.checked = _selectSet.has(i);
  });
  _updateBulkUI();
}

// A row a tempo filter hides leaves the selection: Remove and Delete must not reach
// tracks the user cannot see.
function _dropHiddenSelection() {
  const before = _selectSet.size;
  $$('#libraryTracks .card').forEach((card, i) => { if (card.style.display === 'none') _selectSet.delete(i); });
  if (_selectSet.size !== before) _updateSelectUI();
}

// The selected tracks in the order shown (an energy order moves rows on screen only).
function _selectedItems() {
  const cards = $$('#libraryTracks .card');
  return inViewOrder(cards.filter((c, i) => _selectSet.has(i)))
    .map(c => { try { return JSON.parse(c.dataset.item); } catch { return null; } })
    .filter(Boolean);
}

function _buildMultiSelectMenu(playlistId, playlistName) {
  const selectedItems = _selectedItems();
  if (!selectedItems.length) return null;
  const count = selectedItems.length;
  return {
    title: `${count} tracks selected`,
    actions: [
      {
        label: 'Play all', icon: icon('play'),
        onClick: () => import('./upnext.js').then(m => m.playTracks(selectedItems)),
      },
      {
        label: 'Play next', icon: icon('playNext'),
        // Same "Play next" as the track menu (to the controlled device under remote).
        onClick: () => playNext(selectedItems),
      },
      {
        label: 'Add to queue', icon: icon('queueAdd'),
        onClick: () => {
          _queueTracks(selectedItems);
        },
      },
      {
        label: 'Add to playlist…', icon: icon('playlistAdd'),
        onClick: async () => {
          try {
            const data = await apiJson('/api/library/playlists');
            const others = (data.playlists || []).filter(p => p.id !== playlistId);
            // No bail on an empty list: the picker's "+ New playlist" row is a
            // legitimate destination for "add to other playlist".
            const picked = await showPlaylistPicker(others);
            if (!picked || !picked.length) return;
            const results = [];
            for (const pl of picked) {
              const res = await apiJson(`/api/library/playlist/${pl.id}/add-and-download-batch`, {
                method: 'POST',
                body: { tracks: selectedItems.map(t => ({ name: t.name, artist: t.artist || '', album: t.album || '' })) },
              });
              results.push({ name: pl.name, existing: (res && res.existing) || 0 });
            }
            showToast(batchAddMessage(results, count));
          } catch (e) { showToast(e.message || 'Failed'); }
        },
      },
      { divider: true },
      {
        label: `Remove ${count} from "${playlistName}"`, icon: icon('close'),
        onClick: async () => {
          const ok = await showConfirmModal('Remove tracks?', `Remove ${count} tracks from "${playlistName}"?`, { okLabel: 'Remove', danger: false });
          if (!ok) return;
          try {
            // Sort descending to avoid index shift
            const indices = [..._selectSet].sort((a, b) => b - a);
            await apiJson(`/api/library/playlist/${playlistId}/tracks`, {
              method: 'DELETE', body: { indices },
            });
            showToast(`Removed ${count} tracks`);
            loadLibraryDetail(playlistId);
          } catch (e) { showToast(e.message || 'Failed'); }
        },
      },
      {
        label: `Delete ${count} from library`, icon: icon('trash'), danger: true,
        onClick: async () => {
          const ok = await showConfirmModal('Delete tracks?', `Delete ${count} tracks from library? This cannot be undone.`, { okLabel: 'Delete' });
          if (!ok) return;
          let deleted = 0;
          for (const item of selectedItems) {
            try {
              await apiJson('/api/library/track/delete', {
                method: 'POST',
                body: { name: item.name || '', artist: item.artist || '' },
              });
              deleted++;
            } catch {}
          }
          showToast(`Deleted ${deleted} of ${count} tracks`);
          if (currentLibPlaylistId) loadLibraryDetail(currentLibPlaylistId);
        },
      },
    ],
  };
}

// ── Bulk select (checkboxes — unified with _selectSet) ──

function _addBulkCheckboxes() {
  // _selectSet is the single source of truth; reset it on each detail load
  _selectSet.clear();
  _lastSelectIdx = -1;
  _updateBulkUI();
  const toggle = $('#libBulkToggle');
  if (toggle) { toggle.checked = false; toggle.indeterminate = false; }
  $$('#libraryTracks .card').forEach((card, i) => {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'lib-bulk-cb';
    cb.addEventListener('change', (e) => {
      e.stopPropagation();
      if (cb.checked) _selectSet.add(i); else _selectSet.delete(i);
      _lastSelectIdx = i;
      _updateSelectUI();
      _updateBulkUI();
    });
    cb.addEventListener('click', (e) => e.stopPropagation());
    card.style.position = 'relative';
    card.prepend(cb);
  });
}

function _updateBulkUI() {
  const actions = $('#libBulkActions');
  const count = $('#libBulkCount');
  if (actions) actions.style.display = _selectSet.size > 0 ? 'flex' : 'none';
  if (count) count.textContent = `${_selectSet.size} selected`;
  // Sync master toggle indeterminate state
  const toggle = $('#libBulkToggle');
  if (toggle) {
    const total = $$('#libraryTracks .card').length;
    if (_selectSet.size === 0) {
      toggle.checked = false;
      toggle.indeterminate = false;
    } else if (_selectSet.size === total) {
      toggle.checked = true;
      toggle.indeterminate = false;
    } else {
      toggle.checked = false;
      toggle.indeterminate = true;
    }
  }
}

function _addRemoveButtons(playlistId) {
  $$('#libraryTracks .card').forEach((card) => {
    const btn = document.createElement('button');
    btn.className = 'lib-track-remove';
    btn.title = 'Remove from playlist';
    btn.innerHTML = '&times;';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const track = card._libTrack;
      if (!track) return;
      _removeTrackFromPlaylist(playlistId, track, _libTrackIndex(card));
    });
    card.style.position = 'relative';
    card.appendChild(btn);
  });
}

function _initBpmFilter(playlistId) {
  removeTempoFilter('#libraryTracks');
  const filter = createBpmFilter('#libraryTracks');
  addScanButton(filter, playlistId, '#libraryTracks');
  const tracksEl = $('#libraryTracks');
  tracksEl.parentNode.insertBefore(filter, tracksEl);
  return filter;
}

export function closeLibraryDetail(fromPopstate) {
  $('#libraryDetail').style.display = 'none';
  $('#libraryList').style.display = '';
  currentLibPlaylistId = null; store.openLibPlaylistId = null;
  if (!fromPopstate) historyBack();
  if (_gridDirty) _quietReloadGrid();
}

// ── The open Library follows changes made elsewhere (GitHub #12) ──
// api.js fires `librarychange` after every playlist write, whichever page made
// it. What is on screen is fetched again — quietly: no skeleton, no history
// entry, and nothing redrawn when the answer did not change (which is the
// common case: library.js's own writes already reload what they touch).
let _libChangeTimer = null;
let _libChangeIds = new Set();
let _gridDirty = false;

function _onLibraryChange(e) {
  const m = /\/api\/library\/playlist\/([^/?#]+)/.exec((e.detail && e.detail.url) || '');
  let id = '*';
  if (m) { try { id = decodeURIComponent(m[1]); } catch { id = m[1]; } }
  _libChangeIds.add(id);
  _gridDirty = true;
  _armLibraryChange(600);
}

function _armLibraryChange(ms) {
  clearTimeout(_libChangeTimer);
  _libChangeTimer = setTimeout(_applyLibraryChange, ms);
}

function _visible(sel) {
  const el = $(sel);
  return !!el && el.offsetParent !== null;
}

// The open playlist is in the user's hands: a selection, a tempo filter, a drag
// or a dialog. Redrawing now would drop the selection (and a confirm that is
// open would then act on nothing) or show every track under an active filter.
function _detailBusy() {
  if (_selectSet.size > 0) return true;
  if ($('#libraryTracks .lib-dragging')) return true;
  if (store.dialogStack && store.dialogStack.length) return true;
  return _tempoFilterOn();
}

function _tempoFilterOn() {
  const bar = $('#libraryDetail .bpm-filter');
  if (!bar) return false;
  const preset = bar.querySelector('.bpm-preset.active');   // none = a custom range
  return !(preset && preset.dataset.min === '0' && preset.dataset.max === '999');
}

// ── Phone: the tempo filter and the order bar behind one button ──
// The class sits on #libraryDetail because both bars are rebuilt with every reload.
function _openLibTools(open) {
  $('#libraryDetail').classList.toggle('tools-open', open);
  const btn = $('#libToolsBtn');
  if (btn) btn.setAttribute('aria-expanded', String(open));
}

// A folded filter or order must not go unnoticed: the button is lit while one is on.
function _syncLibTools() {
  const btn = $('#libToolsBtn');
  if (!btn) return;
  const on = _tempoFilterOn() || energySortMode() !== 'playlist';
  btn.classList.toggle('active', on);
  btn.title = on ? 'A filter or an order is on' : '';
}

async function _applyLibraryChange() {
  _libChangeTimer = null;
  // Another write is still on its way. Its own event normally brings us back,
  // but a write that fails fires none — so look again shortly either way.
  if (libraryWritesInFlight() > 0) { _armLibraryChange(1000); return; }
  if (_visible('#libraryGrid')) await _quietReloadGrid();
  const id = currentLibPlaylistId;
  const wanted = id && (_libChangeIds.has('*') || _libChangeIds.has(id));
  if (wanted && _visible('#libraryDetail')) {
    if (_detailBusy()) { _armLibraryChange(3000); return; }   // ids kept for later
    await _quietReloadDetail(id);
  }
  _libChangeIds = new Set();
}

async function _quietReloadGrid() {
  const grid = $('#libraryGrid');
  if (!grid) return;
  _gridDirty = false;
  try {
    const data = await apiJson('/api/library/playlists');
    // A playlist inside its undo window is still on the server; it stays hidden.
    const fresh = (data.playlists || []).filter(p => !_pendingPlaylistDeletes.has(p.id));
    if (_libChangeTimer || libraryWritesInFlight() > 0) { _gridDirty = true; return; }
    if (JSON.stringify(fresh) === JSON.stringify(libraryCache)) return;
    libraryCache = fresh;
    renderLibraryGrid(libraryCache, grid);
  } catch {
    _gridDirty = true;   // try again on the next change or return to the list
  }
}

async function _quietReloadDetail(id) {
  try {
    const data = await apiJson(`/api/library/playlist/${id}`);
    // The user left or opened another playlist meanwhile, or more writes came.
    if (currentLibPlaylistId !== id || _libChangeTimer || libraryWritesInFlight() > 0) return;
    if (_detailBusy()) { _libChangeIds.add(id); _armLibraryChange(3000); return; }
    const tracks = data.tracks || [];
    const sig = (list) => list.map(t => t.id || `${t.artist}:${t.name}`).join('\n');
    const same = sig(tracks) === sig(currentLibPlaylistTracks)
      && (data.name || '') === currentLibPlaylistName
      && (data.description || '') === currentLibPlaylistDesc;
    if (same) return;
    currentLibPlaylistTracks = tracks;
    currentLibPlaylistName = data.name || '';
    currentLibPlaylistDesc = data.description || '';
    $('#libDetailName').textContent = currentLibPlaylistName;
    const descEl = $('#libDetailDesc');
    if (descEl) {
      descEl.textContent = currentLibPlaylistDesc;
      descEl.style.display = currentLibPlaylistDesc ? '' : 'none';
    }
    setArt($('#libDetailImg'), data.image);
    _setLibDetailCount();
    _renderLibDetailTracks(id);
    // Same as loadLibraryDetail: a fresh filter bar over the fresh rows (the
    // old one was "All" — _detailBusy saw to that) and BPM for new tracks.
    const bpmFilter = _initBpmFilter(id);
    mountEnergySort('#libraryTracks', id, () => _refreshEnergyView(id));   // same playlist: keeps the chosen order
    _syncLibTools();
    fetchPlaylistBpm(id).then(() => {
      if (currentLibPlaylistId !== id) return;
      addBpmBadges('#libraryTracks');
      if (bpmFilter && bpmFilter._refreshCoverage) bpmFilter._refreshCoverage();
      _refreshEnergyView(id);
    });
  } catch {}
}

// ── Liked Songs view ──
let _likedViewOpen = false;

function _refreshLikedCount() {
  const n = likedCount();
  const tileCount = $('#likedSongsCount');
  if (tileCount) tileCount.textContent = _countText(getLikedTracks(), n);
  // ▶ on the tile only when there is something to play (LIBRARY-16).
  const tilePlay = $('#likedSongsTile .coll-play-btn');
  if (tilePlay) tilePlay.hidden = !n;
  _refreshLikedArt();
}

// Play Liked Songs from its tile, the same way the open view's Play All does. Through
// Up Next: a playlist played before must not stay bound to a queue that is not it, or
// the next "Add to queue" would be written into that playlist.
async function _playLikedFromTile() {
  await loadLikes();
  const tracks = getLikedTracks();
  if (tracks.length) playViewThroughUpNext(tracks.slice());
}

// Liked Songs as a playlist shows it (LIBRARY-11): BPM badges, energy meters and
// the tempo filter, from the BPM cache by title + artist (as Spotify lists do — no
// analysis is started by opening the view). Its own data and likes semantics stay.
let _likedSig = '';

async function _likedTempo(tracks) {
  _likedSig = tracks.map(t => `${t.artist}\u0000${t.name}`).join('\n');
  if (!tracks.length) { removeTempoFilter('#likedSongsTracks'); return; }
  // Liking the song that plays redraws the open list: a chosen tempo stays chosen, and
  // applies to the new rows at once, before the BPM of a new one is known.
  const kept = mountedTempoFilter('#likedSongsTracks');
  if (kept) { addBpmBadges('#likedSongsTracks'); kept._refreshCoverage(); }
  try {
    await hydrateBpmByName(tracks);
    if (!_likedViewOpen) return;
    addBpmBadges('#likedSongsTracks');
    const filter = mountedTempoFilter('#likedSongsTracks') || initTempoFilter('#likedSongsTracks', { allowAnalyze: false });
    if (filter && filter._refreshCoverage) filter._refreshCoverage();
  } catch {}
}

// The covers of the newest liked songs (GitHub #10): one cover while fewer than
// four distinct ones exist, then a 2×2 grid — the same shape Navidrome draws for
// a playlist. With no covers at all the heart stays. Distinct by URL, so four
// songs off one album do not make a grid of one picture.
export function likedCollage(tracks) {
  const seen = [];
  for (const t of tracks || []) {
    const img = t && t.image;
    if (img && !seen.includes(img)) seen.push(img);
    if (seen.length === 4) break;
  }
  return seen.length >= 4 ? seen : seen.slice(0, 1);
}

function _paintLikedArt(el, covers) {
  if (!el) return;
  const key = covers.join('\n');
  if (el.dataset.covers === key) return;   // likeschange fires often; keep the <img>s
  el.dataset.covers = key;
  el.classList.toggle('liked-collage', covers.length > 0);
  el.classList.toggle('liked-collage-4', covers.length === 4);
  el.innerHTML = covers.length
    ? covers.map(src => `<img src="${escAttr(src)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`).join('')
    : '&#9829;';
}

function _refreshLikedArt() {
  const covers = likedCollage(getLikedTracks());
  _paintLikedArt($('#likedSongsTile .coll-thumb'), covers);
  _paintLikedArt($('#likedHeroImg'), covers);
}

export async function openLikedSongs() {
  $('#libraryList').style.display = 'none';
  $('#libraryDetail').style.display = 'none';
  $('#likedSongsDetail').style.display = '';
  _likedViewOpen = true;
  history.pushState({ layer: 'likedSongs' }, '');
  const tracksEl = $('#likedSongsTracks');
  removeTempoFilter('#likedSongsTracks');   // a fresh visit starts at "All"
  tracksEl.classList.remove('grid');
  tracksEl.innerHTML = Array(10).fill('<div class="skeleton skeleton-row"></div>').join('');
  await loadLikes();
  const tracks = getLikedTracks();
  $('#likedDetailCount').textContent = _countText(tracks);
  _refreshLikedCount();
  if (!tracks.length) {
    removeTempoFilter('#likedSongsTracks');
    tracksEl.innerHTML = '<div class="empty-state"><p>Songs you like will appear here.</p></div>';
    return;
  }
  renderSongList(tracks, '#likedSongsTracks', { withArt: true, emptyText: 'Songs you like will appear here.' });
  _likedTempo(tracks);
}

// Re-render the open Liked Songs view from the current liked set. Called on
// `likeschange` so unliking a row removes it (no ghost row) and the count stays
// in sync without a full reload.
function _rerenderLikedSongs() {
  _refreshLikedCount();
  if (!_likedViewOpen) return;
  const tracksEl = $('#likedSongsTracks');
  if (!tracksEl) return;
  const tracks = getLikedTracks();
  // `likeschange` fires often; the same rows keep their tempo filter and badges.
  const sig = tracks.map(t => `${t.artist}\u0000${t.name}`).join('\n');
  if (sig === _likedSig && tracksEl.querySelector('.card')) return;
  const countEl = $('#likedDetailCount');
  if (countEl) countEl.textContent = _countText(tracks);
  if (!tracks.length) {
    removeTempoFilter('#likedSongsTracks');
    tracksEl.innerHTML = '<div class="empty-state"><p>Songs you like will appear here.</p></div>';
    return;
  }
  renderSongList(tracks, '#likedSongsTracks', { withArt: true, emptyText: 'Songs you like will appear here.' });
  _likedTempo(tracks);
}

export function closeLikedSongs(fromPopstate) {
  if (!_likedViewOpen) return;
  $('#likedSongsDetail').style.display = 'none';
  $('#libraryList').style.display = '';
  _likedViewOpen = false;
  _refreshLikedCount();
  if (!fromPopstate) historyBack();
  if (_gridDirty) _quietReloadGrid();
}

function _getLikedTracksForPlayer() {
  // The rows the tempo filter shows, as a playlist's Play All does.
  const cards = $$('#likedSongsTracks .card').filter(c => c.style.display !== 'none');
  return cards.map(c => { try { return JSON.parse(c.dataset.item); } catch { return null; } }).filter(Boolean);
}

// ── Hero overflow menu ──
// Seven buttons stacked in the hero made Delete exactly as loud as Edit. The
// same menu as the playlist's row in the list, minus Play all / Add all to queue,
// which are the hero's own buttons (libmenu.js).
function _libPlaylistMenu() {
  const pl = _openPl();
  if (!pl) return null;
  return { title: pl.name, actions: _playlistActions(pl, true) };
}

function _exportLibPlaylist(pl) {
  if (!pl) return;
  import('./plexport.js').then(m => m.exportPlaylistById(pl.id, pl.name));
}

function _queueLibPlaylist() {
  const tracks = getLibTracksForPlayer();
  if (tracks.length) _queueTracks(tracks);
}

const _REMOTE_MAX = 200;   // a controlled device takes no more in one command

/** "Queue all" and "Add to queue" of a selection: the queue only. The player's
 *  addToQueue mirrors what it queues into store.playlistMode, so with a saved playlist
 *  playing these tracks were written into it — and Queue all on that very playlist
 *  doubled it (an acceptance run took six tracks to forty-eight). For the same reason
 *  nothing here may adopt the open playlist as the playing one. The full player's
 *  finder (fppanel.js) keeps the same rules, also for a controlled device: that one
 *  adds with its own addToQueue, so a saved playlist playing THERE would be written. */
async function _queueTracks(tracks) {
  const n = tracks.length;
  if (store.remoteTarget) {
    const there = store.remoteQueue && store.remoteQueue.playlist_mode;
    if (there && there.id && !/^__(upnext|radio)_/.test(there.name || '')) {
      showToast(`${remoteDeviceName()} is playing ${there.name || 'a playlist'}: these tracks would be written into it`);
      return;
    }
    if (n > _REMOTE_MAX) { showToast(`${n} tracks is too many: ${remoteDeviceName()} takes ${_REMOTE_MAX} at a time`); return; }
  }
  const rows = tracks.map(t => ({ ...t }));   // a queue row carries marks of its own
  const player = await getPlayerModule();
  if (!addOutsidePlaylist(rows)) player.addToQueue(rows);
  showToast(`Added ${n} track${n === 1 ? '' : 's'} to the queue`);
}

async function _deleteOpenLibPlaylist() {
  if (!currentLibPlaylistId) return;
  const id = currentLibPlaylistId;
  const name = currentLibPlaylistName;
  const ok = await showConfirmModal('Delete playlist?', `"${name}" will be deleted.`, { okLabel: 'Delete' });
  if (!ok) return;
  // Leave the detail view and optimistically drop the card; DELETE fires after
  // the undo window (undo re-loads the library from the server).
  closeLibraryDetail();
  if (Array.isArray(libraryCache)) {
    libraryCache = libraryCache.filter(p => p.id !== id);
    const grid = $('#libraryGrid');
    if (grid) renderLibraryGrid(libraryCache, grid);
  } else {
    loadLibrary();
  }
  _schedulePlaylistDelete(id, name, _restoreLibraryGrid);
}

async function _editLibPlaylist(pl) {
  if (!pl) return;
  let { name, description } = pl;
  // Read it now: the list carries no description, and neither does an open playlist
  // that is still loading or failed to. Save would wipe it.
  try {
    const data = await apiJson(`/api/library/playlist/${pl.id}`);
    name = data.name || name;
    description = data.description || '';
  } catch { showToast('Failed to load playlist'); return; }
  const result = await showPlaylistFormModal({
    title: 'Edit playlist',
    name,
    description,
    okLabel: 'Save',
  });
  if (!result) return;
  if (result.name === name && result.description === description) return;
  try {
    await apiJson(`/api/library/playlist/${pl.id}/details`, {
      method: 'PUT',
      body: { name: result.name, description: result.description },
    });
    if (store.playlistMode && store.playlistMode.id === pl.id) {
      store.playlistMode.name = result.name;
    }
    _afterPlaylistEdit(pl.id);
    showToast('Playlist updated');
  } catch (e) {
    showToast('Failed to update');
  }
}

async function _changeLibCover(pl) {
  if (!pl) return;
  const url = await showInputModal('Change cover', '', { okLabel: 'Set cover', placeholder: 'Paste an image URL' });
  if (!url) return;
  try {
    await apiJson(`/api/library/playlist/${pl.id}/cover`, {
      method: 'POST',
      body: { image_url: url },
    });
    _afterPlaylistEdit(pl.id);
    showToast('Cover updated');
  } catch (e) {
    showToast('Failed to set cover');
  }
}

async function _duplicateLibPlaylist(src) {
  if (!src) return;
  const name = await showInputModal('Duplicate playlist as', src.name + ' (copy)', { okLabel: 'Duplicate' });
  if (!name) return;
  try {
    // The open playlist's rows as shown on screen; otherwise (from the list, or an
    // open one that has not loaded) read them.
    const tracks = _isOpen(src.id) && currentLibPlaylistTracks.length ? currentLibPlaylistTracks : await _fetchPlaylistTracks(src.id);
    // Create new playlist — the endpoint returns the new id directly (no racy name-match)
    const created = await apiJson('/api/library/playlist', { method: 'POST', body: { name } });
    let pl = created && created.id ? { id: created.id, name } : null;
    if (!pl) {
      // Fallback for older backends that didn't return an id
      const data = await apiJson('/api/library/playlists');
      pl = (data.playlists || []).find(p => p.name === name);
    }
    if (!pl) throw new Error('Playlist not created');
    // Add all tracks
    const songIds = tracks.map(t => t.id).filter(Boolean);
    if (songIds.length) {
      await apiJson(`/api/library/playlist/${pl.id}/tracks`, {
        method: 'PUT',
        body: { song_ids: songIds },
      });
    }
    libraryCache = null;
    showToast(`Duplicated as "${name}" (${songIds.length} tracks)`);
    loadLibraryDetail(pl.id);
  } catch (e) {
    showToast('Failed to duplicate');
  }
}

async function _mergeIntoLibPlaylist(target) {
  if (!target) return;
  try {
    const data = await apiJson('/api/library/playlists');
    const others = (data.playlists || []).filter(p => p.id !== target.id);
    if (!others.length) { showToast('No other playlists'); return; }
    const picked = await showPlaylistPicker(others);
    if (!picked || !picked.length) return;
    let added = 0;
    for (const pl of picked) {
      const plData = await apiJson(`/api/library/playlist/${pl.id}`);
      const songIds = (plData.tracks || []).map(t => t.id).filter(Boolean);
      if (songIds.length) {
        await apiJson(`/api/library/playlist/${target.id}/tracks`, {
          method: 'PUT',
          body: { song_ids: songIds },
        });
        added += songIds.length;
      }
    }
    showToast(`Merged ${added} tracks from ${picked.length} playlist(s)`);
    _afterPlaylistEdit(target.id);
  } catch (e) {
    showToast('Failed to merge');
  }
}

// ── Get current library playlist context (for recommendations) ──
export function getCurrentLibPlaylist() {
  if (!currentLibPlaylistId || !currentLibPlaylistTracks.length) return null;
  return { id: currentLibPlaylistId, tracks: currentLibPlaylistTracks };
}

// ── Init ──
export function init() {
  window.addEventListener('librarychange', _onLibraryChange);
  // Library sub-tab strip (Downloaded / Spotify / Podcasts / Mixes / Favorites)
  $$('#libraryTabs .sp-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      // A tab leads to its list: an open playlist closes, history entry included.
      if (_visible('#libraryDetail')) closeLibraryDetail();
      else if (_visible('#likedSongsDetail')) closeLikedSongs();
      switchLibraryTab(tab.dataset.libTab);
    });
  });

  const toolsBtn = $('#libToolsBtn');
  if (toolsBtn) {
    toolsBtn.addEventListener('click', () => _openLibTools(!$('#libraryDetail').classList.contains('tools-open')));
    ['click', 'input'].forEach(ev => $('#libraryDetail').addEventListener(ev, _syncLibTools));
  }

  const backBtn = $('#backToLibrary');
  if (backBtn) backBtn.addEventListener('click', () => closeLibraryDetail());

  // "Save to Library" on an imported playlist fires this — refresh the section
  // so the new entry is there when the user backs out to the Library.
  window.addEventListener('savedimportschange', () => loadSavedImports());

  // Back out of a detail overlay hosted in another sub-view → restore the tab.
  window.addEventListener('popstate', () => setTimeout(_restoreLibTabAfterOverlay, 0));

  // ── Liked Songs tile / view ──
  const likedTile = $('#likedSongsTile');
  if (likedTile) {
    likedTile.addEventListener('click', () => openLikedSongs());
    keyActivate(likedTile.querySelector('.coll-info'));
    _addRowPlay(likedTile, 'Play Liked Songs', _playLikedFromTile);
    _refreshLikedCount();
  }
  const likedBack = $('#backToLibraryFromLiked');
  if (likedBack) likedBack.addEventListener('click', () => closeLikedSongs());
  // Keep the open Liked Songs view in sync — unliking a row removes it and
  // updates the count instead of leaving a stale ghost row.
  window.addEventListener('likeschange', () => _rerenderLikedSongs());

  const playLiked = $('#playLikedSongs');
  if (playLiked) playLiked.addEventListener('click', () => {
    const tracks = _getLikedTracksForPlayer();
    if (tracks.length) playViewThroughUpNext(tracks);
  });
  const shuffleLiked = $('#shuffleLikedSongs');
  if (shuffleLiked) shuffleLiked.addEventListener('click', () => {
    const tracks = _getLikedTracksForPlayer();
    if (!tracks.length) return;
    const shuffled = tracks.slice().sort(() => Math.random() - 0.5);
    playViewThroughUpNext(shuffled);
  });

  // Play All
  const playBtn = $('#playLibPlaylist');
  if (playBtn) playBtn.addEventListener('click', async () => {
    const tracks = getLibTracksForPlayer();
    if (tracks.length) {
      if (energySortMode() !== 'playlist') {
        // An energy order is not the playlist's order: play it through Up Next, so a
        // later drag in the queue cannot mirror that order into the playlist.
        playViewThroughUpNext(tracks);
        return;
      }
      const mode = currentLibPlaylistId ? { id: currentLibPlaylistId, name: currentLibPlaylistName } : null;
      if (shouldAsk() && !(await askReplace({ tracks, title: mode ? mode.name : '' }))) return;
      store.playlistMode = mode;
      import('./upnext.js').then(m => m.playTracks(tracks, 0, { allowed: true }));
    }
  });

  // Add All — additive, and back in the second slot (R5.2): the hero used to
  // spell it out there, so that is where the reach goes.
  const queueBtn = $('#queueLibPlaylist');
  if (queueBtn) queueBtn.addEventListener('click', _queueLibPlaylist);

  // Shuffle All — third now, after the additive action; Liked Songs and a
  // Spotify playlist both have one, a library playlist did not.
  const shuffleBtn = $('#shuffleLibPlaylist');
  if (shuffleBtn) shuffleBtn.addEventListener('click', async () => {
    const tracks = getLibTracksForPlayer();
    if (!tracks.length) return;
    const mode = currentLibPlaylistId ? { id: currentLibPlaylistId, name: currentLibPlaylistName } : null;
    const shuffled = tracks.slice().sort(() => Math.random() - 0.5);
    if (shouldAsk() && !(await askReplace({ tracks: shuffled, title: mode ? mode.name : '' }))) return;
    store.playlistMode = mode;
    import('./upnext.js').then(m => m.playTracks(shuffled, 0, { allowed: true }));
  });

  // Everything else the hero used to spell out, behind one ⋯ button.
  const heroActions = $('#libHeroActions');
  if (heroActions) heroActions.appendChild(makeKebabButton(_libPlaylistMenu, { className: 'kebab-hero' }));

  // Liked Songs has one thing of its own there: offline, in the installed app.
  const likedActions = $('#likedSongsDetail .playlist-hero-actions');
  if (likedActions && offlineAvailable()) likedActions.appendChild(makeKebabButton(() => ({ title: 'Liked Songs', actions: offlineActions('liked', {}) }), { className: 'kebab-hero' }));

  $('#libraryTracks').addEventListener('ms-tempo-filter', _dropHiddenSelection);

  // Bulk: Select All / None (master toggle)
  const bulkToggle = $('#libBulkToggle');
  if (bulkToggle) bulkToggle.addEventListener('change', () => {
    const cards = $$('#libraryTracks .card');
    if (bulkToggle.checked) {
      // Only select visible cards — BPM-filtered (display:none) tracks excluded,
      // matching Play All / Queue All which act on the visible set.
      cards.forEach((c, i) => { if (c.style.display !== 'none') _selectSet.add(i); });
    } else {
      _selectSet.clear();
    }
    _updateSelectUI(); // syncs card data-selected + checkboxes + bulk bar + toggle state
  });

  // Bulk: Play / Add to queue / Clear (LIBRARY-6) — in the order shown, like the
  // ⋯ menu of a selected row. Play goes through Up Next: a selection is not the
  // playlist, so the queue must not be bound to it (a drag would rewrite it).
  const bulkPlay = $('#libBulkPlay');
  if (bulkPlay) bulkPlay.addEventListener('click', () => {
    const items = _selectedItems();
    if (items.length) playViewThroughUpNext(items);
  });
  const bulkQueue = $('#libBulkQueue');
  if (bulkQueue) bulkQueue.addEventListener('click', () => {
    const items = _selectedItems();
    if (!items.length) return;
    _queueTracks(items);
  });
  const bulkClear = $('#libBulkClear');
  if (bulkClear) bulkClear.addEventListener('click', () => {
    _selectSet.clear();
    _lastSelectIdx = -1;
    _updateSelectUI();
  });

  // Bulk: Copy to playlist
  const bulkCopy = $('#libBulkCopy');
  if (bulkCopy) bulkCopy.addEventListener('click', async () => {
    if (!_selectSet.size) return;
    try {
      const data = await apiJson('/api/library/playlists');
      const others = (data.playlists || []).filter(p => p.id !== currentLibPlaylistId);
      // Copying to a brand-new playlist is a valid destination — let the picker
      // offer "+ New playlist" instead of dead-ending here.
      const picked = await showPlaylistPicker(others);
      if (!picked || !picked.length) return;
      const songIds = [..._selectSet].map(i => currentLibPlaylistTracks[i]?.id).filter(Boolean);
      const results = [];
      for (const pl of picked) {
        const res = await apiJson(`/api/library/playlist/${pl.id}/tracks`, {
          method: 'PUT',
          body: { song_ids: songIds },
        });
        results.push({ name: pl.name, existing: (res && res.existing) || 0 });
      }
      showToast(batchAddMessage(results, songIds.length, 'Copied'));
    } catch (e) {
      showToast('Failed to copy');
    }
  });

  // Bulk: Remove from playlist
  const bulkRemove = $('#libBulkRemove');
  if (bulkRemove) bulkRemove.addEventListener('click', async () => {
    if (!_selectSet.size || !currentLibPlaylistId) return;
    const ok = await showConfirmModal('Remove tracks?', `Remove ${_selectSet.size} tracks from playlist?`, { okLabel: 'Remove', danger: false });
    if (!ok) return;
    try {
      // Remove by indices (descending to avoid shift)
      const indices = [..._selectSet].sort((a, b) => b - a);
      await apiJson(`/api/library/playlist/${currentLibPlaylistId}/tracks`, {
        method: 'DELETE',
        body: { indices },
      });
      showToast(`Removed ${indices.length} tracks`);
      loadLibraryDetail(currentLibPlaylistId);
    } catch (e) {
      showToast('Failed to remove');
    }
  });

  // Import playlist — a shared Spotify/Deezer link, or a pasted list of track
  // links. Lands in the playlist detail view; nothing is downloaded.
  const importBtn = $('#importPlaylistBtn');
  if (importBtn) importBtn.addEventListener('click', () => {
    import('./playlistimport.js').then(m => m.openImportModal());
  });

  // New Playlist
  const newBtn = $('#newLibPlaylist');
  if (newBtn) newBtn.addEventListener('click', async () => {
    const result = await showPlaylistFormModal({ title: 'New playlist', okLabel: 'Create' });
    if (!result) return;
    try {
      const created = await apiJson('/api/library/playlist', { method: 'POST', body: { name: result.name, description: result.description } });
      showToast('Playlist created');
      libraryCache = null;
      if (created && created.id) loadLibraryDetail(created.id);
      else loadLibrary();
    } catch (e) {
      showToast('Failed to create playlist');
    }
  });
}

function getLibTracksForPlayer() {
  // Respect the active BPM filter: hidden cards (display:none) are excluded so
  // Play All / Queue All only act on the currently-visible (filtered) set.
  // In the order shown: an energy order plays as it is listed.
  const cards = inViewOrder($$('#libraryTracks .card').filter(c => c.style.display !== 'none'));
  return cards.map(c => { try { return JSON.parse(c.dataset.item); } catch { return null; } }).filter(Boolean);
}
