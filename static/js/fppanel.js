// fppanel.js — the side panel of the full player on wide screens: Queue | Search | Library.
//
// The layout is decided elsewhere (fullplayer.js sets #fullPlayer[data-fp-layout] and fires
// `fplayout` on window); here it is only read. In `three` the queue is a column of its own
// and the tabs hold the finder alone; otherwise the queue is the first tab. It is one DOM
// for all of them, so nothing is ever re-parented and the search field keeps its focus.
// On a phone the panel does nothing at all: no rendering, no request.

import { store } from './store.js';
import { $, $$, trackLength, showToast, keyActivate } from './utils.js';
import { apiJson } from './api.js';
import { songKey } from './deskpool.js';
import { hydrateBpmByName, getDjData, energyBadgeFor, bpmBadgeFor } from './bpm.js';
import { makeKebabButton, buildActionsFor, playNext } from './contextmenu.js';
import { getPlayerModule, getPlayerEngine, playerModuleNow } from './player_active.js';
import { renderQueueInto, scrollToNowPlaying, dropModel, insertAt, addOutsidePlaylist, remoteDeviceName } from './queue.js';
import { loadLikes, getLikedTracks } from './likes.js';
import { linkIn, sharedSong, openShared, recentShared } from './fpimport.js';

const PAGE = 50;              // rows drawn (and tracks asked for) at a time
const TYPE_DELAY_MS = 250;
const CHANGE_DELAY_MS = 800;  // several playlist writes in a row are one reload
const LIST_TTL_MS = 60000;
const LOCK_MS = 1000;         // a double tap adds once; a second tap later is meant
const REMOTE_MAX = 200;       // the controlled device takes no more in one command
const TABS = ['queue', 'search', 'library'];

let _tab = 'queue';           // the tab in the layouts where the queue is one of them
let _finderTab = 'search';    // the finder's own tab, kept for the page's life
let _source = 'library';      // what the search looks in: library | online | playlists
let _lastLayout = null;
let _typeTimer = null, _changeTimer = null;
let _drag = null;             // the finder row being dragged (a track)

const layout = () => $('#fullPlayer')?.dataset.fpLayout || (window.innerWidth > 640 ? 'tabs' : 'phone');
const isThree = () => layout() === 'three';
const active = () => store.fullPlayerOpen && layout() !== 'phone';
const shownFinder = () => (isThree() ? _finderTab : (_tab === 'queue' ? null : _tab));
const paneShown = (pane) => active() && shownFinder() === pane.tab;

// ── Tabs ────────────────────────────────────────────────────────────────────
function _paintTabs() {
  const three = isThree();
  const current = three ? _finderTab : _tab;
  const queue = $('#fppQueue');
  const wasHidden = queue.hidden;
  $('#fpQueueSide').dataset.tab = current;
  for (const btn of $$('#fppTabs [role="tab"]')) {
    const on = btn.dataset.tab === current;
    btn.hidden = three && btn.dataset.tab === 'queue';
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.tabIndex = on ? 0 : -1;
  }
  queue.hidden = !three && _tab !== 'queue';
  queue.setAttribute('role', three ? 'region' : 'tabpanel');
  $('#fppSearch').hidden = current !== 'search';
  $('#fppLibrary').hidden = current !== 'library';
  // Places are measured, so a list that was hidden has to be scrolled once it is shown.
  if (wasHidden && !queue.hidden) scrollToNowPlaying($('#fpQueueList'));
  if (active() && current !== 'queue') _paneShown(current === 'search' ? searchPane : libraryPane);
}

export function showTab(tab) {
  if (!TABS.includes(tab)) return;
  if (tab !== 'queue') _finderTab = tab;
  if (!isThree()) _tab = tab;
  _paintTabs();
}

function _onTabKey(e) {
  const tabs = $$('#fppTabs [role="tab"]').filter((b) => !b.hidden);
  const at = tabs.indexOf(e.target);
  const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (at < 0 || to === undefined || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  e.stopPropagation();   // the arrows would seek
  const btn = tabs[(to + tabs.length) % tabs.length];
  showTab(btn.dataset.tab);
  btn.focus();
}

function _onLayout() {
  const from = _lastLayout;
  _lastLayout = layout();
  if (from === _lastLayout) return;
  // Leaving three columns with the cursor in the finder: stay where the user is working.
  if (from === 'three' && _lastLayout !== 'phone' && $(`#fpp${_finderTab === 'search' ? 'Search' : 'Library'}`).contains(document.activeElement)) _tab = _finderTab;
  if (_lastLayout !== 'three') _cancelDrag();
  _paintTabs();
  if (!active() || (from !== 'phone' && from !== null)) return;
  renderQueueInto($('#fpQueueList'));   // nobody fills it while the window is narrow
  import('./recommendations.js').then((m) => { if (m.hasRecs()) m.appendRecsToQueue(); });
  scrollToNowPlaying($('#fpQueueList'));
}

// ── Adding ──────────────────────────────────────────────────────────────────
// Always copies: the shuffle order knows rows by object, so one object queued twice would
// count as a single track.
const copyOf = (item) => ({ ...item });

/** Run `fn` unless this button was pressed a moment ago or its last run is not over. */
function _onPress(btn, fn) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (btn.classList.contains('fpp-done')) return;
    btn.classList.add('fpp-done');
    const lock = new Promise((r) => setTimeout(r, LOCK_MS));
    Promise.allSettled([fn(), lock]).then(() => btn.classList.remove('fpp-done'));
  });
}

async function _next(item) {
  await playNext([copyOf(item)]);
  // Smart Queue goes by score, not by place: tell it this one was asked for.
  if (store.remoteTarget || store.castDevice || store.shuffleEnabled || getPlayerEngine() !== 'dj') return;
  if ((localStorage.getItem('ms_dj_smart_queue') || 'off') === 'off') return;
  const engine = playerModuleNow();
  const at = store.playerIndex + 1;   // where playNext has just put it
  const row = store.playerQueue[at];
  if (!engine || !engine.deskSetNext || !row || songKey(row) !== songKey(item)) return;
  engine.deskSetNext(at);
  const next = engine.getRemoteState().next;
  if (!next || songKey(next) !== songKey(row)) showToast('Added after this track. Smart Queue decides what plays next');
}

function _add(items) {
  if (!items.length) return showToast('Nothing to add');
  if (store.remoteTarget && items.length > REMOTE_MAX) {
    return showToast(`${items.length} tracks is too many: ${remoteDeviceName()} takes ${REMOTE_MAX} at a time`);
  }
  return getPlayerModule().then((m) => m.addToQueue(items.map(copyOf)));   // it shows the toast
}

// By collection, not by button: the list may be redrawn while its tracks are loading.
const _adding = new Set();

/** Queue a whole collection. Loading it takes a while, so what was true at the press is
 *  kept: one run at a time, and the tracks go to the device it was pressed for. */
/** Why the controlled device cannot take a whole collection, or ''. Its addToQueue writes
 *  every row into the named playlist it plays (temp queues are fine). */
function _remoteRefusal() {
  const there = store.remoteTarget && store.remoteQueue?.playlist_mode;
  if (!there?.id || /^__(upnext|radio)_/.test(there.name || '')) return '';
  return `${remoteDeviceName()} is playing ${there.name || 'a playlist'}: these tracks would be written into it`;
}

async function _addAll(coll) {
  if (_adding.has(coll.key)) return showToast(`Still loading ${coll.name}`);
  const target = store.remoteTarget;
  if (_remoteRefusal()) return showToast(_remoteRefusal());
  _adding.add(coll.key);
  const slow = setTimeout(() => showToast(`Loading ${coll.name}…`), 400);
  try {
    const tracks = await coll.load();
    if (store.remoteTarget !== target) return showToast('Nothing added: you switched to another device');
    if (_remoteRefusal()) return showToast(_remoteRefusal());   // it may have started one meanwhile
    // Into a named playlist's queue only: addToQueue would write them all into that
    // playlist, and when it is this very one, double it.
    const rows = tracks.map(copyOf);
    if (rows.length && addOutsidePlaylist(rows)) return showToast(`Added ${_count(rows.length)} to the queue`);
    return await _add(tracks);
  } catch {
    return showToast('Could not load the tracks');
  } finally {
    clearTimeout(slow);
    _adding.delete(coll.key);
  }
}

// ── Rows ────────────────────────────────────────────────────────────────────
function _el(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function _button(className, text, label) {
  const b = _el('button', className, text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  return b;
}

function _art(src) {
  if (!src) return _el('span', 'fpp-art');
  const img = _el('img', 'fpp-art');
  img.alt = '';
  img.loading = 'lazy';
  img.draggable = false;
  img.addEventListener('error', () => img.replaceWith(_el('span', 'fpp-art')));
  img.src = src;
  return img;
}

function _info(title, sub) {
  const info = _el('div', 'fpp-info');
  const line = _el('div', 'fpp-line');
  line.append(_el('span', 'fpp-artist', sub));
  info.append(_el('div', 'fpp-title', title), line);
  return info;
}

function _menuInfo(item) {
  const row = copyOf(item);
  const actions = buildActionsFor(row, 'track');
  const next = actions.find((a) => a.label === 'Play next');
  if (next) next.onClick = () => _next(item);
  return { item: row, actions, title: item.name };
}

function _trackRow(item) {
  const row = _el('div', 'fpp-row');
  row._track = item;
  row.draggable = true;
  const grip = _el('span', 'fpp-grip', '\u2630');
  grip.title = 'Drag into the queue';
  const info = _info(item.name || '', item.artist || '');
  const next = _button('fpp-btn fpp-next', 'Next', `Play ${item.name} next`);
  const add = _button('fpp-btn fpp-add', '+', `Add ${item.name} to the queue`);
  const kebab = makeKebabButton(() => _menuInfo(item), { label: `More actions for ${item.name}` });
  _onPress(next, () => _next(item));
  _onPress(add, () => _add([item]));
  // Meter, tempo and length share the artist's line, so the title keeps the whole width.
  info.lastChild.append(_el('span', 'track-len', trackLength(item)));
  row.append(grip, _art(item.image), info, next, add, kebab);
  // Nothing in the panel stops the music by a stray tap: the row only opens its menu.
  row.addEventListener('click', (e) => { if (!e.target.closest('button')) { e.stopPropagation(); kebab.click(); } });
  keyActivate(info.firstChild);
  return row;
}

function _paintBadges(row) {
  const { name, artist } = row._track;
  const before = row.querySelector('.track-len');
  if (!row.querySelector('.energy-badge')) { const e = energyBadgeFor(name, artist); if (e) before.before(e); }
  if (!row.querySelector('.bpm-badge')) { const b = bpmBadgeFor(name, artist); if (b) before.before(b); }
}

/** A row that opens a collection {name, sub, image, load, addable, key}. */
function _collectionRow(pane, c) {
  const row = _el('div', 'fpp-row fpp-coll');
  const info = _info(c.name, c.sub || '');
  row.append(_art(c.image), info);
  if (c.icon) row.firstChild.replaceWith(_el('span', 'fpp-art fpp-icon', c.icon));
  if (c.addable) {
    const all = _button('fpp-btn', 'Add all', `Add all tracks of ${c.name} to the queue`);
    _onPress(all, () => _addAll(c));
    row.append(all);
  }
  row.addEventListener('click', (e) => { if (!e.target.closest('button')) _open(pane, c); });
  keyActivate(info.firstChild);
  return row;
}

// ── A pane: one scrolling list with an optional header ──────────────────────
// `gen` drops answers that arrive after the pane moved on to something else.
const _pane = (tab, list, sub) => ({ tab, listId: list, subId: sub, gen: 0, items: [], shown: 0, more: null,
  loading: false, failed: false, unasked: false, coll: null, sig: '', at: 0, dirty: false, homeScroll: 0 });
const searchPane = _pane('search', '#fppSearchList', '#fppSearchSub');
const libraryPane = _pane('library', '#fppLibraryList', '#fppLibrarySub');

function _message(pane, text) {
  Object.assign(pane, { items: [], shown: 0, more: null, sig: '', loading: false, failed: false });
  $(pane.listId).replaceChildren(_el('p', 'fpp-empty', text));
}

function _drawPage(pane, count = PAGE) {
  const rows = [];
  for (const it of pane.items.slice(pane.shown, pane.shown + count)) {
    const row = it.load ? _collectionRow(pane, it) : _trackRow(it);
    if (row._track) { _paintBadges(row); rows.push(row); }
    $(pane.listId).append(row);
  }
  pane.shown = Math.min(pane.items.length, pane.shown + count);
  const unknown = rows.filter((r) => !getDjData(r._track.name, r._track.artist));
  if (unknown.length) hydrateBpmByName(unknown.map((r) => r._track)).then(() => unknown.forEach(_paintBadges));
}

/** Replace the list. `more()` resolves to the next items, or to null when there are none.
 *  With `keep` the scroll position and the number of rows drawn stay as they were. */
function _fill(pane, items, { more = null, empty = 'Nothing here', keep = false } = {}) {
  const sig = JSON.stringify(items.map((i) => [i.key || i.id, i.name, i.artist, i.sub]));
  pane.at = Date.now();
  if (keep && sig === pane.sig) return;
  const el = $(pane.listId);
  const top = keep ? el.scrollTop : 0, count = keep ? Math.max(PAGE, pane.shown) : PAGE;
  if (!items.length && !more) { _message(pane, empty); return; }
  el.replaceChildren();
  Object.assign(pane, { items: items.slice(), shown: 0, more, sig, loading: false, failed: false });
  _drawPage(pane, count);
  el.scrollTop = top;
  _grow(pane);
}

/** A page that failed is not the end of the list: say so and let the user ask again. */
function _retryRow(pane) {
  const b = _button('fpp-btn fpp-retry', 'Could not load more. Try again', 'Load more tracks');
  b.addEventListener('click', () => { b.remove(); pane.failed = false; _grow(pane); });
  $(pane.listId).append(b);
}

async function _grow(pane) {
  const el = $(pane.listId);
  while (el.clientHeight && el.scrollTop + el.clientHeight > el.scrollHeight - 400) {
    if (pane.shown < pane.items.length) { _drawPage(pane); continue; }
    if (!pane.more || pane.loading || pane.failed) return;
    const more = pane.more;
    pane.loading = true;
    let batch = null, failed = false;
    try { batch = await more(); } catch { failed = true; }
    if (pane.more !== more) return;   // another list is shown by now
    pane.loading = false;
    if (failed) { pane.failed = true; _retryRow(pane); return; }
    if (!batch) { pane.more = null; return; }
    pane.items.push(...batch);
  }
}

/** Load into a pane; an answer that comes too late is dropped. */
async function _load(pane, work, { quiet = false, failed = 'Could not load' } = {}) {
  const gen = ++pane.gen;
  pane.dirty = false;
  if (!quiet) _message(pane, 'Loading…');
  try {
    const got = await work();
    if (gen === pane.gen) _fill(pane, got.items, { ...got, keep: quiet });
  } catch {
    if (gen === pane.gen && !quiet) _message(pane, failed);
  }
}

// ── Where the tracks come from ──────────────────────────────────────────────
/** The caller's own tracks, a page at a time; an empty query lists them all. */
async function _ownTracks(q) {
  const page = (offset) => apiJson(`/api/library/tracks?q=${encodeURIComponent(q)}&offset=${offset}&limit=${PAGE}`);
  const first = await page(0);
  let next = first.next_offset;
  const seen = new Set(first.tracks.map((t) => t.id));
  return {
    items: first.tracks, total: first.total,
    more: next == null ? null : async () => {
      if (next == null) return null;
      const d = await page(next);
      next = d.next_offset;
      return d.tracks.filter((t) => !seen.has(t.id) && seen.add(t.id));   // the list may have grown meanwhile
    },
  };
}

const _count = (n) => `${n} track${n === 1 ? '' : 's'}`;

async function _playlists() {
  const d = await apiJson('/api/library/playlists');
  return (d.playlists || []).filter((p) => !/^__(upnext|radio)_/.test(p.name || '')).map((p) => ({
    key: `pl:${p.id}`, name: p.name, image: p.image, addable: true,
    sub: Number.isInteger(p.songCount) ? _count(p.songCount) : '',
    load: async () => (await apiJson(`/api/library/playlist/${encodeURIComponent(p.id)}`)).tracks || [],
  }));
}

function _open(pane, coll) {
  pane.homeScroll = $(pane.listId).scrollTop;
  pane.coll = coll;
  _loadCollection(pane);
}

function _loadCollection(pane, quiet = false) {
  const coll = pane.coll;
  if (!quiet) _paintSub(pane);
  return _load(pane, async () => {
    if (coll.source) return coll.source();
    return { items: await coll.load(), empty: 'No tracks here yet' };
  }, { quiet });
}

function _paintSub(pane) {
  const sub = $(pane.subId), coll = pane.coll;
  sub.hidden = !coll;
  sub.replaceChildren();
  if (!coll) return;
  const back = _button('fpp-back', '\u2190', 'Back');
  back.addEventListener('click', () => _home(pane));
  const name = _el('div', 'fpp-sub-name', coll.name);
  if (coll.note !== undefined) name.append(_el('div', 'fpp-sub-note', coll.sub));
  sub.append(back, name);
  if (!coll.addable) return;
  const all = _button('fpp-btn', 'Add all', `Add all tracks of ${coll.name} to the queue`);
  _onPress(all, () => _addAll(coll));
  sub.append(all);
}

async function _home(pane) {
  const top = pane.homeScroll;
  const hadFocus = $(pane.subId).contains(document.activeElement);
  pane.coll = null;
  _paintSub(pane);
  if (hadFocus) $(pane.tab === 'search' ? '#fppInput' : '#fppTabLibrary').focus();
  await (pane === searchPane ? _search() : _libraryHome());
  if (!pane.coll) $(pane.listId).scrollTop = top;
}

/** Playlists imported on the Library page and kept there. */
async function _savedImports() {
  const d = await apiJson('/api/import/saved').catch(() => ({}));
  return (d.playlists || []).map((p) => ({
    key: `saved:${p.id}`, name: p.name, image: p.image, addable: true, sub: 'Imported',
    load: async () => ((await apiJson(`/api/import/saved/${encodeURIComponent(p.id)}`)).tracks || []).map((t) => ({ ...t, type: 'track' })),
  }));
}

function _libraryHome(quiet = false) {
  return _load(libraryPane, async () => {
    const [liked, lists, saved] = await Promise.all([loadLikes(), _playlists(), _savedImports()]);
    return { items: [
      { key: 'liked', name: 'Liked Songs', icon: '\u2665', sub: _count(liked.length), addable: true,
        load: async () => { await loadLikes(); return getLikedTracks(); } },
      { key: 'own', name: 'Downloaded tracks', icon: '\u2193', sub: 'Newest first', load: () => {}, source: async () => ({ ...await _ownTracks(''), empty: 'No downloaded tracks yet' }) },
      ...recentShared(), ...lists, ...saved,
    ] };
  }, { quiet });
}

// ── Search ──────────────────────────────────────────────────────────────────
const _query = () => $('#fppInput').value.trim();
const HINTS = { library: 'Type to search your library, or paste a Spotify playlist link', online: 'Type a name and press Enter, or paste a Spotify playlist link', playlists: 'No playlists yet' };

/** `go`: Enter or a chip was pressed. Online is asked only then, never while typing. */
function _search({ go = true, quiet = false } = {}) {
  _stopTyping();
  const pane = searchPane, q = _query();
  pane.unasked = false;
  if (pane.coll) { pane.coll = null; _paintSub(pane); }
  const link = linkIn(q);
  if (link) return _openLink(q, link);
  if (_source === 'playlists') {
    const has = q.toLowerCase();
    return _load(pane, async () => ({
      items: (await _playlistsOnce()).filter((p) => p.name.toLowerCase().includes(has)),
      empty: q ? `No playlist named "${q}"` : HINTS.playlists,
    }), { quiet });
  }
  if (!q || (_source === 'online' && !go)) {
    pane.gen++;
    _message(pane, q ? 'Press Enter to search online' : HINTS[_source]);
    return undefined;
  }
  if (_source === 'library') {
    return _load(pane, async () => ({ ...await _ownTracks(q), empty: `Nothing in your library for "${q}"` }), { quiet, failed: 'Your library does not answer' });
  }
  return _load(pane, async () => {
    const d = await apiJson(`/api/search?q=${encodeURIComponent(q)}&type=track&limit=${PAGE}`);
    return { items: (d.results || []).map((t) => ({ ...t, type: t.type || 'track' })), empty: `Nothing found for "${q}"` };
  }, { failed: 'Search failed' });
}

/** The rest of a long shared playlist came (or did not): show it where it is open. */
function _sharedChanged(coll) {
  if (_drag || document.querySelector('.ctx-menu')) { setTimeout(_sharedChanged, CHANGE_DELAY_MS, coll); return; }
  for (const pane of [searchPane, libraryPane]) {
    if (pane.coll !== coll) continue;
    const note = $(pane.subId).querySelector('.fpp-sub-note');
    if (note) note.textContent = coll.sub;
    _loadCollection(pane, true);
  }
  if (libraryPane.coll) return;
  libraryPane.dirty = true;
  if (libraryPane.gen && paneShown(libraryPane)) _libraryHome(true);
}

async function _openLink(q, { song }) {
  const pane = searchPane;
  if (song) {
    if (song.source === 'youtube') { pane.gen++; _message(pane, 'A YouTube link cannot be searched. Type the name of the song'); return; }
    await _load(pane, async () => { const t = await sharedSong(q); return { items: t ? [t] : [], empty: 'That link could not be read. Type the name of the song' }; });
    return;
  }
  const gen = ++pane.gen;
  pane.dirty = false;
  _message(pane, 'Opening the playlist\u2026');
  try {
    const coll = await openShared(q, _sharedChanged);
    if (gen !== pane.gen) return;
    $('#fppInput').value = '';   // Back leads to an empty search, not into the link again
    _open(pane, coll);
    libraryPane.dirty = true;    // it is listed there from now on
  } catch (e) {
    if (gen === pane.gen) _message(pane, e.message || 'That playlist could not be opened');
  }
}

// Filtering by name asks for the list once, not once per letter.
let _plList = null, _plAt = 0;
async function _playlistsOnce() {
  if (!_plList || Date.now() - _plAt > LIST_TTL_MS) {
    _plAt = Date.now();
    _plList = _playlists().catch((e) => { _plList = null; throw e; });
  }
  return _plList;
}

function _setSource(source) {
  _source = source;
  for (const c of $$('#fppChips .fpp-chip')) c.setAttribute('aria-pressed', c.dataset.src === source ? 'true' : 'false');
  _search();
}

function _stopTyping() { clearTimeout(_typeTimer); _typeTimer = null; }

function _onInput() {
  _stopTyping();
  searchPane.gen++;   // whatever is on its way answers an older text
  if (!linkIn(_query()) && (_source !== 'library' || !_query())) { _search({ go: false }); return; }
  _typeTimer = setTimeout(() => _search({ go: false }), TYPE_DELAY_MS);
}

function _onInputKey(e) {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); _search(); return; }
  // First Escape clears, the second leaves the field; neither reaches the router, which
  // would close the player. An open ⋯ menu closes itself first.
  if (e.key !== 'Escape' || document.querySelector('.ctx-menu')) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.target.value) { e.target.value = ''; _onInput(); } else e.target.blur();
}

/** `/` belongs to this search while the wide player is the topmost thing on screen. */
function _onSlash(e) {
  if (e.key !== '/' || e.ctrlKey || e.altKey || e.metaKey || !active()) return;
  // A field of the page underneath may still hold the focus; nobody is typing into that one.
  const field = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (field && !field.closest('main')) return;
  if (store.deskOpen || store.partyOpen || store.modalItem || store.queuePanelOpen || store.fpQueuePanelOpen || window.__djPanelOpen
      || store.dialogStack?.length || document.querySelector('.ctx-menu')) return;
  e.preventDefault();
  e.stopPropagation();
  showTab('search');
  $('#fppInput').focus();
}

// ── Keeping up with changes ─────────────────────────────────────────────────
function _reload(pane) {
  if (_drag || document.querySelector('.ctx-menu')) { _changed(); return; }
  // Far down a paged list: a reload would throw away the pages already read.
  if (pane.coll && pane.coll.source && pane.shown > PAGE) return;
  if (pane.coll) _loadCollection(pane, true);
  else if (pane === libraryPane) _libraryHome(true);
  else if (_source === 'playlists') _search({ quiet: true });
}

function _paneShown(pane) {
  if (pane === libraryPane && !pane.gen) _libraryHome();
  else if (pane === searchPane && (!pane.gen || pane.unasked)) _search({ go: false });
  else {
    if (pane.dirty || (pane.items.length && Date.now() - pane.at > LIST_TTL_MS)) _reload(pane);
    _grow(pane);
  }
}

function _changed() {
  _plList = null;
  searchPane.dirty = libraryPane.dirty = true;
  clearTimeout(_changeTimer);
  _changeTimer = setTimeout(() => {
    for (const pane of [searchPane, libraryPane]) if (pane.gen && paneShown(pane)) _reload(pane);
  }, CHANGE_DELAY_MS);
}

// ── Dragging a row into the queue column (three columns only) ───────────────
/** The place in the drawn order a pointer at height `y` asks for. */
function _placeAt(y) {
  for (const row of $$('#fpQueueList [data-qp]')) {
    const r = row.getBoundingClientRect();
    if (y < r.top + r.height / 2) return +row.dataset.qp;
  }
  return dropModel().len;
}

function _unmark() { $$('#fpQueueList .fpp-drop, #fpQueueList .fpp-drop-after').forEach((r) => r.classList.remove('fpp-drop', 'fpp-drop-after')); }

// The line shows where the row will really land: never above the playing track.
function _mark(y) {
  _unmark();
  const { len, cur } = dropModel();
  const at = Math.max(cur + 1, Math.min(_placeAt(y), len));
  const row = $(`#fpQueueList [data-qp="${at < len ? at : len - 1}"]`);
  if (row) row.classList.add(at < len ? 'fpp-drop' : 'fpp-drop-after');
}

function _drop(item, y) {
  // Asked again from the rows on screen now: the queue may have been redrawn meanwhile.
  const { len, cur } = dropModel();
  const at = Math.max(cur + 1, Math.min(_placeAt(y), len));
  if (!len || cur < 0) { _add([item]); return; }
  if (store.remoteTarget) {
    if (at === cur + 1) _next(item);
    else showToast(`On ${remoteDeviceName()} a track can only be dropped right after the playing one`);
    return;
  }
  if (at === cur + 1) { _next(item); return; }
  if (insertAt([copyOf(item)], at) >= 0) showToast('Added to the queue');
}

let _touch = null;            // a drag by finger or pen: { ghost, scroller, stop }
function _cancelDrag() {
  _drag = null;
  _unmark();
  if (_touch) { _touch.stop(); _touch = null; }
}

const _overQueue = (x, y) => {
  const r = $('#fppQueue').getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
};

function _onGrip(e) {
  const grip = e.target.closest?.('.fpp-grip');
  if (!grip || e.pointerType === 'mouse' || !isThree() || _touch) return;   // a mouse drags natively
  e.preventDefault();
  const item = grip.closest('.fpp-row')._track;
  const ghost = _el('div', 'fpp-ghost', item.name);
  let x = e.clientX, y = e.clientY;
  const paint = () => {
    ghost.style.transform = `translate(${x + 12}px, ${y - 20}px)`;
    if (_overQueue(x, y)) _mark(y); else _unmark();
  };
  const move = (ev) => { if (ev.pointerId === e.pointerId) { x = ev.clientX; y = ev.clientY; paint(); } };
  const up = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    _cancelDrag();
    if (ev.type === 'pointerup' && _overQueue(ev.clientX, ev.clientY)) _drop(item, ev.clientY);
  };
  // On the window: the list may be redrawn, and the grip with it, before the finger lifts.
  const events = [['pointermove', move], ['pointerup', up], ['pointercancel', up]];
  events.forEach(([type, fn]) => window.addEventListener(type, fn));
  const scroller = setInterval(() => {
    const el = $('#fpQueueList'), r = el.getBoundingClientRect();
    if (!_overQueue(x, y)) return;
    if (y < r.top + 48) el.scrollTop -= 10; else if (y > r.bottom - 48) el.scrollTop += 10; else return;
    _mark(y);
  }, 30);
  _drag = item;
  _touch = { stop() {
    clearInterval(scroller);
    ghost.remove();
    events.forEach(([type, fn]) => window.removeEventListener(type, fn));
  } };
  document.body.append(ghost);
  paint();
}

function _initDrag() {
  const side = $('#fpQueueSide'), queue = $('#fppQueue');
  side.addEventListener('pointerdown', _onGrip);
  side.addEventListener('dragstart', (e) => {
    const row = e.target.closest?.('.fpp-row');
    if (!row) return;
    if (!row._track || !isThree() || _touch) { e.preventDefault(); return; }
    _drag = row._track;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('text/plain', `${_drag.artist || ''} - ${_drag.name || ''}`);
  });
  // On the document: a row redrawn during its own drag gets no dragend of its own.
  document.addEventListener('dragend', () => { if (_drag && !_touch) _cancelDrag(); });
  queue.addEventListener('dragover', (e) => {
    if (!_drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    _mark(e.clientY);
  });
  queue.addEventListener('dragleave', (e) => { if (_drag && !queue.contains(e.relatedTarget)) _unmark(); });
  queue.addEventListener('drop', (e) => {
    if (!_drag) return;
    e.preventDefault();
    const item = _drag;
    _cancelDrag();
    _drop(item, e.clientY);
  });
}

// ── What fullplayer.js calls ────────────────────────────────────────────────
export function init() {
  if (!$('#fppTabs')) return;
  for (const b of $$('#fppTabs [role="tab"]')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('#fppTabs').addEventListener('keydown', _onTabKey);
  for (const c of $$('#fppChips .fpp-chip')) c.addEventListener('click', () => _setSource(c.dataset.src));
  $('#fppInput').addEventListener('input', _onInput);
  $('#fppInput').addEventListener('keydown', _onInputKey);
  for (const pane of [searchPane, libraryPane]) $(pane.listId).addEventListener('scroll', () => _grow(pane), { passive: true });
  window.addEventListener('keydown', _onSlash, true);
  window.addEventListener('fplayout', _onLayout);
  window.addEventListener('librarychange', _changed);
  window.addEventListener('likeschange', _changed);
  _initDrag();
  _paintTabs();
}

/** The player opened: the queue first, at the playing track. */
export function onOpen() {
  _lastLayout = layout();
  if (_lastLayout === 'phone') return;
  _tab = 'queue';
  _paintTabs();
  scrollToNowPlaying($('#fpQueueList'));
}

export function onClose() {
  if (_typeTimer) searchPane.unasked = true;   // the list is not of the text in the field
  _stopTyping();
  _cancelDrag();
}
