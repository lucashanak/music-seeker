// spotify.js — Spotify library tabs, playlist/artist/show detail, spCache

import { store } from './store.js';
import { $, $$, esc, showToast, historyBack, historySettled, setArt, showConfirmModal } from './utils.js';
import { downloadDefaults, planArtistDownload } from './dlmethods.js';
import { apiJson } from './api.js';
import { openModal } from './downloads.js';
import { renderResults, renderSongRows, renderSongList, checkLibrary, countLabel, hideRecognizeResult, showErrorWithRetry } from './search.js';
import { switchPage, reopenDetail } from './router.js';
import { attachContextMenu, wasLongPress, makeKebabButton, addTracksToNavidromePlaylist } from './contextmenu.js';
import { getPlayerModule } from './player_active.js';
import { hydrateBpmByName, addBpmBadges, initTempoFilter, removeTempoFilter } from './bpm.js';

// Bulk-hydrate cached BPM for a freshly-rendered track list, then add badges and
// mount the (feasibility-aware) tempo filter. Owned-only: unowned tracks get no
// BPM and the filter disables itself when coverage is too low. allowAnalyze=false
// since on-demand analysis of unowned Spotify tracks mostly 404s.
async function _mountTempoFilter(tracks, containerSel) {
  removeTempoFilter(containerSel);
  try {
    await hydrateBpmByName(tracks);
    addBpmBadges(containerSel);
    const filter = initTempoFilter(containerSel, { allowAnalyze: false });
    if (filter && filter._refreshCoverage) filter._refreshCoverage();
  } catch {}
}

// ── Tab Switching ──
function loadSpTab(tab) {
  const gridMap = { playlists: '#playlistsGrid', albums: '#spAlbumsGrid', artists: '#spArtistsGrid', podcasts: '#spPodcastsGrid' };
  const grid = $(gridMap[tab]);
  if (!grid) return;

  // The sub-tabs come back with any attempt that may succeed (LIBRARY-5).
  _spSubTabs(true);
  if (store.spCache[tab]) { renderSpGrid(tab, store.spCache[tab], grid); return; }

  grid.innerHTML = Array(8).fill('<div class="skeleton skeleton-card"></div>').join('');
  (async () => {
    try {
      if (tab === 'playlists') {
        const data = await apiJson('/api/spotify/playlists');
        store.spCache.playlists = data.playlists;
        renderSpGrid('playlists', data.playlists, grid);
      } else if (tab === 'albums') {
        const data = await apiJson('/api/spotify/albums');
        store.spCache.albums = data.albums;
        renderSpGrid('albums', data.albums, grid);
      } else if (tab === 'artists') {
        const data = await apiJson('/api/spotify/artists');
        store.spCache.artists = data.artists;
        renderSpGrid('artists', data.artists, grid);
      } else if (tab === 'podcasts') {
        const data = await apiJson('/api/spotify/shows');
        store.spCache.podcasts = data.shows;
        renderSpGrid('podcasts', data.shows, grid);
      }
    } catch (e) {
      _spUnavailable(tab, grid, e);
    }
  })();
}

// While the empty state (_spUnavailable) shows, Playlists/Albums/Artists/Shows lead to the same
// failure, so they are hidden (LIBRARY-5); the next load that is tried shows them.
function _spSubTabs(on) {
  const lib = $('#spotifyLibrary');
  if (lib) lib.classList.toggle('sp-unavailable', !on);
}

// Any failure here ends the same way for the user: the account cannot be read now. A
// playlist can still come in by its link, which does not use the Spotify API.
// A revoked connection (409 from the server) is not a passing outage: "Try again"
// would fail every time, so it points to Settings instead.
function _spUnavailable(tab, grid, err) {
  _spSubTabs(false);
  const revoked = !!(err && err.status === 409);
  grid.innerHTML = `<div class="empty-state">
    <p>${revoked
      ? 'Your Spotify connection was revoked. Reconnect Spotify in Settings, or import a playlist by its link.'
      : 'Spotify is not available right now. You can still import a playlist by its link.'}</p>
    <div class="empty-state-actions">
      <button type="button" class="btn-check-new" data-act="import">Import playlist</button>
      ${revoked
        ? '<button type="button" class="btn-check-new" data-act="settings">Open Settings</button>'
        : '<button type="button" class="btn-check-new" data-act="retry">Try again</button>'}
    </div>
  </div>`;
  grid.querySelector('[data-act="import"]').addEventListener('click', () => import('./playlistimport.js').then(m => m.openImportModal()));
  const retry = grid.querySelector('[data-act="retry"]');
  if (retry) retry.addEventListener('click', () => loadSpTab(tab));
  const settings = grid.querySelector('[data-act="settings"]');
  if (settings) settings.addEventListener('click', () => switchPage('settings'));
}

function renderSpGrid(tab, items, grid) {
  if (tab === 'playlists') {
    const likedCard = `
      <div class="card sp-card" data-playlist-id="liked" data-playlist-url="" data-sp-type="playlist" data-item='${JSON.stringify({id:"liked",name:"Liked Songs",image:"",url:"",type:"playlist",provider:"spotify"}).replace(/&/g,"&amp;").replace(/'/g,"&#39;")}'>
        <div class="card-img" style="background:linear-gradient(135deg,#604be8,#1db954);display:flex;align-items:center;justify-content:center;font-size:32px;">&#9829;</div>
        <div class="card-body">
          <div class="card-title">Liked Songs</div>
          <div class="card-sub">Your saved tracks</div>
        </div>
      </div>`;
    grid.innerHTML = likedCard + items.map(pl => `
      <div class="card sp-card" data-playlist-id="${pl.id}" data-playlist-url="${pl.url}" data-sp-type="playlist" data-item='${JSON.stringify({id:pl.id,name:pl.name,image:pl.image||"",url:pl.url||"",type:"playlist",provider:"spotify"}).replace(/&/g,"&amp;").replace(/'/g,"&#39;")}'>
        <img class="card-img" ${pl.image ? `src="${pl.image}"` : ''} alt="" loading="lazy">
        <div class="card-body">
          <div class="card-title">${esc(pl.name)}</div>
          <div class="card-sub">${pl.tracks_total} tracks</div>
        </div>
      </div>`).join('');
  } else if (tab === 'albums') {
    grid.innerHTML = items.map(a => `
      <div class="card sp-card" data-sp-type="album" data-item='${JSON.stringify({id:a.id,name:a.name,artist:a.artist,image:a.image,url:a.url,type:"album",provider:"spotify"}).replace(/&/g,"&amp;").replace(/'/g,"&#39;")}'>
        <img class="card-img" ${a.image ? `src="${a.image}"` : ''} alt="" loading="lazy">
        <div class="card-body">
          <div class="card-title">${esc(a.name)}</div>
          <div class="card-sub">${esc(a.artist)} &middot; ${a.total_tracks} tracks</div>
        </div>
      </div>`).join('') || '<div class="empty-state"><p>No saved albums</p></div>';
  } else if (tab === 'artists') {
    grid.innerHTML = items.map(a => `
      <div class="card sp-card" data-sp-type="artist" data-item='${JSON.stringify({id:a.id,name:a.name,artist:a.name,image:a.image,url:a.url,type:"artist"}).replace(/&/g,"&amp;").replace(/'/g,"&#39;")}'>
        <img class="card-img" ${a.image ? `src="${a.image}"` : ''} alt="" loading="lazy" style="border-radius:50%;">
        <div class="card-body">
          <div class="card-title">${esc(a.name)}</div>
          <div class="card-sub">${a.genres ? esc(a.genres.join(', ')) : 'Artist'}</div>
        </div>
      </div>`).join('') || '<div class="empty-state"><p>No followed artists</p></div>';
  } else if (tab === 'podcasts') {
    grid.innerHTML = items.map(s => `
      <div class="card sp-card" data-sp-type="show" data-show-id="${s.id}" data-item='${JSON.stringify({id:s.id,name:s.name,artist:s.artist,image:s.image,url:s.url,type:"show",provider:"spotify"}).replace(/&/g,"&amp;").replace(/'/g,"&#39;")}'>
        <img class="card-img" ${s.image ? `src="${s.image}"` : ''} alt="" loading="lazy">
        <div class="card-body">
          <div class="card-title">${esc(s.name)}</div>
          <div class="card-sub">${esc(s.artist || '')} &middot; ${countLabel(s.total_episodes || 0, 'episode', 'episodes')}</div>
        </div>
      </div>`).join('') || '<div class="empty-state"><p>No saved podcasts</p></div>';
  }

  // Attach click handlers
  $$('.sp-card', grid).forEach(card => {
    card.addEventListener('click', () => {
      // A long-press opened the context menu — don't also navigate.
      if (wasLongPress(card)) return;
      const type = card.dataset.spType;
      if (type === 'playlist') {
        // These come from the user's Spotify library — pin the provider so the
        // OAuth'd Spotify path is used even when the API omitted the url.
        loadPlaylistDetail(card.dataset.playlistId, card.dataset.playlistUrl, undefined, { provider: 'spotify' });
      } else if (type === 'album') {
        const item = JSON.parse(card.dataset.item);
        openModal(item);
      } else if (type === 'artist') {
        const item = JSON.parse(card.dataset.item);
        searchForArtistDetail(item);
      } else if (type === 'show') {
        const item = JSON.parse(card.dataset.item);
        loadShowDetail(item.id, item.url || '', 'playlists');
      }
    });
  });

  _attachSpCardMenus(grid);
}

// Same context menu (right-click / long-press / ⋯ kebab) as search results, so
// the playlist actions added in contextmenu.js are reachable here too. The items
// carry provider:'spotify' — that's what keeps Open / Play all / Add all to
// queue on the OAuth'd Spotify endpoints instead of the search provider's.
//
// Only playlist and show cards opt in, because every id in this grid is
// Spotify's and the rest of the menu can't honor that namespace yet:
//   • artist — favorites are keyed by the search provider's ids (the follow
//     endpoint hardcodes that provider), so a Follow from here would store an
//     entry whose release-checks can never resolve. This is also why the card's
//     own click resolves the artist by name first, see searchForArtistDetail().
//   • album — no endpoint serves Spotify album tracks: search_providers'
//     get_album_tracks falls through to Deezer for provider=spotify, so
//     "Play all"/"Add all to queue" would silently load the wrong album.
// Both need backend work before they can be enabled; the card click already
// opens the download modal for albums, which is that menu's only working extra.
const SP_MENU_SELECTOR = '.sp-card[data-item][data-sp-type="playlist"], .sp-card[data-item][data-sp-type="show"]';

function _attachSpCardMenus(grid) {
  const _info = (targetEl) => {
    try {
      const item = JSON.parse(targetEl.dataset.item);
      const type = item.type || 'playlist';
      // Mirror the source each card click already passes, since the two detail
      // views live on different pages: #playlistDetail is inside this page
      // (null → closing stays put) while #showDetail is inside #pageSearch, so
      // it needs a source to navigate back to the Library.
      const detailSource = type === 'show' ? 'playlists' : null;
      return { item, type, context: { inLibrary: !!item.inLibrary, detailSource } };
    } catch { return null; }
  };
  // attachContextMenu no-ops after the first call per element; the grid element
  // survives re-renders and getItem re-reads data-item from the DOM, so a single
  // delegated listener stays correct across tab switches.
  attachContextMenu(grid, { selector: SP_MENU_SELECTOR, getItem: _info });
  $$(SP_MENU_SELECTOR, grid).forEach(card => {
    if (card.querySelector('.kebab-btn')) return;
    card.appendChild(makeKebabButton(() => _info(card)));
  });
}

async function searchForArtistDetail(item) {
  try {
    const data = await apiJson(`/api/search?q=${encodeURIComponent(item.name)}&type=artist`);
    const match = (data.results || []).find(r => r.name.toLowerCase() === item.name.toLowerCase()) || (data.results || [])[0];
    if (match && match.id) {
      switchPage('search', true);
      // match came from /api/search, which stamps the serving provider — pass it
      // on, since the fallback provider can differ from the configured one.
      // name/image come from the same response, so the hero is painted before
      // the album request returns instead of sitting blank for ~0.5 s.
      loadArtistDetail(match.id, 'playlists', { provider: match.provider, name: match.name, image: match.image });
    } else {
      showToast('Artist not found on Deezer');
    }
  } catch {
    showToast('Failed to find artist');
  }
}

// Fisher-Yates on a copy — the caller's list is the one still on screen.
function _shuffled(tracks) {
  const out = tracks.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ── Load Playlists ──
export function loadPlaylists() {
  $('#playlistDetail').style.display = 'none';
  $('#spotifyLibrary').style.display = '';
  if (!store.spotifyUser) {
    _spSubTabs(false);
    $('#playlistsGrid').innerHTML = `<div class="empty-state" style="opacity:.5;"><p>Spotify user token not configured.<br>Set SPOTIFY_REFRESH_TOKEN to access playlists and liked songs.</p></div>`;
    return;
  }
  loadSpTab(store.activeSpTab);
}

// ── Provider-aware playlist track fetch ──
// Universal search returns playlists from whichever provider is configured
// (Deezer by default), whose ids mean nothing to Spotify — the Spotify-only
// endpoint 500s on them. Resolve the provider from the item's url so Spotify
// playlists (the user's own OAuth'd library) keep the /api/spotify path and
// everything else goes through the provider-aware /api/playlist path.
export function inferPlaylistProvider(url) {
  const u = String(url || '');
  if (!u) return '';
  if (/deezer\.com/i.test(u)) return 'deezer';
  if (/spotify\.com/i.test(u)) return 'spotify';
  if (/youtube\.com|youtu\.be/i.test(u)) return 'ytmusic';
  if (/apple\.com/i.test(u)) return 'itunes';
  return '';
}

// Returns the raw endpoint payload: { tracks: [...], name, image }.
// An unresolved provider is omitted so the backend falls back to the app's
// configured search provider.
export async function fetchPlaylistTracks(id, url, provider) {
  if (id === 'liked') return apiJson('/api/spotify/liked');
  const prov = provider || inferPlaylistProvider(url);
  if (prov === 'spotify') return apiJson(`/api/spotify/playlist/${encodeURIComponent(id)}/tracks`);
  const qs = prov ? `?provider=${encodeURIComponent(prov)}` : '';
  return apiJson(`/api/playlist/${encodeURIComponent(id)}/tracks${qs}`);
}

// ── Playlist Detail ──
// Reveal #playlistDetail and reset its hero. Shared by loadPlaylistDetail (which
// then fetches the tracks) and showImportedPlaylist (which already has them), so
// page reveal, history layer and back navigation behave identically for both.
function _openPlaylistDetail({ id, url, fromPage, name, image, liked }) {
  store.currentPlaylistId = id;
  store.currentPlaylistUrl = url;
  store.playlistDetailSource = fromPage || null;
  if (fromPage) {
    // The Spotify library is now the Library → Spotify sub-tab. Reveal the
    // Library page + that sub-view (without reloading it) so #playlistDetail,
    // which lives inside #pagePlaylists, becomes visible.
    store.currentPage = 'library';
    $('#pageSearch').style.display = 'none';
    $('#pageDiscover').style.display = 'none';
    $('#pageSettings').style.display = 'none';
    import('./library.js').then(m => m.showLibrarySubView && m.showLibrarySubView('spotify'));
  }
  $('#spotifyLibrary').style.display = 'none';
  $('#playlistDetail').style.display = '';
  removeTempoFilter('#playlistTracks');
  history.pushState({ layer: 'playlistDetail' }, '');
  window.scrollTo(0, 0);
  // Paint whatever the caller already knows so the hero isn't blank while loading.
  if (liked) {
    $('#plDetailImg').style.background = 'linear-gradient(135deg,#604be8,#1db954)';
    setArt($('#plDetailImg'), '');
  } else {
    $('#plDetailImg').style.background = '';
    setArt($('#plDetailImg'), image);
  }
  $('#plDetailName').textContent = name || '';
  $('#plDetailCount').textContent = '';
  const note = $('#plDetailNote');
  if (note) { note.innerHTML = ''; note.style.display = 'none'; }
}

// Publish a track list as "the playlist on screen" and render it. Everything the
// hero buttons act on (Play All / Shuffle / Add All / Add to playlist / Download
// All) reads store.currentPlaylistTracks or the rendered cards, so this is the
// only wiring an imported playlist needs.
function _paintPlaylistTracks(tracks) {
  store.currentPlaylistTracks = tracks.map(t => ({ name: t.name, artist: t.artist, album: t.album || '', image: t.image || '', url: t.url }));
  $('#plDetailCount').textContent = countLabel(tracks.length, 'track', 'tracks');
  // Rows, not a poster wall: a playlist is a running order, and starting any
  // row makes the whole playlist the queue from that point on.
  renderSongList(tracks, '#playlistTracks', { withArt: true, emptyText: 'This playlist is empty' });
  _mountTempoFilter(tracks, '#playlistTracks');
}

// Truncation / provenance line under the hero title. `onAction`, when given,
// renders the one-click way out (the paste-track-links import).
function _setPlaylistNote(text, onAction, actionLabel) {
  const el = $('#plDetailNote');
  if (!el || !text) return;
  el.innerHTML = `<span>${esc(text)}</span>`;
  if (typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pl-note-btn';
    btn.textContent = actionLabel || 'Import all tracks…';
    btn.addEventListener('click', onAction);
    el.appendChild(btn);
  }
  el.style.display = '';
}

// `opts` is optional and accepts either a provider string or
// { provider, name, image } — callers that already know those (search cards)
// get an instantly-populated hero; older 3-arg callers still work via url
// inference.
export async function loadPlaylistDetail(id, url, fromPage, opts) {
  const o = typeof opts === 'string' ? { provider: opts } : (opts || {});
  _openPlaylistDetail({ id, url, fromPage, name: o.name, image: o.image, liked: id === 'liked' });
  const tracksEl = $('#playlistTracks');
  tracksEl.classList.remove('grid');
  tracksEl.innerHTML = Array(10).fill('<div class="skeleton skeleton-row"></div>').join('');
  try {
    const data = await fetchPlaylistTracks(id, url, o.provider);
    const tracks = data.tracks || [];
    // Caller-supplied values win; the response fills the gaps.
    if (id !== 'liked' && !o.image && data.image) $('#plDetailImg').src = data.image;
    $('#plDetailName').textContent = o.name || data.name || '';
    _paintPlaylistTracks(tracks);
  } catch (e) {
    store.currentPlaylistTracks = [];
    tracksEl.innerHTML = `<div class="empty-state"><p>Failed to load tracks: ${esc(e.message || 'unknown error')}</p></div>`;
  }
}

// Paint an already-resolved playlist (a playlist import) into #playlistDetail
// with NO network call. `data` is the /api/import/* payload plus an optional
// `url` (the link it was imported from) and `onImportMore` callback for the
// truncation escape hatch.
//
// The id is synthetic — `import:<source>:<id>` — so nothing mistakes it for a
// real Spotify/Deezer playlist id. Nothing fetches by it: fetchPlaylistTracks()
// is only reached from loadPlaylistDetail(), and the hero buttons all read
// store.currentPlaylistTracks / the rendered cards instead.
export function showImportedPlaylist(data, fromPage) {
  const source = data.source || 'import';
  _openPlaylistDetail({
    id: `import:${source}:${data.id || 'paste'}`,
    // The real source link, so Download All sends something meaningful (it may
    // legitimately be empty for a pasted list of track links).
    url: data.url || '',
    fromPage,
    name: data.name || 'Imported tracks',
    image: data.image || '',
  });
  const tracks = (data.tracks || []).map(t => ({
    name: t.name,
    artist: t.artist || '',
    album: t.album || '',
    image: t.image || '',
    duration_ms: t.duration_ms || 0,
    type: 'track',
  }));
  _paintPlaylistTracks(tracks);
  _setPlaylistNote(data.note, data.onImportMore, data.importMoreLabel);
  return tracks;
}

export function closePlaylistDetail(fromPopstate) {
  $('#playlistDetail').style.display = 'none';
  $('#spotifyLibrary').style.display = '';
  const src = store.playlistDetailSource;
  store.playlistDetailSource = null;
  if (src) {
    switchPage(src, true);
  }
  if (!fromPopstate) historyBack();
}

// ── Details of the search page (show, artist, album) ──
// One can be opened over another (artist → album → another artist from the player). The
// covered ones wait here with their history entries, and Back returns to them one by one.
// `paint` fills the page; `stale` marks one whose elements have since shown something else.
let _detail = null;   // { layer, source, paint, stale }
const _covered = [];
let _resultsY = 0;    // where the results stood when the first of them opened

// For a search that is about to close them all (contextmenu.js _searchFor): the page the
// lowest one was opened from (null = these very results) and the results' scroll position.
export function detailOrigin() {
  if (!_detail || $(`#${_detail.layer}`).offsetParent === null) return null;
  const { source } = _covered[0] || _detail;
  return { source: source === 'search' ? null : source, y: _resultsY };
}

// `open`: what it takes to open this page again after a reload; it stays in the history
// entry (SHELL-2). `inPlace`: it is being reopened on that very entry — no new one.
function _openDetail(layer, source, paint, open, inPlace) {
  if (_detail && $(`#${_detail.layer}`).offsetParent !== null) _covered.push(_detail);
  else { _covered.length = 0; _resultsY = Math.round(window.scrollY); }
  _covered.forEach(d => { if (d.layer === layer) d.stale = true; });
  if (_covered.length) $(`#${_detail.layer}`).style.display = 'none';
  _detail = { layer, source: source || null, paint, stale: false, reopened: !!inPlace };
  $('#searchResults').style.display = 'none';
  $('#searchLoadMore').style.display = 'none';
  hideRecognizeResult();   // it belongs to the results
  $(`#${layer}`).style.display = '';
  const from = typeof source === 'function' ? source.page : source;
  const entry = open ? { layer, open: { ...open, from: from || null } } : { layer };
  if (inPlace) history.replaceState(entry, ''); else history.pushState(entry, '');
  // After pushState, so the entry left behind keeps its own scroll position for Back.
  window.scrollTo(0, 0);
  return paint();
}

// `toResults` (typing, another type tab): the user asked for the results, not for the page
// the detail was opened from.
function _closeDetail(layer, fromPopstate, toResults) {
  const source = _detail && _detail.source;
  const reopened = !!(_detail && _detail.reopened) && !_covered.length && !toResults;
  $(`#${layer}`).style.display = 'none';
  _detail = (!toResults && _covered.pop()) || null;
  if (_detail) {
    $(`#${_detail.layer}`).style.display = '';
    if (_detail.stale) { _detail.stale = false; _detail.paint(); }
  } else {
    $('#searchResults').style.display = '';
    // A function: back to the open detail the link was followed from (router captureUnder).
    if (source && !toResults && !(typeof source === 'function' && source())) {
      switchPage(typeof source === 'function' ? source.page : source, true);
    }
    _covered.splice(0).forEach(() => historyBack());   // their entries go too
  }
  if (!fromPopstate) historyBack();
  // After a reload nothing waits in _covered: the page this one was opened over is named
  // by the entry Back has landed on.
  if (reopened) historySettled().then(reopenDetail);
}

// ── Show (Podcast) Detail ──
export async function loadShowDetail(id, url, fromPage, feedUrl) {
  return _openDetail('showDetail', fromPage, () => {
    store.currentShowSpotifyId = id;
    store.currentShowFeedUrl = feedUrl || '';
    return _loadEpisodes(id);
  });
}

let _episodesAsk = 0;   // the podcast asked for last: a late answer for another one is dropped
async function _loadEpisodes(id) {
  const ask = ++_episodesAsk;
  const episodesEl = $('#showEpisodes');
  episodesEl.innerHTML = Array(8).fill('<div class="skeleton skeleton-card"></div>').join('');
  const subBtn = $('#subscribeShow');
  subBtn.textContent = 'Subscribe';
  subBtn.disabled = false;
  subBtn.style.opacity = '1';
  try {
    const data = await apiJson(`/api/spotify/show/${id}/episodes`);
    if (ask !== _episodesAsk) return;
    if (data.feed_url) store.currentShowFeedUrl = data.feed_url;
    store.currentShowEpisodes = data.episodes.map(e => ({ name: e.name, artist: e.artist, album: e.artist, image: e.image || '', url: e.url, type: 'episode' }));
    setArt($('#showDetailImg'), data.image);
    $('#showDetailName').textContent = data.name;
    $('#showDetailPublisher').textContent = data.publisher || '';
    $('#showDetailCount').textContent = countLabel(data.episodes.length, 'episode', 'episodes');
    renderResults(data.episodes, '#showEpisodes');
    // Check if already subscribed
    try {
      const subsData = await apiJson('/api/podcasts/subs');
      if (ask === _episodesAsk && subsData.subs.some(s => s.spotify_id === id)) {
        subBtn.textContent = 'Subscribed';
        subBtn.disabled = true;
        subBtn.style.opacity = '0.5';
      }
    } catch {}
  } catch (e) {
    if (ask !== _episodesAsk) return;
    showErrorWithRetry(episodesEl, `Failed to load episodes: ${e.message}`, () => _loadEpisodes(id));
  }
}

export function closeShowDetail(fromPopstate, toResults) {
  _closeDetail('showDetail', fromPopstate, toResults);
}

// ── Artist Detail ──
// Provider-scoped ids again: album/artist ids only mean something to the
// provider that issued them. The configured provider is the backend's default,
// which is wrong whenever the search fallback served the result (e.g. settings
// say deezer but the item came from ytmusic), so pass it through when known.
function _providerQs(provider) {
  return provider ? `?provider=${encodeURIComponent(provider)}` : '';
}

// Remembers which provider the artist currently on screen came from, so the
// album cards built from its response inherit it (that endpoint doesn't stamp a
// provider on each album the way search results do).
let _artistDetailProvider = '';

// record_type is the only thing separating a studio album from a remix EP or a
// live single on this endpoint. It arrives as "album"/"single"/"ep" and, on part
// of the catalogue, as an empty string — anything that is not plainly an album
// belongs with the singles rather than beside the studio records.
function _isFullAlbum(a) {
  return String(a.record_type || '').toLowerCase() === 'album';
}

// …but only Deezer sends it. The iTunes, YouTube Music and Spotify mappers never
// build the key (`record_type` appears once in app/services/search_providers.py,
// in the Deezer album mapper), so for those providers EVERY release would fail
// _isFullAlbum and the whole discography — "A Night At The Opera" included —
// would land under "Singles and EPs" with an empty "Albums" above it. Measured
// on the deployed backend: ?provider=itunes returns 96 albums, none with the
// key. Splitting is therefore only done where the source actually publishes the
// kind of release; otherwise the page renders one grid, the way it did before.
function _splitsByKind(albums) {
  return albums.some(a => String(a.record_type || '').trim() !== '');
}

// Named kind for a subtitle. Unknown stays unnamed: guessing "Single" for an
// empty record_type would state something the response never said.
function _albumKind(a) {
  const t = String(a.record_type || '').toLowerCase();
  if (t === 'album') return 'Album';
  if (t === 'single') return 'Single';
  if (t === 'ep') return 'EP';
  return '';
}

// total_tracks is 0 for every album this endpoint returns, so the subtitle is
// year and kind; printing "0 tracks" was the old line's only content for many.
function _albumCard(a, i) {
  const year = a.year || (a.release_date || '').slice(0, 4);
  return `
      <div class="card" data-album-idx="${i}">
        <button class="card-dl-btn" title="Download"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg></button>
        <img class="card-img" ${a.image ? `src="${a.image}"` : ''} alt="" loading="lazy">
        <div class="card-body">
          <div class="card-title">${esc(a.name)}</div>
          <div class="card-sub">${[year, _albumKind(a)].filter(Boolean).join(' · ')}</div>
        </div>
      </div>
    `;
}

// #radioArtist and #followArtist are injected into this hero by radio.js, which
// this batch must not edit — so the emoji swap happens here, on the page that
// owns the hero, next to the Follow label this file already maintains.
function _dressRadioButton() {
  const btn = $('#radioArtist');
  if (!btn || btn.querySelector('svg')) return;
  btn.innerHTML = '<svg class="hero-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="2"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M7.76 16.24a6 6 0 0 1 0-8.48"/><path d="M16.24 7.76a6 6 0 0 1 0 8.48"/></svg>Radio';
}

// Third argument is optional and accepts either a provider string or
// { provider, name, image } — the same shape loadPlaylistDetail takes. Callers
// that already hold the artist's name and picture get a hero painted before the
// request returns; older 2- and 3-arg callers behave exactly as before.
//
// "Exactly as before" is the whole point of the `!== undefined` guards below.
// Three of the four callers (search.js, contextmenu.js, fullplayer.js) still
// pass a bare provider STRING, and search.js is the everyday path — a card in
// the search results. Painting `o.name || ''` unconditionally would hand those
// three an EMPTY hero for the length of the request, where today they keep the
// previous artist's name and picture. Blank is the worse of the two: it reads
// as broken, and on a slow connection it lasts seconds. So each field is
// written only when the caller actually supplied it.
export async function loadArtistDetail(id, fromPage, opts) {
  const o = typeof opts === 'string' ? { provider: opts } : (opts || {});
  return _openDetail('artistDetail', fromPage, () => _paintArtist(id, o),
    { kind: 'artist', id: String(id), name: o.name, image: o.image, provider: o.provider }, o.inPlace);
}

function _paintArtist(id, o) {
  const provider = o.provider || '';
  store.currentArtistId = id;
  _artistDetailProvider = provider;
  // Whatever the caller knows, before the network — and nothing it did not say.
  // The album count goes only with a repaint: a hero that already carries the
  // new name must not carry the previous artist's album total under it.
  if (o.image !== undefined) setArt($('#artistDetailImg'), o.image);
  if (o.name !== undefined) $('#artistDetailName').textContent = o.name;
  if (o.name !== undefined || o.image !== undefined) $('#artistDetailCount').textContent = '';
  _dressRadioButton();
  _renderArtistTop([]);   // clear the previous artist's Popular block
  // Popular runs alongside the albums instead of after them: it is the first
  // thing on screen, and the two requests share Deezer's cached top-tracks call.
  _loadArtistTop(id, provider);
  return _loadArtistAlbums(id, o);
}

// The running library check of the albums on screen; Download All waits for it.
let _albumsChecked = Promise.resolve();
const ALBUM_CHECK_WAIT = 2500;

async function _loadArtistAlbums(id, o) {
  const albumsEl = $('#artistAlbums');
  const singlesEl = $('#artistSingles');
  albumsEl.innerHTML = Array(8).fill('<div class="skeleton skeleton-card"></div>').join('');
  // The render below hides an empty grid, and that display sticks on the
  // element — without this the next artist's skeletons would load invisibly.
  albumsEl.style.display = '';
  if (singlesEl) { singlesEl.innerHTML = ''; singlesEl.style.display = 'none'; }
  const header = $('#artistAlbumsHeader');
  const singlesHeader = $('#artistSinglesHeader');
  if (header) header.style.display = 'none';
  if (singlesHeader) singlesHeader.style.display = 'none';
  try {
    const data = await apiJson(`/api/artist/${id}/albums${_providerQs(o.provider)}`);
    if (store.currentArtistId !== id) return;   // as in _loadArtistTop
    store.currentArtistAlbums = data.albums || [];
    if (!o.image && data.image) setArt($('#artistDetailImg'), data.image);
    $('#artistDetailName').textContent = o.name || data.name || '';
    $('#artistDetailCount').textContent = countLabel(store.currentArtistAlbums.length, 'album', 'albums');
    // Two lists, one array: data-album-idx keeps indexing store.currentArtistAlbums,
    // so the click, menu and download wiring below is unaffected by the split.
    // A provider that never names the kind gets no split: everything stays in
    // the first grid, under "Albums", and the second header stays hidden.
    const byKind = _splitsByKind(store.currentArtistAlbums);
    const full = [], rest = [];
    store.currentArtistAlbums.forEach((a, i) => (!byKind || _isFullAlbum(a) ? full : rest).push(i));
    const sections = [
      { idx: full, el: albumsEl, head: header },
      { idx: rest, el: singlesEl, head: singlesHeader },
    ].filter(sec => sec.el);
    sections.forEach(sec => {
      sec.el.innerHTML = sec.idx.map(i => _albumCard(store.currentArtistAlbums[i], i)).join('');
      sec.el.style.display = sec.idx.length ? '' : 'none';
      if (sec.head) sec.head.style.display = sec.idx.length ? '' : 'none';
    });
    sections.forEach(sec => {
      $$('.card', sec.el).forEach(card => {
        card.addEventListener('click', (e) => {
          if (wasLongPress()) return;
          if (e.target.closest('.card-dl-btn')) return;
          const album = store.currentArtistAlbums[card.dataset.albumIdx];
          // Inherit the artist's provider — these albums came from its response.
          if (album && album.id) loadAlbumDetail({ ...album, type: 'album', artist: $('#artistDetailName').textContent, provider: album.provider || _artistDetailProvider }, 'search');
          else if (album) openModal(album);
        });
      });
      attachContextMenu(sec.el, {
        selector: '.card[data-album-idx]',
        getItem: (targetEl) => {
          const album = store.currentArtistAlbums[parseInt(targetEl.dataset.albumIdx)];
          if (!album) return null;
          // provider: the menu's "Play all"/"Add all to queue" fetch this album's
          // tracks by id, so it needs the provider that issued the id.
          return { item: { ...album, type: 'album', provider: album.provider || _artistDetailProvider }, type: 'album', context: { inLibrary: !!album.inLibrary } };
        },
      });
      $$('.card-dl-btn', sec.el).forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (btn.disabled) return;
          const card = btn.closest('.card');
          const album = store.currentArtistAlbums[card.dataset.albumIdx];
          // Opens the modal on its download; never starts one by itself (it used to click
          // #modalDownload 100 ms later: one tap = a whole album, no choice of method).
          if (album) openModal({ ...album, type: 'album', artist: album.artist || $('#artistDetailName').textContent, provider: album.provider || _artistDetailProvider }, { intent: 'download' });
        });
      });
    });
    // Check library status for albums. The cards are handed over explicitly:
    // they now live in two grids, so the helper's own DOM order would not line
    // up with the items it was asked about.
    const order = sections.flatMap(sec => sec.idx);
    const cards = sections.flatMap(sec => $$('.card', sec.el));
    _albumsChecked = checkLibrary(order.map(i => {
      const a = store.currentArtistAlbums[i];
      return { name: a.name, artist: data.name, type: 'album', id: a.id };
    }), null, cards);
    // Update follow button state
    updateFollowButton(id);
  } catch (e) {
    if (store.currentArtistId !== id) return;
    albumsEl.style.display = '';
    showErrorWithRetry(albumsEl, `Failed to load albums: ${e.message}`, () => _loadArtistAlbums(id, o));
  }
}

// ── "Popular": the artist's most-played tracks ──
// Spotify opens an artist on five of them with a "Show more" to ten; the whole
// fetched list is the play context, so starting row 2 keeps going down the hits.
let _artistTopTracks = [];
const _ARTIST_TOP_COLLAPSED = 5;

function _renderArtistTop(tracks, expanded) {
  _artistTopTracks = tracks || [];
  const el = $('#artistTop');
  // Laid out from the first frame and merely disabled until there is something
  // to play: appearing later reflowed the whole row of hero buttons.
  [$('#playArtistTop'), $('#shuffleArtistTop')].forEach(b => {
    if (b) b.disabled = !_artistTopTracks.length;
  });
  if (!el) return;
  el.innerHTML = '';
  if (!_artistTopTracks.length) return;
  const head = document.createElement('div');
  head.className = 'search-section-header';
  head.innerHTML = '<h3>Popular</h3>';
  el.appendChild(head);
  const shown = expanded ? _artistTopTracks : _artistTopTracks.slice(0, _ARTIST_TOP_COLLAPSED);
  const sink = { items: [], cards: [] };
  el.appendChild(renderSongRows(shown, sink, { context: _artistTopTracks }));
  if (_artistTopTracks.length > _ARTIST_TOP_COLLAPSED) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'artist-top-more';
    more.textContent = expanded ? 'Show less' : 'Show more';
    more.addEventListener('click', () => _renderArtistTop(_artistTopTracks, !expanded));
    el.appendChild(more);
  }
  checkLibrary(sink.items, el, sink.cards);
}

async function _loadArtistTop(id, provider) {
  try {
    const qs = provider ? `?provider=${encodeURIComponent(provider)}&limit=10` : '?limit=10';
    const data = await apiJson(`/api/artist/${id}/top${qs}`);
    // A slower response for the artist we just navigated away from must not
    // paint over the one on screen.
    if (store.currentArtistId !== id) return;
    _renderArtistTop(Array.isArray(data.tracks) ? data.tracks : []);
  } catch (e) {
    console.warn('Artist top tracks failed', e);
  }
}

function initArtistTopPlay() {
  const btn = $('#playArtistTop');
  if (btn) {
    btn.addEventListener('click', async () => {
      if (!_artistTopTracks.length) return;
      const u = await import('./upnext.js');
      u.playTracks(_artistTopTracks, 0);
    });
  }
  const shuffle = $('#shuffleArtistTop');
  if (shuffle) {
    shuffle.addEventListener('click', async () => {
      if (!_artistTopTracks.length) return;
      const u = await import('./upnext.js');
      u.playTracks(_shuffled(_artistTopTracks));
    });
  }
}

function updateFollowButton(id) {
  const btn = $('#followArtist');
  if (!btn) return;
  if (store.favoritedArtistIds.has(id)) {
    btn.innerHTML = '&#x2665; Following';
    btn.style.color = '#ef4444';
  } else {
    btn.innerHTML = '&#x2661; Follow';
    btn.style.color = '';
  }
}

export function closeArtistDetail(fromPopstate, toResults) {
  _closeDetail('artistDetail', fromPopstate, toResults);
}

// ── Album Detail ──
// "1 hr 1 min" / "41 min", the way the running time reads under an album title.
function _albumRuntime(ms) {
  const min = Math.round(ms / 60000);
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return `${m} min`;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

// "Album · 2001 · 14 songs, 1 hr 1 min". The runtime is left out unless every
// track carries one: the iTunes and podcast paths return duration_ms 0, and a
// sum over those would quietly understate the album by however much is missing.
function _albumMetaLine(album, tracks) {
  const year = album.year || (album.release_date || '').slice(0, 4);
  const kind = _albumKind(album) || 'Album';
  let line = [kind, year, `${tracks.length} song${tracks.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  if (tracks.length && tracks.every(t => t.duration_ms > 0)) {
    line += `, ${_albumRuntime(tracks.reduce((sum, t) => sum + t.duration_ms, 0))}`;
  }
  return line;
}

// The artist under an album's title opens that artist's page on top of the album
// (Back returns to it) when the provider gave an id, else searches the name.
function _paintAlbumArtist(album) {
  const el = $('#albumDetailArtist');
  el.textContent = '';
  if (!album.artist) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'album-artist-link';
  btn.textContent = album.artist;
  btn.title = `Open ${album.artist}`;
  btn.addEventListener('click', () => {
    const under = _covered[_covered.length - 1];
    if (album.artist_id && under && under.layer === 'artistDetail' && String(store.currentArtistId) === String(album.artist_id)) {
      _closeDetail('albumDetail');   // that artist's page is right under this album: go back to it
    } else if (album.artist_id) {
      loadArtistDetail(album.artist_id, _detail && _detail.source, { provider: album.provider, name: album.artist });
    } else {
      import('./router.js').then(m => m.searchFor(album.artist, 'artist'));
    }
  });
  el.appendChild(btn);
}

// The fields of an album the page and its Download use: a history entry holds plain data only.
function _plainAlbum(a) {
  const keep = ['type', 'id', 'name', 'artist', 'artist_id', 'image', 'url', 'provider', 'release_date', 'record_type', 'total_tracks'];
  return Object.fromEntries(keep.filter(k => ['string', 'number'].includes(typeof a[k])).map(k => [k, a[k]]));
}

export async function loadAlbumDetail(album, fromPage, inPlace) {
  return _openDetail('albumDetail', fromPage, () => {
    store.currentAlbum = album;
    return _loadAlbumTracks(album);
  }, { kind: 'album', album: _plainAlbum(album) }, inPlace);
}

async function _loadAlbumTracks(album) {
  const tracksEl = $('#albumTracks');
  removeTempoFilter('#albumTracks');
  tracksEl.innerHTML = Array(8).fill('<div class="skeleton skeleton-card"></div>').join('');
  setArt($('#albumDetailImg'), album.image);
  $('#albumDetailName').textContent = album.name || '';
  _paintAlbumArtist(album);
  $('#albumDetailCount').textContent = '';
  try {
    // album.provider comes from the search result (stamped by the backend) or is
    // inherited from the artist detail; omitted when unknown.
    const data = await apiJson(`/api/album/${album.id}/tracks${_providerQs(album.provider)}`);
    if (store.currentAlbum !== album) return;   // another album is on screen by now
    const tracks = (data.tracks || []).map(t => ({
      ...t, type: 'track',
      album: album.name || t.album || '',
      image: t.image || album.image || '',
    }));
    store.currentAlbumTracks = tracks;
    const cover = !album.image && (data.image || tracks.find(t => t.image)?.image);
    if (cover) setArt($('#albumDetailImg'), cover);
    $('#albumDetailCount').textContent = _albumMetaLine(album, tracks);
    // Album detail: numbered track list (position + duration) instead of a card
    // grid that repeats the album cover on every row. Drop the per-track artist
    // line when every track shares the album's artist (the common case).
    const albumArtist = (album.artist || '').toLowerCase();
    const hideArtist = tracks.every(t => (t.artist || '').toLowerCase() === albumArtist);
    const sink = { items: [], cards: [] };
    const listEl = renderSongRows(tracks, sink, { numbered: true, hideArtist });
    tracksEl.innerHTML = '';
    tracksEl.appendChild(listEl);
    checkLibrary(sink.items, tracksEl, sink.cards);
    _mountTempoFilter(tracks, '#albumTracks');
  } catch (e) {
    if (store.currentAlbum !== album) return;
    showErrorWithRetry(tracksEl, `Failed to load tracks: ${e.message}`, () => _loadAlbumTracks(album));
  }
}

export function closeAlbumDetail(fromPopstate, toResults) {
  _closeDetail('albumDetail', fromPopstate, toResults);
}

// ── Init ──
export function init() {
  // Tab switching
  // Bind ONLY the Spotify sub-tabs. The Library sub-tabs (#libraryTabs) reuse the
  // .sp-tab class but carry data-lib-tab, so an unqualified binding set
  // store.activeSpTab = undefined and then threw on .charAt(0) — i.e. every
  // Library sub-tab click raised a TypeError and cleared the Spotify sections.
  $$('.sp-tab[data-sp-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      if (tab.dataset.spTab === store.activeSpTab) return;
      $$('.sp-tab[data-sp-tab]').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      store.activeSpTab = tab.dataset.spTab;
      $$('.sp-section').forEach(s => s.style.display = 'none');
      $(`#sp${store.activeSpTab.charAt(0).toUpperCase() + store.activeSpTab.slice(1)}`).style.display = '';
      loadSpTab(store.activeSpTab);
    });
  });

  $('#backToPlaylists').addEventListener('click', () => closePlaylistDetail());

  $('#downloadPlaylist').addEventListener('click', () => {
    if (!store.currentPlaylistId) return;
    // Liked Songs and imported playlists have no id Spotify would recognise, so
    // the open.spotify.com fallback below must not be built for them — an import
    // carries its real source link in store.currentPlaylistUrl (which is empty
    // for a pasted list of track links, and that's fine: the job only needs
    // playlist_tracks).
    const synthetic = store.currentPlaylistId === 'liked' || String(store.currentPlaylistId).startsWith('import:');
    openModal({
      name: $('#plDetailName').textContent,
      artist: 'Playlist',
      image: store.currentPlaylistId === 'liked' ? '' : $('#plDetailImg').src,
      // Prefer the real playlist url — non-Spotify playlists (Deezer, YT Music)
      // would otherwise be sent as a bogus open.spotify.com link.
      url: store.currentPlaylistUrl || (synthetic ? '' : `https://open.spotify.com/playlist/${store.currentPlaylistId}`),
      type: 'playlist',
    });
  });

  $('#backToSearch').addEventListener('click', () => closeShowDetail());

  $('#downloadShow').addEventListener('click', () => {
    if (!store.currentShowEpisodes.length) return;
    openModal({
      name: $('#showDetailName').textContent,
      artist: $('#showDetailPublisher').textContent || 'Podcast',
      image: $('#showDetailImg').src,
      url: '',
      type: 'show',
    });
  });

  $('#subscribeShow').addEventListener('click', async () => {
    const btn = $('#subscribeShow');
    if (btn.disabled) return;
    try {
      await apiJson('/api/podcasts/subs', { method: 'POST', body: {
        show_name: $('#showDetailName').textContent,
        spotify_id: store.currentShowSpotifyId,
        image: $('#showDetailImg').src || '',
        feed_url: store.currentShowFeedUrl,
      }});
      btn.textContent = 'Subscribed';
      btn.disabled = true;
      btn.style.opacity = '0.5';
    } catch (e) { alert('Failed: ' + e.message); }
  });

  $('#backFromArtist').addEventListener('click', () => closeArtistDetail());
  initArtistTopPlay();

  // Album detail
  $('#backFromAlbum').addEventListener('click', () => closeAlbumDetail());
  $('#playAlbum').addEventListener('click', async () => {
    const tracks = store.currentAlbumTracks || [];
    if (!tracks.length) return;
    const { playTracks } = await import('./upnext.js');
    playTracks(tracks);
  });
  $('#shuffleAlbum').addEventListener('click', async () => {
    const tracks = store.currentAlbumTracks || [];
    if (!tracks.length) return;
    const { playTracks } = await import('./upnext.js');
    playTracks(_shuffled(tracks));
  });
  $('#queueAlbum').addEventListener('click', async () => {
    const tracks = store.currentAlbumTracks || [];
    if (!tracks.length) return;
    const mod = await getPlayerModule();
    mod.addToQueue(tracks);
  });
  $('#addAlbumToPlaylist').addEventListener('click', () => {
    addTracksToNavidromePlaylist(store.currentAlbumTracks || []);
  });
  $('#downloadAlbum').addEventListener('click', () => {
    if (!store.currentAlbum) return;
    openModal({ ...store.currentAlbum, type: 'album' });
  });

  // Note: #followArtist and #radioArtist buttons are created by radio.js init()
  // and their click handlers are attached there.

  // One tap used to POST a download for every release of the artist (39 for Daft
  // Punk) with no question asked, and errors came as a blocking alert(). Now it says
  // what it is about to do — count, kind, method — and asks first.
  let askingArtist = false;
  $('#downloadArtist').addEventListener('click', async () => {
    const all = store.currentArtistAlbums || [];
    if (!all.length) return;
    const artist = $('#artistDetailName').textContent;
    const { method, format } = downloadDefaults('artist', store.currentUser, store.appSettings);
    // The owned releases are not marked until the library check answers: tapped before
    // that, all of them counted as missing. A check that hangs is not waited for.
    if (method !== 'lidarr') {
      if (askingArtist) return;
      askingArtist = true;
      await Promise.race([_albumsChecked, new Promise(done => setTimeout(done, ALBUM_CHECK_WAIT))]);
      askingArtist = false;
      if (store.currentArtistAlbums !== all || $('#artistDetail').offsetParent === null) return;
    }
    const plan = planArtistDownload(all, { artist, method, format, splits: _splitsByKind(all) });
    if (!plan.lidarr && !plan.todo.length) { showToast(plan.message); return; }
    const ok = await showConfirmModal(plan.title, plan.message, { okLabel: plan.okLabel, danger: false });
    if (!ok || store.currentArtistAlbums !== all) return;
    const btn = $('#downloadArtist');
    btn.disabled = true; btn.textContent = 'Starting...';
    let queued = 0, failed = 0, lastError = '';
    try {
      if (plan.lidarr) {
        try {
          await apiJson('/api/download', { method: 'POST', body: {
            url: '', title: artist, method, format, type: 'artist',
          }});
          queued = 1;
        } catch (e) { failed = 1; lastError = e.message; }
      } else {
        for (const album of plan.todo) {
          const tracks = [];
          try {
            const data = await apiJson(`/api/album/${album.id}/tracks${_providerQs(album.provider || _artistDetailProvider)}`);
            (data.tracks || []).forEach(t => tracks.push({ name: t.name, artist: t.artist, album: t.album || album.name, image: t.image || album.image || '', url: t.url || '' }));
          } catch {}
          try {
            await apiJson('/api/download', { method: 'POST', body: {
              url: album.url || `https://www.deezer.com/album/${album.id}`,
              title: `${album.artist || artist} - ${album.name}`,
              method, format,
              type: 'album',
              playlist_tracks: tracks,
            }});
            queued++;
          } catch (e) { failed++; lastError = e.message; }
        }
      }
      if (queued) {
        showToast(plan.lidarr ? `Sent ${artist} to Lidarr` : `Queued ${queued} release${queued === 1 ? '' : 's'} for download${failed ? ` (${failed} failed)` : ''}`, !!failed);
        import('./downloads.js').then(m => m.openPanel());
      } else if (failed) {
        showToast('Download failed: ' + lastError, true);
      }
    } finally {
      btn.disabled = false; btn.textContent = 'Download All Albums';
    }
  });

  // Playlist play/queue all
  $('#playPlaylist').addEventListener('click', () => {
    const tracks = getPlaylistTracksForPlayer();
    if (tracks.length) {
      import('./upnext.js').then(m => m.playTracks(tracks));
    }
  });
  $('#shufflePlaylist').addEventListener('click', () => {
    const tracks = getPlaylistTracksForPlayer();
    if (!tracks.length) return;
    import('./upnext.js').then(m => m.playTracks(_shuffled(tracks)));
  });
  $('#queuePlaylist').addEventListener('click', () => {
    const tracks = getPlaylistTracksForPlayer();
    if (tracks.length) {
      getPlayerModule().then(m => m.addToQueue(tracks));
    }
  });
  $('#addPlaylistToPlaylist').addEventListener('click', () => {
    addTracksToNavidromePlaylist(getPlaylistTracksForPlayer());
  });
}

function getPlaylistTracksForPlayer() {
  const cards = $$('#playlistTracks .card');
  return cards.map(c => { try { return JSON.parse(c.dataset.item); } catch { return null; } }).filter(Boolean);
}
