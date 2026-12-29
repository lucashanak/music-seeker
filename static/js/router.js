// router.js — Page switching, searchFor, historyBack, popstate handler

import { store } from './store.js';
import { $, $$, ownPopstate, showToast } from './utils.js';
import { routeHash, parseRoute, pageTitle, isNativeShell, startRoute, reopenable } from './route.js';
import { closeModal, closePanel, openPanel } from './downloads.js';
import { closeFullPlayer } from './fullplayer.js';
import { closeQueuePanel, closeFpQueuePanel } from './queue.js';
import { doSearch, hideRecognizeResult, reopenGenre, restoreSearchEntry } from './search.js';
import { closeParty } from './party.js';
import { closeDesk } from './djdesk.js';

// ── Page Loader Registry ──
const pageLoaders = {};
export function registerPageLoader(page, loader) {
  pageLoaders[page] = loader;
}

// Overlay layers that live inside a page rather than beside it. Both the page
// switch (which hides them) and the Back handler (which closes the visible one)
// work from this one list, so neither can quietly fall behind the other.
const LAYER_IDS = [
  '#playlistDetail', '#showDetail', '#podcastEpisodes', '#tagDetailView',
  '#artistDetail', '#albumDetail', '#libraryDetail', '#likedSongsDetail', '#pageMixDj',
];

// The DJ page (mixes.js) is loaded lazily with the mixes code; it can only be on screen once that
// is loaded, so the import below resolves from cache.
function closeMixDjLayer(fromPopstate) {
  import('./mixes.js').then(m => m.closeMixDj(fromPopstate));
}

// ── Switch Page ──
// `keep`: coming back to a page exactly as it was left (captureUnder) — its loader does not run.
export function switchPage(page, fromPopstate, keep) {
  if (page === 'downloads') {
    store.panelOpen ? closePanel() : openPanel();
    return;
  }
  // Backward-compat: the former "My Spotify", "My Podcasts" and "Favorites"
  // pages are now sub-tabs inside Library. Redirect any legacy switchPage call
  // to Library and select the matching sub-tab.
  const legacyLibTab = { playlists: 'spotify', podcasts: 'podcasts', favorites: 'favorites' };
  if (legacyLibTab[page]) {
    switchPage('library', fromPopstate);
    import('./library.js').then(m => m.switchLibraryTab && m.switchLibraryTab(legacyLibTab[page]));
    return;
  }
  if (!fromPopstate) _userMoved = true;
  if (page === store.currentPage) {
    // A DJ's page took this page's place on screen: the nav button of the page it was opened
    // from means "back to that page".
    if (onScreen('#pageMixDj')) { closeMixDjLayer(); return; }
    // Opening a playlist from search reveals #playlistDetail *inside* Library and
    // sets currentPage='library', so a later "Library" nav click used to hit this
    // early return and do nothing — the button looked dead. Dismiss that overlay
    // and re-run the page loader instead. We deliberately don't call
    // closePlaylistDetail(): that would navigate back to the detail's source page
    // (e.g. Search), which is not what clicking "Library" asks for.
    const pd = $('#playlistDetail');
    if (page === 'library' && pd && pd.offsetParent !== null) {
      pd.style.display = 'none';
      if ($('#spotifyLibrary')) $('#spotifyLibrary').style.display = '';
      store.playlistDetailSource = null;
      // Consume the detail's pushed {layer:'playlistDetail'} entry. Without this
      // the next Back press lands on it, finds the overlay already closed and
      // does nothing — i.e. one swallowed Back.
      history.replaceState({ page }, '');
      if (pageLoaders[page]) pageLoaders[page]();
      syncRoute();
    }
    return;
  }
  // The entry carries the page in its URL (SHELL-2); the Library sub-tab is added by
  // syncRoute() below once the loader has picked it.
  if (!fromPopstate) history.pushState({ page }, '', routeHash(page));
  // Update desktop + mobile nav. aria-current says which one is on (SHELL-13): the
  // colour of .active was the only sign of it.
  $$('.nav-btn[data-page], .bnav-btn[data-page]').forEach(b => {
    const on = b.dataset.page === page;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  store.currentPage = page;
  $('#pageSearch').style.display = page === 'search' ? '' : 'none';
  $('#pageDiscover').style.display = page === 'discover' ? '' : 'none';
  $('#pageSettings').style.display = page === 'settings' ? '' : 'none';
  // #pagePlaylists / #pagePodcasts / #pageFavorites are now sub-views inside
  // #pageLibrary, toggled by library.js switchLibraryTab — not at page level.
  if ($('#pageLibrary')) $('#pageLibrary').style.display = page === 'library' ? '' : 'none';
  // Every one of these layers lives *inside* a page, so hiding the page leaves
  // it marked visible. Leaving it that way is how Back used to skip a level:
  // the popstate handler found a layer that was still "open" on a page nobody
  // was looking at, closed that instead, and the press never reached the page.
  LAYER_IDS.forEach(id => { const el = $(id); if (el) el.style.display = 'none'; });
  if (page === 'search') {
    $('#searchResults').style.display = '';
  }
  if (page === 'library') {
    if ($('#libraryList')) $('#libraryList').style.display = '';
  }
  // A page opened from the nav starts at its top (SHELL-1): it used to keep the
  // previous page's offset, so Settings opened with its title scrolled away. Only
  // AFTER pushState — the entry left behind keeps its own position for Back, and
  // a Back (fromPopstate) is left to the browser's scroll restoration.
  if (!fromPopstate) window.scrollTo(0, 0);
  // Call registered page loaders
  if (!keep && pageLoaders[page]) pageLoaders[page]();
  syncRoute();
}

// ── Leaving a page with an open detail for Search, and coming back to it ──
// Switching pages hides every layer, so a link followed from a playlist or a genre page
// used to come back to that page's front, not to the list it was in. The function
// returned puts the layer and the scroll back; false when it shows something else by now.
const UNDER_IDS = ['#tagCloudView', '#libraryList', '#spotifyLibrary'];
export function captureUnder() {
  const page = store.currentPage;
  const layer = LAYER_IDS.find(onScreen);
  if (page === 'search' || !layer || layer === '#pageMixDj') return null;
  const title = () => { const h = $(`${layer} h2`); return h ? h.textContent : ''; };
  const was = title();
  const y = window.scrollY;
  const shown = [...LAYER_IDS, ...UNDER_IDS].filter(id => $(id)).map(id => [id, $(id).style.display]);
  return () => {
    if (title() !== was) return false;
    switchPage(page, true, true);
    shown.forEach(([id, d]) => { $(id).style.display = d; });
    window.scrollTo(0, y);
    return true;
  };
}

// The same for a search opened from such a detail: Back lands on the detail's own entry.
const _returns = new Map();
let _returnSeq = 0;
// `back`: a captured detail whose entry we stand on again, its page already hidden.
export function markReturn(back = captureUnder(), page = store.currentPage) {
  if (!back) return;
  _returns.set(++_returnSeq, { page, back });
  history.replaceState({ ...(history.state || {}), ret: _returnSeq }, '');
}

// ── The page in the address bar (SHELL-2) ──
const ROUTE_KEY = 'ms_route';

// The Library sub-tab on screen, read from the tab buttons library.js marks — the one
// record of it this module can read without reaching into library.js.
function activeLibTab() {
  const t = $('#libraryTabs .sp-tab[aria-current="page"]');
  return t ? t.dataset.libTab : null;
}

// Make the current entry's URL and the tab title name the page on screen. Replaces, never
// pushes: Back keeps stepping through exactly the entries it did before.
function syncRoute() {
  const page = store.currentPage || 'search';
  // A detail borrows a Library sub-view to render into (showLibrarySubView): while one is
  // up the active tab is the borrowed one, not the user's — leave the URL as it was.
  const borrowed = LAYER_IDS.some(id => onScreen(id));
  const hash = page === 'library'
    ? (borrowed ? null : routeHash(page, activeLibTab()))
    : routeHash(page);
  if (hash && location.hash !== hash) {
    try { history.replaceState(history.state, '', hash); } catch {}
  }
  if (hash) { try { localStorage.setItem(ROUTE_KEY, hash); } catch {} }
  syncTitle();
}

// The browser tab says what plays, else which page is open (SHELL-13). The mini bar's
// title is what both engines, a cast and remote control all write.
function syncTitle() {
  const name = store.playerPlaying ? $('#playerTitle').textContent.trim() : '';
  const t = pageTitle(store.currentPage || 'search', name && { name, artist: $('#playerArtist').textContent.trim() });
  if (document.title !== t) document.title = t;
}

// Open a route (start-up, a hash typed into the address bar). The sub-tab first, so the
// page loader finds it chosen and does not load Downloaded on the way. Resolves once the
// page is on screen.
async function openRoute(r, fromPopstate) {
  if (!r) return;
  if (r.page === 'library' && r.sub) {
    await import('./library.js').then(m => {
      if (m.switchLibraryTab) m.switchLibraryTab(r.sub);
      if (store.currentPage === 'library') syncRoute();
      else switchPage('library', fromPopstate);
    });
    return;
  }
  if (r.page === store.currentPage) { syncRoute(); return; }
  switchPage(r.page, fromPopstate);
}

// The route the page was opened with; applied once, when the app is shown (auth.js
// initApp). A user who has already gone somewhere is not pulled back.
let _startRoute = null;
let _startOpen = null;   // the playlist / artist / album that was open on it (history.state.open)
let _userMoved = false;
export function applyStartRoute() {
  const r = _startRoute;
  _startRoute = null;
  if (!r) return;
  const st = history.state;
  const open = _startOpen;
  _startOpen = null;
  // Still on the detail's own entry, kept by init(): open the page, then the detail on it.
  const onIt = !!(open && st && st.layer && JSON.stringify(st.open) === JSON.stringify(open));
  if (!_userMoved && (onIt || !(st && st.layer))) {
    openRoute(r, true).then(() => { if (onIt && !reopenDetail()) _dropLayerEntry(); }).catch(() => {});
    return;
  }
  if (onIt) { _dropLayerEntry(); return; }
  // The user stayed on the page shown meanwhile and used it: init() named the entry after
  // the route that is now not opened, so make it say what is on screen.
  if (st && st.page && st.page !== store.currentPage) {
    history.replaceState({ page: store.currentPage }, '');
    syncRoute();
  }
}

// The entry stands for a detail that is not opened after all: it becomes the page's.
function _dropLayerEntry() {
  if (!history.state || !history.state.open) return;   // not an overlay opened meanwhile
  history.replaceState({ page: store.currentPage }, '');
  syncRoute();
}

// Open the detail the current history entry stands for, on that entry — nothing is pushed
// (SHELL-2). After a reload, and when Back from a page reopened this way lands on the one
// it was opened over. False when the entry names none that belongs on the page on screen.
export function reopenDetail() {
  const open = reopenable(history.state, store.currentPage, store.currentUser?.username || '');
  if (!open || LAYER_IDS.some(onScreen)) return false;
  const mark = JSON.stringify(open);   // the module may arrive after the user has moved on
  const still = () => history.state && JSON.stringify(history.state.open) === mark && !LAYER_IDS.some(onScreen);
  const run = {
    artist: () => import('./spotify.js').then(m => still() && m.loadArtistDetail(open.id, open.from, { name: open.name, image: open.image, provider: open.provider, inPlace: true })),
    album: () => import('./spotify.js').then(m => still() && m.loadAlbumDetail(open.album, open.from, true)),
    playlist: () => import('./library.js').then(m => still() && m.loadLibraryDetail(open.id, { name: open.name })),
    tag: () => import('./discover.js').then(m => still() && m.loadTagResults(open.tag, open.type, false, true)),
  };
  run[open.kind]().catch(() => {});
  return true;
}

// ── Search For (used by clickable elements) ──
export function searchFor(query, type) {
  switchPage('search');
  // switchPage no-ops if already on search; explicitly reset detail sub-views
  // so an open artist/album/show detail doesn't cover the fresh results.
  $('#showDetail').style.display = 'none';
  if ($('#artistDetail')) $('#artistDetail').style.display = 'none';
  if ($('#albumDetail')) $('#albumDetail').style.display = 'none';
  $('#searchResults').style.display = '';
  $('#searchInput').value = query;
  // Setting .value fires no `input` event, so the playlist-import banner would
  // otherwise stay up (with live Play/Download buttons for the old import)
  // above these unrelated results.
  import('./playlistimport.js').then(m => m.hideBanner && m.hideBanner()).catch(() => {});
  hideRecognizeResult();
  $('#searchClear').style.display = 'block';
  store.searchType = type;
  $$('.type-btn[data-type]').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
  const btn = $(`.type-btn[data-type="${type}"]`);
  if (btn) { btn.classList.add('active'); btn.setAttribute('aria-pressed', 'true'); }
  doSearch();
}

// ── Clickable elements (artist/album links in cards) ──
// The artist / album page itself when the row carries the provider's id, else a search
// for the name with a history entry of its own (contextmenu.js, same as "Go to artist").
function followSearchLink(el) {
  if ($('#downloadModal').classList.contains('open')) closeModal();
  const d = el.dataset;
  import('./contextmenu.js').then(m => {
    if (d.searchType === 'artist') {
      m.showArtist({ name: d.searchQ, id: d.artistId, provider: d.provider });
    } else if (d.searchType === 'album') {
      m.showAlbum({ name: d.searchQ, id: d.albumId, artist: d.artist, artist_id: d.artistId, provider: d.provider, image: d.image });
    } else {
      searchFor(d.searchQ, d.searchType);
    }
  });
}

function handleClickableSearch(e) {
  const el = e.target.closest('.clickable[data-search-type]');
  if (!el) return;
  e.stopPropagation();
  followSearchLink(el);
}

// Enter / Space on a focused name (they carry tabindex + role=button): one handler for
// every list, the rows' own keys never see it.
function handleClickableKey(e) {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target;
  if (!el || !el.matches || !el.matches('.clickable[data-search-type]')) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  followSearchLink(el);
}

// ── Close sub-pages ──
// These are imported from their respective modules for popstate handling

let closePlaylistDetail, closeShowDetail, closePodcastShow, closeTagDetail, closeArtistDetail, closeAlbumDetail, closeLibraryDetail, closeLikedSongs;

export function setCloseHandlers(handlers) {
  closePlaylistDetail = handlers.closePlaylistDetail;
  closeShowDetail = handlers.closeShowDetail;
  closePodcastShow = handlers.closePodcastShow;
  closeTagDetail = handlers.closeTagDetail;
  closeArtistDetail = handlers.closeArtistDetail;
  closeAlbumDetail = handlers.closeAlbumDetail;
  closeLibraryDetail = handlers.closeLibraryDetail;
  closeLikedSongs = handlers.closeLikedSongs;
}

// ── Popstate Handler ──

// How many spent {layer} entries a single Back press may step over before we
// stop and put the user on a page instead. One per layer that can push an entry
// (eight details, dialog, party, genre, and the five overlay flags) plus slack.
const MAX_LAYER_HOPS = 16;
let layerHops = 0;

// Is this in-page layer actually on screen? offsetParent goes null the moment
// any ancestor is hidden, which style.display cannot see: a detail marked
// visible inside a hidden <main> still reads `!== 'none'` and used to eat the
// Back press meant for the page the user was looking at.
const onScreen = (sel) => { const el = $(sel); return !!el && el.offsetParent !== null; };

// The Devices popover (remote.js) floats over the mini bar and the full player. True when
// it was open. It is position: fixed and has no flag, so its own display is the record.
function closeDevicesPopover() {
  const panel = $('#remoteDevicesPanel');
  if (!panel || panel.style.display === 'none') return false;
  panel.style.display = 'none';
  return true;
}

function handlePopstate(e) {
  if (ownPopstate()) return;
  const hops = layerHops;  // consumed here; only the spent-entry branch re-arms it
  layerHops = 0;
  const state = e.state;
  // Dialogs first: they sit on top of every other overlay, so Back has to reach
  // them first. Closing goes through the dialog's own cancel path, which also
  // settles the Promise its caller is awaiting.
  const dialogs = store.dialogStack;
  if (dialogs && dialogs.length) { dialogs[dialogs.length - 1].cancel(true); return; }
  // The DJ desk covers the full player and both queue panels (z-index 260).
  if (store.deskOpen) { closeDesk(true); return; }
  // The Devices popover has no history entry of its own, so this press has taken the one
  // of the layer or page under it: step forward onto it again.
  if (closeDevicesPopover()) { store._ignorePopstate = true; history.forward(); return; }
  // The DJ controls drawer has none either; left open it would cover the reopened player.
  if (window.__djPanelOpen) {
    import('./djpanel.js').then(m => m.closeDjPanelFromRouter());
    store._ignorePopstate = true; history.forward(); return;
  }
  // Close overlays next
  if (store.fpQueuePanelOpen) { closeFpQueuePanel(true); return; }
  if (store.queuePanelOpen) { closeQueuePanel(true); return; }
  if (store.fullPlayerOpen) { closeFullPlayer(true); return; }
  if (store.modalItem) { closeModal(true); return; }
  if (store.panelOpen) { closePanel(true); return; }
  if (store.partyOpen) { closeParty(true); return; }
  // Any remaining overlay that keeps no flag of its own (the three settings
  // dialogs, playlist import). It is a .modal-overlay, so it is painted at
  // z-index 200 — over every in-page layer below. That is why the test has to
  // stand here and not under them: with a detail open behind it, Back used to
  // close the detail at the back, switch the page, and leave the dialog
  // hanging over a screen it no longer belonged to.
  // Only #downloadModal exists in the static markup (and is excluded); every
  // other .modal-overlay is built when it opens and removed when it closes, so
  // finding one means one is genuinely up.
  const epDialog = document.querySelector('.modal-overlay:not(#downloadModal)');
  if (epDialog) { epDialog.remove(); return; }
  // Sub-page navigation
  if (onScreen('#pageMixDj')) { closeMixDjLayer(true); return; }
  if (onScreen('#playlistDetail') && closePlaylistDetail) { closePlaylistDetail(true); return; }
  if (onScreen('#showDetail') && closeShowDetail) { closeShowDetail(true); return; }
  if (onScreen('#podcastEpisodes') && closePodcastShow) { closePodcastShow(true); return; }
  if (onScreen('#tagDetailView') && closeTagDetail) { closeTagDetail(true); return; }
  if (onScreen('#artistDetail') && closeArtistDetail) { closeArtistDetail(true); return; }
  if (onScreen('#albumDetail') && closeAlbumDetail) { closeAlbumDetail(true); return; }
  if (onScreen('#libraryDetail') && closeLibraryDetail) { closeLibraryDetail(true); return; }
  if (onScreen('#likedSongsDetail') && closeLikedSongs) { closeLikedSongs(true); return; }
  // The genre chart replaces the contents of #searchResults instead of having an
  // element of its own, so there is nothing to measure — its own flag is the
  // only record that it is up.
  if (store.genreOpen) { import('./search.js').then(m => m.closeGenre && m.closeGenre(true)); return; }
  // An entry with no state of ours is a hash typed into the address bar (SHELL-2): open
  // what it names.
  if (!state) {
    const r = parseRoute(location.hash);
    if (r) { history.replaceState({ page: r.page }, ''); openRoute(r, true); return; }
  }
  // Guard: in the Android/Tauri shells Back never leaves the app. In a browser tab the
  // entry below the guard is the site the user came from: stay on the guard this once and
  // say so, and the next Back leaves like any site (SHELL-18). The user may walk on from
  // the guard (a nav click), so it remembers which page it stands for.
  if (state && state.guard && !isNativeShell(window, location.search)) {
    if (state.page && state.page !== store.currentPage) switchPage(state.page, true);
    else { history.replaceState({ guard: true, page: store.currentPage }, ''); syncRoute(); }
    showToast('Press Back again to leave MusicSeeker');
    return;
  }
  if (!state || state.guard) {
    history.pushState({ page: store.currentPage }, '');
    syncRoute();
    return;
  }
  // A layer's own entry that nothing above claimed: the layer is already closed,
  // so this entry is spent and stopping here would make the press do nothing.
  // Step over it. The counter is the floor under a corrupt history: rather than
  // walk out of the app we land on the current page and make the entry say so.
  if (state.layer && !state.page) {
    const r = state.ret && _returns.get(state.ret);
    if (r && r.page !== store.currentPage && r.back()) return;
    if (state.genre && store.currentPage === 'search') { reopenGenre(state.genre); return; }
    if (hops < MAX_LAYER_HOPS) { layerHops = hops + 1; history.back(); return; }
    history.replaceState({ page: store.currentPage }, '');
    switchPage(store.currentPage, true);
    return;
  }
  // A search opened from a link (contextmenu.js _searchFor) left its predecessor an entry
  // with the query, type and place: Back / Forward between them on Search restore it.
  if (state.page === 'search' && state.search && store.currentPage === 'search') {
    restoreSearchEntry(state.search);
    return;
  }
  // Page navigation
  if (state.page) { switchPage(state.page, true); }
}

// ── Keyboard shortcuts ──
function handleKeydown(e) {
  if (e.key === '/' && $('#loginScreen').style.display === 'none' && document.activeElement.tagName !== 'INPUT') {
    e.preventDefault();
    switchPage('search');
    $('#searchInput').focus();
    import('./utils.js').then(m => m.requestNotificationPermission());
  }
  if (e.key === 'Escape') {
    // An open context menu closes itself (contextmenu.js, a listener added after this
    // one) and is the only thing this press closes.
    if (document.querySelector('.ctx-menu')) return;
    // A dialog on the stack owns Escape (each one has its own document listener): without
    // this the clip editor opened from the queue / full player closed that layer too, and
    // Escape in its time field — which only leaves the field — closed the panel underneath.
    if (store.dialogStack && store.dialogStack.length) return;
    if (store.partyOpen) { closeParty(); return; }
    // The desk sits over the full player; its help popover handles its own Escape first.
    if (store.deskOpen) { closeDesk(); return; }
    if (closeDevicesPopover()) return;
    if (store.queuePanelOpen) { closeQueuePanel(); return; }
    if (store.fullPlayerOpen) {
      // Synchronous flag check — decided before any microtask can flip it.
      // Drawer open → close ONLY the drawer; second Esc closes the player.
      if (window.__djPanelOpen) {
        import('./djpanel.js').then(m => m.closeDjPanelFromRouter());
        return;
      }
      closeFullPlayer();
      return;
    }
    // The DJ page is a layer under the modal and the downloads panel, over its page.
    if (!store.modalItem && !store.panelOpen && onScreen('#pageMixDj')) { closeMixDjLayer(); return; }
    closeModal();
    closePanel();
  }
}

// ── Init ──
export function init() {
  // The page to open: the URL's (a reload, a bookmark), else where a native shell was.
  let saved = null;
  try { saved = localStorage.getItem(ROUTE_KEY); } catch {}
  _startRoute = startRoute(location.hash, saved, isNativeShell(window, location.search));
  // Push a guard entry under the first page (see the popstate guard for what it does).
  // A reload keeps its entry's state, and the guard is already below it: another one per
  // reload would take one more Back each to get out of the tab.
  const first = [{ page: _startRoute.page }, '', routeHash(_startRoute.page, _startRoute.sub)];
  // An open playlist, artist, album or genre page keeps its entry as well: it is opened
  // again on it (applyStartRoute), so Back does what it did before the reload.
  const st = history.state;
  if (reopenable(st, _startRoute.page)) _startOpen = st.open;
  else if (st && !st.guard && (st.page || st.layer)) history.replaceState(...first);
  else { history.replaceState({ guard: true }, ''); history.pushState(...first); }

  // After "Press Back again to leave" the user stands on the guard entry. A press in the
  // app means they stayed: put a page entry above it again, or a Back much later (or one
  // meant for the Devices popover, which has no entry) would leave without a word. Capture,
  // so that it is there before the press opens a layer or a page of its own.
  document.addEventListener('click', () => {
    if (history.state && history.state.guard) history.pushState({ page: store.currentPage }, '');
  }, true);
  // Search is on screen while the start route waits for the settings: using it counts as
  // having gone somewhere (a search or an opened album is not a switchPage).
  ['click', 'keydown'].forEach(ev => $('#pageSearch').addEventListener(ev, () => { if (_startRoute) _userMoved = true; }, true));

  document.addEventListener('click', handleClickableSearch);
  // Capture: a row's own key handler (play on Enter) must not take the name's press.
  document.addEventListener('keydown', handleClickableKey, true);

  $$('.nav-btn[data-page], .bnav-btn[data-page]').forEach(btn => {
    btn.addEventListener('click', () => switchPage(btn.dataset.page));
  });
  // A Library sub-tab chosen from anywhere (its buttons, a cross-module jump) ends in
  // library.js marking the button: follow that into the URL.
  const tabs = $('#libraryTabs');
  if (tabs && typeof MutationObserver !== 'undefined') {
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; if (store.currentPage === 'library') syncRoute(); });
    }).observe(tabs, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });
  }
  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(syncTitle);
    ['#playerTitle', '#playerArtist', '#playPauseIcon'].forEach(q => { if ($(q)) mo.observe($(q), { childList: true, characterData: true, subtree: true }); });
  }

  window.addEventListener('popstate', handlePopstate);
  document.addEventListener('keydown', handleKeydown);
}
