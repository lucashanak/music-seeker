// contextmenu.js — Universal right-click / long-press menu
//
// Usage:
//   import { attachContextMenu } from './contextmenu.js';
//   attachContextMenu(rootEl, {
//     getItem: (targetEl) => ({ item: {...}, type: 'track', context: {...} }) | null
//   });
//
// The getItem callback receives the deepest element with `data-ctx-item` (or a
// fallback selector). Returning null cancels the menu.

import { menuActions as offlineActions } from './offline.js';
import { $, esc, showToast, showPlaylistPicker, historySettled } from './utils.js';
import { singleAddMessage, batchAddMessage } from './pladdmsg.js';
import { apiJson } from './api.js';
import { openModal } from './downloads.js';
import { store } from './store.js';
import { linkTarget } from './searchlinks.js';
import { getPlayerModule, playerModuleNow } from './player_active.js';
import { isLiked, toggleLike } from './likes.js';
import { icon } from './icons.js';
import { cueAvailable, previewFromUi } from './cuemini.js';
import { shouldAsk, askReplace } from './partylock.js';
import { dropCached } from './prefetch.js';
import { forgetBpm } from './bpm.js';
import { castState } from './cast.js';

const LONG_PRESS_MS = 480;
const MOVE_THRESHOLD = 10; // px
const SUPPRESS_MS = 600;

let _menuEl = null;
let _onDocClick = null;
let _suppressClickUntil = 0;
let _suppressTarget = null;

// Click suppression flag exported so card handlers can skip click after a long-press.
// Scoped: only suppresses on the element where the long-press fired.
export function wasLongPress(targetEl) {
  if (Date.now() >= _suppressClickUntil) return false;
  if (!_suppressTarget || !targetEl) return Date.now() < _suppressClickUntil;
  return _suppressTarget === targetEl || _suppressTarget.contains(targetEl) || targetEl.contains(_suppressTarget);
}

// Scrolling the page closes the menu; scrolling a menu taller than the screen must not.
function _onScrollOrMove(e) {
  if (_menuEl && e.target instanceof Node && _menuEl.contains(e.target)) return;
  hideContextMenu();
}

// ── Public: show menu at coords with arbitrary actions ──
let _menuOpener = null;

// Decide BEFORE opening: the editor must not open only to say "not in your library".
async function openClipCutter(it, opener) {
  let m;
  try { m = await import('./mixcut.js'); } catch { showToast('Could not open the clip cutter', true); return; }
  // Names reach the menu entity-encoded; the editor decodes them the same way.
  const q = new URLSearchParams({ name: m.decodeEntities(it.name), artist: m.decodeEntities(it.artist || '') });
  let info;
  try {
    info = await apiJson(`/api/clips/source?${q}`);
  } catch (e) {
    showToast((e && e.message) || 'Could not open the clip cutter', true);
    return;
  }
  try { await m.openCutter({ ...it, resolved: info }, opener); } catch { showToast('Could not open the clip cutter', true); }
}

export function showContextMenu(x, y, actions, opts = {}) {
  const a = document.activeElement;
  _menuOpener = a && a !== document.body ? a : null;
  hideContextMenu();
  if (!actions || !actions.length) return;
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  if (opts.title) {
    const h = document.createElement('div');
    h.className = 'ctx-menu-title';
    h.textContent = opts.title;
    menu.appendChild(h);
  }
  actions.forEach(a => {
    if (a.divider) {
      const d = document.createElement('div');
      d.className = 'ctx-menu-divider';
      menu.appendChild(d);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-menu-item' + (a.danger ? ' ctx-menu-danger' : '') + (a.disabled ? ' ctx-menu-disabled' : '');
    btn.disabled = !!a.disabled;
    btn.innerHTML = `<span class="ctx-menu-icon">${a.icon || ''}</span><span class="ctx-menu-label">${esc(a.label || '')}</span>`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideContextMenu();
      try { a.onClick && a.onClick(); } catch (err) { console.error(err); showToast('Action failed'); }
    });
    menu.appendChild(btn);
  });
  document.body.appendChild(menu);

  // Position with viewport clamping
  const vw = window.innerWidth, vh = window.innerHeight;
  // offset*, not getBoundingClientRect: the opening animation starts at scale(.96).
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let px = Math.min(x, vw - w - 8);
  let py = Math.min(y, vh - h - 8);
  if (px < 8) px = 8;
  if (py < 8) py = 8;
  menu.style.left = px + 'px';
  menu.style.top = py + 'px';
  _menuEl = menu;

  _onDocClick = (e) => {
    if (!_menuEl) return;
    if (e.target === _menuEl || _menuEl.contains(e.target)) return;
    hideContextMenu();
  };
  // Listen on capture so we close before underlying click fires
  setTimeout(() => {
    document.addEventListener('click', _onDocClick, true);
    document.addEventListener('contextmenu', _onDocClick, true);
    document.addEventListener('scroll', _onScrollOrMove, true);
    document.addEventListener('wheel', _onScrollOrMove, true);
    document.addEventListener('touchmove', _onScrollOrMove, { capture: true, passive: true });
    window.addEventListener('resize', hideContextMenu);
    document.addEventListener('keydown', _onEsc);
  }, 0);
}

function _onEsc(e) { if (e.key === 'Escape') hideContextMenu(); }

export function hideContextMenu() {
  if (_menuEl) {
    _menuEl.remove();
    _menuEl = null;
  }
  if (_onDocClick) {
    document.removeEventListener('click', _onDocClick, true);
    document.removeEventListener('contextmenu', _onDocClick, true);
    document.removeEventListener('scroll', _onScrollOrMove, true);
    document.removeEventListener('wheel', _onScrollOrMove, true);
    document.removeEventListener('touchmove', _onScrollOrMove, { capture: true });
    window.removeEventListener('resize', hideContextMenu);
    document.removeEventListener('keydown', _onEsc);
    _onDocClick = null;
  }
}

// ── Attach: per-container right-click + long-press ──
//
// opts.getItem(targetEl, event) → { item, type, context } | null
// opts.selector — CSS selector for clickable items (default looks for data-ctx-item)
export function attachContextMenu(rootEl, opts) {
  if (!rootEl || rootEl.__ctxAttached) return;
  rootEl.__ctxAttached = true;
  const selector = opts.selector || '[data-ctx-item]';

  const _resolveAndShow = (coords, targetEl, srcEvent) => {
    if (!targetEl || !rootEl.contains(targetEl)) return;
    const info = opts.getItem ? opts.getItem(targetEl, srcEvent) : null;
    if (!info) return;
    // Allow consumers to pass a custom action list directly
    const actions = info.actions || (info.item ? buildActionsFor(info.item, info.type || 'track', info.context || {}) : null);
    if (!actions || !actions.length) return;
    const title = info.title || (info.item && info.item.name) || '';
    showContextMenu(coords.x, coords.y, actions, { title });
  };

  // Desktop right-click
  rootEl.addEventListener('contextmenu', (e) => {
    const target = e.target.closest(selector);
    if (!target || !rootEl.contains(target)) return;
    // Ignore on form inputs
    if (e.target.closest('input, textarea, select, button[data-ctx-skip]')) return;
    e.preventDefault();
    _resolveAndShow({ x: e.clientX, y: e.clientY }, target, e);
  });

  // Touch long-press
  let pressTimer = null;
  let pressTarget = null;
  let startX = 0, startY = 0;
  let moved = false;

  rootEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const target = e.target.closest(selector);
    if (!target || !rootEl.contains(target)) return;
    // Skip on form inputs, drag handles, and explicit buttons (so checkboxes, removes, action buttons keep working)
    if (e.target.closest('input, textarea, select, button, .qi-drag, [data-ctx-skip]')) return;
    pressTarget = target;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    moved = false;
    const capturedTarget = target;
    pressTimer = setTimeout(() => {
      // Re-validate: element may have been re-rendered (innerHTML replaced)
      if (!moved && capturedTarget && rootEl.contains(capturedTarget)) {
        try { navigator.vibrate && navigator.vibrate(15); } catch {}
        _suppressClickUntil = Date.now() + SUPPRESS_MS;
        _suppressTarget = capturedTarget;
        _resolveAndShow({ x: startX, y: startY }, capturedTarget, null);
      }
      pressTimer = null;
      pressTarget = null;
    }, LONG_PRESS_MS);
  }, { passive: true });

  rootEl.addEventListener('touchmove', (e) => {
    if (!pressTimer) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_THRESHOLD) {
      moved = true;
      clearTimeout(pressTimer);
      pressTimer = null;
      pressTarget = null;
    }
  }, { passive: true });

  const _cancel = () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
      // Press released before timer fired → no long-press, no suppression
      _suppressClickUntil = 0;
      _suppressTarget = null;
    }
    pressTarget = null;
  };
  rootEl.addEventListener('touchend', _cancel, { passive: true });
  rootEl.addEventListener('touchcancel', _cancel, { passive: true });
}

function _pushRadio(actions, it) {
  actions.push({
    label: 'More like this', icon: icon('radio'),
    onClick: () => import('./radio.js').then(m => m.startTrackRadio(it)),
  });
  actions.push({
    label: 'More like this (calm)', icon: icon('calm'),
    onClick: () => import('./radio.js').then(m => m.startTrackRadio(it, { vibe: 'calm' })),
  });
}

/** The server forgets the stored YouTube audio of this track and takes another upload next time.
 *  If it is playing on this device it starts again at once, wherever the menu was opened: the
 *  address it plays from answers with another recording now. */
async function _findAnotherVersion(it) {
  let status;
  try {
    ({ status } = await apiJson('/api/player/wrong-version', { method: 'POST', body: { name: it.name, artist: it.artist || '' } }));
  } catch { showToast('Could not change the version', true); return; }
  if (status === 'library') { showToast('This track plays from your library, not from YouTube', true); return; }
  if (status === 'busy') { showToast('YouTube is refusing requests right now, try again in a few minutes', true); return; }
  if (status !== 'rejected') { showToast('Play the track first, then you can ask for another version', true); return; }
  dropCached(it.name, it.artist || '', it.id);
  forgetBpm(it.name, it.artist || '');
  const eng = playerModuleNow();
  const rec = eng && eng.playingRec();
  const now = rec || store.playerQueue[store.playerIndex];
  const playing = eng && now && now.name === it.name && (now.artist || '') === (it.artist || '')
    && !store.remoteTarget && !castState.active;
  showToast(playing ? 'Looking for another version…' : 'The next play uses another version');
  if (playing) { if (rec) eng.playRecTrack(rec); else eng.loadAndPlay(); }
}

// ── Standard action set per item-type ──
//
// item: object with at least {name, artist, type?, id?, album?}
// type: 'track' | 'album' | 'artist' | 'playlist' | 'show' | 'episode' | 'queue-track' | 'recommendation'
// context: { queueIndex?, recIndex?, inLibrary?, playlistId?, ... }
export function buildActionsFor(item, type, context = {}) {
  const actions = [];
  const it = item || {};

  // ── Track-like items (track, queue-track, recommendation, episode) ──
  const isTracklike = (type === 'track' || type === 'queue-track' || type === 'recommendation' || type === 'episode' || it.type === 'track');

  // Both of these append to the in-memory queue; the playlist is only where that
  // queue happens to be mirrored. "Add to playlist…" below is the one that asks for
  // a playlist, and it has its own icon.
  const addLabel = 'Add to queue';

  if (type === 'queue-track') {
    // context.remote: the row belongs to the queue of the device being controlled
    // (queue.js draws it under store.remoteTarget); its edits go there.
    // On the row that is playing both are dead entries. While a recommendation plays
    // outside the queue the current row is not playing: Play now goes back to it.
    const current = context.remote ? !!context.current : context.queueIndex === store.playerIndex;
    const eng = playerModuleNow();
    if (!current || (eng && eng.playingRec())) actions.push({
      label: 'Play now', icon: icon('play'),
      onClick: () => (context.remote ? _remoteRow('jump', context.queueIndex, it) : _playQueueIndex(context.queueIndex)),
    });
    if (!current) actions.push({
      label: 'Play next', icon: icon('playNext'),
      onClick: () => (context.remote ? _remoteRow('move_next', context.queueIndex, it) : _moveQueueAfterCurrent(context.queueIndex)),
    });
    // Not for the target's queue: the radio would start from this device.
    if (!context.remote) _pushRadio(actions, it);
    actions.push({ divider: true });
  } else if (type === 'recommendation') {
    actions.push({
      label: 'Play', icon: icon('play'),
      onClick: () => import('./recommendations.js').then(m => m.playRecIndex && m.playRecIndex(context.recIndex)),
    });
    actions.push({
      label: addLabel, icon: icon('queueAdd'),
      onClick: () => _addToQueue([it]),
    });
    actions.push({
      label: 'Play next', icon: icon('playNext'),
      onClick: () => _playNext(it),
    });
    actions.push({ divider: true });
  } else if (isTracklike) {
    actions.push({
      label: 'Play', icon: icon('play'),
      onClick: () => _playNow(it),
    });
    actions.push({
      label: 'Play next', icon: icon('playNext'),
      onClick: () => _playNext(it),
    });
    actions.push({
      label: addLabel, icon: icon('queueAdd'),
      onClick: () => _addToQueue([it]),
    });
    _pushRadio(actions, it);
    if (type !== 'episode' && !it.mix_url) actions.push(...offlineActions('track', it));
    actions.push({ divider: true });
  } else if (type === 'album') {
    actions.push({
      label: 'Open album', icon: icon('open'),
      onClick: () => openModal(it),
    });
    actions.push({
      label: 'Play all (replace Up Next)', icon: icon('play'),
      onClick: () => _playAlbumReplace(it),
    });
    actions.push({
      label: 'Add all to queue', icon: icon('queueAdd'),
      onClick: () => _addAlbumToQueue(it),
    });
    actions.push({
      label: 'Add all to playlist…', icon: icon('playlistAdd'),
      onClick: () => _addAlbumToNavidromePlaylist(it),
    });
    actions.push(...offlineActions('album', it, () => _fetchAlbumTracks(it)));
    actions.push({ divider: true });
  } else if (type === 'artist') {
    actions.push({
      label: 'Go to artist', icon: icon('artist'),
      onClick: () => _openArtist(it),
    });
    actions.push({
      label: 'Play radio', icon: icon('radio'),
      onClick: () => _playArtistRadio(it),
    });
    // Derive follow state from the loaded favorites set so search-result cards
    // get the action too — callers used to have to pass `canFollow`, which
    // nothing ever set. The favorites page's explicit isFavorite still wins.
    const following = context.isFavorite === true || (!!it.id && store.favoritedArtistIds.has(it.id));
    actions.push({ divider: true });
    if (following) {
      actions.push({
        label: 'Unfollow', icon: icon('unfollow'), danger: true,
        onClick: () => import('./favorites.js').then(m => m.toggleFavoriteArtist(it).then(() => import('./favorites.js').then(f => f.loadFavorites && f.loadFavorites()))),
      });
    } else {
      actions.push({
        label: 'Follow', icon: icon('follow'),
        onClick: () => import('./favorites.js').then(m => m.toggleFavoriteArtist(it)),
      });
    }
    actions.push({ divider: true });
  } else if (type === 'playlist') {
    // Where "back" should return to. Search results want the search page (the
    // default); a menu opened from a page that already hosts the detail view
    // passes detailSource: null so closing it stays put.
    const detailSource = context.detailSource !== undefined ? context.detailSource : 'search';
    actions.push({
      label: 'Open', icon: icon('open'),
      onClick: () => _openItem(it, detailSource),
    });
    actions.push({
      label: 'Play all (replace Up Next)', icon: icon('play'),
      onClick: () => _playPlaylistReplace(it),
    });
    actions.push({
      label: 'Add all to queue', icon: icon('queueAdd'),
      onClick: () => _addPlaylistToQueue(it),
    });
    actions.push({
      label: 'Add all to playlist…', icon: icon('playlistAdd'),
      onClick: () => _addPlaylistToNavidromePlaylist(it),
    });
    actions.push({ divider: true });
  } else if (type === 'show') {
    actions.push({
      label: 'Open', icon: icon('open'),
      onClick: () => _openItem(it, context.detailSource !== undefined ? context.detailSource : 'search'),
    });
    actions.push({ divider: true });
  }

  // ── Like / Unlike (track-like) — label reflects current state ──
  if (isTracklike) {
    const liked = isLiked(it);
    actions.push({
      label: liked ? 'Unlike' : 'Like', icon: icon(liked ? 'heartFull' : 'heart'),
      onClick: () => toggleLike(it),
    });
  }

  // ── Add to Navidrome playlist (track-like) ──
  if (isTracklike) {
    actions.push({
      label: 'Add to playlist…', icon: icon('playlistAdd'),
      onClick: () => _addToNavidromePlaylist(it),
    });
  }

  // ── Preview in headphones (any track; hidden when the cue is unsupported / cast / remote) ──
  if (isTracklike && it.type !== 'episode' && type !== 'episode' && it.name && cueAvailable()) {
    actions.push({
      label: 'Preview in headphones', icon: icon('headphones'),
      onClick: () => previewFromUi(it, type === 'queue-track' ? context.queueIndex : undefined),
    });
  }

  // ── Cut a clip (a library track; the server answers whether this one is stored for the user) ──
  // Not recommendations (never downloaded) and not podcast episodes (type 'episode' either way).
  if ((type === 'track' || type === 'queue-track') && it.type !== 'episode' && it.name) {
    // A track the library check answered "not owned" for (search.js checkLibrary writes
    // `inLibrary: false`) cannot be cut: say so instead of a red 404 toast. Unknown
    // ownership keeps the item — so does a queue row, whose flag dates from when it was
    // queued (it may have been downloaded since): the server stays the judge.
    const notOwned = type !== 'queue-track' && it.inLibrary === false && !context.inLibrary;
    // The element the menu was opened from, read now: by the time the editor closes the
    // menu is gone and focus has fallen back to <body>.
    actions.push({
      label: notOwned ? 'Cut a clip… (download it first)' : 'Cut a clip…', icon: icon('cut'),
      disabled: notOwned,
      onClick: () => {
        const opener = _menuOpener;
        openClipCutter(it, opener);
      },
    });
  }

  // ── Another recording plays (YouTube picked the wrong upload) ──
  if (isTracklike && it.type !== 'episode' && type !== 'episode' && it.name && !it.mix_url && !(context.inLibrary || it.inLibrary)) {
    actions.push({
      label: 'Wrong version? Find another', icon: icon('radio'),
      onClick: () => _findAnotherVersion(it),
    });
  }

  // ── Download (track / album / episode) ──
  // Nothing to offer for an owned item: a greyed "Already in library" sat in the
  // middle of every Library row's menu. The modal opens on the download itself.
  if ((isTracklike || type === 'album') && !(context.inLibrary || it.inLibrary)) {
    actions.push({
      label: 'Download', icon: icon('download'),
      onClick: () => openModal(it, { intent: 'download' }),
    });
  }

  // ── Go to artist/album from a track ──
  if (isTracklike) {
    if (it.artist) {
      actions.push({
        label: 'Go to artist', icon: icon('artist'),
        onClick: () => showArtist({ name: it.artist, id: it.artist_id, provider: it.provider }),
      });
    }
    if (it.album) {
      actions.push({
        label: 'Go to album', icon: icon('album'),
        onClick: () => showAlbum({
          name: it.album, id: it.album_id, artist: it.artist, artist_id: it.artist_id,
          provider: it.provider, image: it.image,
        }),
      });
    }
  }

  // ── Copy info ──
  // Only tracks/albums have a meaningful "Artist - Title"; on an artist the two
  // fields are the same string and on a playlist `artist` is the owner, so those
  // copy just the name.
  if (it.name) {
    const copyBoth = (isTracklike || type === 'album') && !!it.artist && it.artist !== it.name;
    if (!actions[actions.length - 1]?.divider) actions.push({ divider: true });
    actions.push({
      label: copyBoth ? 'Copy "Artist - Title"' : 'Copy name', icon: icon('copyText'),
      onClick: () => _copyInfo(it, copyBoth),
    });
  }

  // ── Destructive: remove / dismiss ──
  if (type === 'queue-track' && typeof context.queueIndex === 'number') {
    actions.push({ divider: true });
    actions.push({
      label: 'Remove from queue', icon: icon('close'), danger: true,
      onClick: () => (context.remote ? _remoteRow('remove', context.queueIndex, it) : _removeFromQueue(context.queueIndex)),
    });
    // When the queue is backed by a real (named) Navidrome playlist, also offer
    // removing the track from that playlist (not just the in-memory queue).
    // Not for the target's queue: store.playlistMode is this device's, and the
    // target's own remove already mirrors into the playlist it plays.
    if (!context.remote && store.playlistMode && store.playlistMode.name !== 'Up Next'
        && !store.playerQueue[context.queueIndex]?.desk) {
      // Named: says which playlist, removes by (index, song id) and offers Undo.
      const named = store.playlistMode.name !== 'Radio';
      actions.push({
        label: named && store.playlistMode.name ? `Remove from playlist "${store.playlistMode.name}"` : 'Remove from playlist',
        icon: icon('close'), danger: true,
        onClick: () => _removeFromQueue(context.queueIndex, true),
      });
    }
  }
  if (type === 'recommendation' && typeof context.recIndex === 'number') {
    actions.push({ divider: true });
    actions.push({
      label: 'Dismiss', icon: icon('close'), danger: true,
      onClick: () => import('./recommendations.js').then(m => m.dismissRec && m.dismissRec(context.recIndex)),
    });
  }

  return actions;
}

// ── Action implementations ────────────────────────────────────────
function _addToQueue(items) {
  // No toast here — the player's addToQueue already shows its own confirmation
  // (and a playlist-mode add toast), so emitting one here would double-toast.
  getPlayerModule().then(m => m.addToQueue(items));
}

async function _playNow(item) {
  if (shouldAsk()) {
    if (!(await askReplace({ tracks: [item], title: item.name || '' }))) return;
    // The answer was "Replace the queue"; addToQueue below appends, and writes the track
    // into a named playlist that is playing.
    const u = await import('./upnext.js');
    store.playlistMode = null;
    if (!store.remoteTarget) await u.initUpNext();   // the target finds its own
    u.playTracks([item], 0, { allowed: true });
    return;
  }
  getPlayerModule().then(m => m.addToQueue([item], true));
}

// "Play next" for items that are not in the queue yet. One implementation, in
// queue.js, serves this menu, the library's multi-select and the target side of a
// remote queue_op insert_next. Under remote control it goes to the target.
export async function playNext(items) {
  if (!items || !items.length) return;
  const q = await import('./queue.js');
  const label = items.length > 1 ? `${items.length} tracks` : '';
  if (store.remoteTarget) {
    q.sendQueueOp({ op: 'insert_next', items });
    showToast(`${label ? label + ' w' : 'W'}ill play next on ${q.remoteDeviceName()}`);
    return;
  }
  const playing = q.playNextItems(items);
  showToast(playing ? `${label ? label + ' w' : 'W'}ill play next` : 'Playing');
}

function _playNext(item) {
  return playNext([item]);
}

// A row of the controlled device's queue: the queue panel's rows, and the full
// player's ⋯ (whose item is the target's reported track at its reported index).
// The name/artist sent are the menu's own item, so the target can find the row
// even when that index is a moment old.
function _remoteRow(op, idx, item) {
  if (typeof idx !== 'number' || !item) return;
  import('./queue.js').then(m => m.remoteRowOp(op, idx, item));
}

async function _playQueueIndex(idx) {
  if (typeof idx !== 'number' || idx < 0 || idx >= store.playerQueue.length) return;
  if (shouldAsk()) {
    const current = idx === store.playerIndex;   // a recommendation plays outside the queue
    idx = await (await import('./queue.js')).askRow(idx);
    if (idx < 0 || (!current && idx === store.playerIndex)) return;
  }
  store.playerIndex = idx;
  getPlayerModule().then(m => m.loadAndPlay && m.loadAndPlay());
}

function _moveQueueAfterCurrent(idx) {
  if (typeof idx !== 'number') return;
  import('./queue.js').then(m => m.moveAfterCurrent(idx));
}

// "Remove from queue" (the queue, and an Up Next / Radio copy of it — what the row's ✕
// does) / "Remove from playlist" (the saved playlist too, with Undo).
function _removeFromQueue(idx, fromPlaylist) {
  if (typeof idx !== 'number') return;
  import('./queue.js').then(m => (fromPlaylist ? m.removeRowFromPlaylist(idx) : m.removeRow(idx)));
}

async function _fetchAlbumTracks(album) {
  // Pass the item's provider through: album ids are provider-scoped, and without
  // it the backend assumes the configured search provider — which is wrong for
  // Spotify-library cards and for results served by the search fallback.
  const qs = album.provider ? `?provider=${encodeURIComponent(album.provider)}` : '';
  const data = await apiJson(`/api/album/${encodeURIComponent(album.id || '')}/tracks${qs}`);
  return (data.tracks || []).map(t => ({ ...t, album: album.name, image: t.image || album.image }));
}

async function _addAlbumToQueue(album) {
  try {
    showToast('Loading album…');
    const tracks = await _fetchAlbumTracks(album);
    if (!tracks.length) { showToast('No tracks found'); return; }
    _addToQueue(tracks);
  } catch (e) {
    showToast(e.message || 'Failed to load album');
  }
}

async function _playAlbumReplace(album) {
  try {
    showToast('Loading album…');
    const tracks = await _fetchAlbumTracks(album);
    if (!tracks.length) { showToast('No tracks found'); return; }
    const u = await import('./upnext.js');
    u.playTracks(tracks, 0, { title: album.name });
  } catch (e) {
    showToast(e.message || 'Failed to load album');
  }
}

// Playlist equivalents of the album helpers above. Tracks come from the
// provider-aware endpoint in spotify.js (dynamic import: spotify.js imports this
// module, so a static import would be a cycle).
async function _fetchPlaylistTracks(playlist) {
  const sp = await import('./spotify.js');
  const data = await sp.fetchPlaylistTracks(playlist.id || '', playlist.url || '', playlist.provider);
  return (data.tracks || []).map(t => ({ ...t, type: 'track', image: t.image || playlist.image || '' }));
}

async function _addPlaylistToQueue(playlist) {
  try {
    showToast('Loading playlist…');
    const tracks = await _fetchPlaylistTracks(playlist);
    if (!tracks.length) { showToast('No tracks found'); return; }
    _addToQueue(tracks);
  } catch (e) {
    showToast(e.message || 'Failed to load playlist');
  }
}

async function _playPlaylistReplace(playlist) {
  try {
    showToast('Loading playlist…');
    const tracks = await _fetchPlaylistTracks(playlist);
    if (!tracks.length) { showToast('No tracks found'); return; }
    const u = await import('./upnext.js');
    u.playTracks(tracks, 0, { title: playlist.name });
  } catch (e) {
    showToast(e.message || 'Failed to load playlist');
  }
}

async function _addPlaylistToNavidromePlaylist(playlist) {
  try {
    showToast('Loading playlist…');
    const tracks = await _fetchPlaylistTracks(playlist);
    if (!tracks.length) { showToast('No tracks found'); return; }
    await addTracksToNavidromePlaylist(tracks);
  } catch (e) {
    showToast(e.message || 'Failed to add playlist tracks');
  }
}

export async function _addToNavidromePlaylist(item) {
  try {
    const data = await apiJson('/api/library/playlists');
    // No early bail on an empty list — the picker's "+ New playlist" row is the
    // only way a user with zero playlists can create one from here.
    const playlists = data.playlists || [];
    const picked = await showPlaylistPicker(playlists);
    if (!picked || !picked.length) return;
    const qm = await import('./queue.js');
    const results = [];
    for (const pl of picked) {
      // The playlist the queue plays gets the track as its last row right away
      // (queue.js snapshotPlayingPlaylist) — checked before the add, null otherwise.
      const place = await qm.snapshotPlayingPlaylist(pl.id);
      const res = await apiJson(`/api/library/playlist/${pl.id}/add-and-download`, {
        method: 'POST',
        body: { name: item.name, artist: item.artist || '', album: item.album || '' },
      });
      const exists = !!(res && res.status === 'exists');
      if (place && !exists) place(item);
      results.push({ name: pl.name, exists });
    }
    showToast(singleAddMessage(results));
  } catch (e) {
    showToast(e.message || 'Failed to add to playlist');
  }
}

// Run the picker + batch add-and-download flow for a pre-loaded track list.
// Shared by the card context menu (album) and the album/playlist detail heroes.
export async function addTracksToNavidromePlaylist(tracks) {
  try {
    if (!tracks || !tracks.length) { showToast('No tracks found'); return; }
    const data = await apiJson('/api/library/playlists');
    // See _addToNavidromePlaylist: an empty list still opens the picker so the
    // "+ New playlist" row is reachable.
    const playlists = data.playlists || [];
    const picked = await showPlaylistPicker(playlists);
    if (!picked || !picked.length) return;
    const payload = tracks.map(t => ({ name: t.name, artist: t.artist || '', album: t.album || '' }));
    const results = [];
    for (const pl of picked) {
      const res = await apiJson(`/api/library/playlist/${pl.id}/add-and-download-batch`, {
        method: 'POST', body: { tracks: payload },
      });
      results.push({ name: pl.name, existing: (res && res.existing) || 0 });
    }
    showToast(batchAddMessage(results, payload.length));
  } catch (e) {
    showToast(e.message || 'Failed to add to playlist');
  }
}

async function _addAlbumToNavidromePlaylist(album) {
  try {
    showToast('Loading album…');
    const tracks = await _fetchAlbumTracks(album);
    if (!tracks.length) { showToast('No tracks found'); return; }
    await addTracksToNavidromePlaylist(tracks);
  } catch (e) {
    showToast(e.message || 'Failed to add album to playlist');
  }
}

// Whatever covers the page goes first, top layer first, and its history entries with it.
async function _clearCovers() {
  if (store.queuePanelOpen || store.fullPlayerOpen) {
    const [queue, player] = await Promise.all([import('./queue.js'), import('./fullplayer.js')]);
    queue.closeFpQueuePanel();
    queue.closeQueuePanel();
    player.closeFullPlayer();
  }
  await historySettled();
}

async function _searchFor(searchType, q) {
  const input = $('#searchInput');
  if (!input) return;
  await _clearCovers();
  const [router, search, spotify, imports] = await Promise.all([
    import('./router.js'), import('./search.js'), import('./spotify.js'), import('./playlistimport.js')]);
  if (store.currentPage === 'search') {
    const origin = spotify.detailOrigin();
    search.closeOpenDetail();   // it steps back over the detail's own entry
    await historySettled();
    // Opened from a genre page or a playlist: that entry has to find its way back to it.
    if (origin && typeof origin.source === 'function' && history.state && history.state.layer) {
      router.markReturn(origin.source, origin.source.page);
    }
    // The search being left keeps an entry: Back returns to its query, type and place.
    search.pushSearchEntry(q, searchType, origin);
  } else {
    router.markReturn();
    router.switchPage('search');
    history.replaceState({ page: 'search', search: { q, type: searchType, y: 0 } }, '');
  }
  imports.hideBanner();   // no `input` event below: the banner of an old link would stay up
  input.value = q;
  const clear = $('#searchClear');
  if (clear) clear.style.display = q ? 'block' : 'none';
  search.setSearchType(searchType);
  search.hideRecognizeResult();
  search.doSearch();
}

// The artist / album page itself when the provider gave its id (only Deezer rows carry
// one), else a search for the name. The pages live on Search: opened from another page
// they return to it on Back (_closeDetail switches to the source).
async function _openById(open) {
  await _clearCovers();
  const [router, spotify] = await Promise.all([import('./router.js'), import('./spotify.js')]);
  if (store.currentPage === 'search') return open(spotify, null);
  let from = store.currentPage;
  const back = router.captureUnder();
  if (back) { back.page = from; from = back; }
  router.switchPage('search', true);
  return open(spotify, from);
}

// One decision for the names under a title and the menu (searchlinks.linkTarget).
function _show(type, d) {
  const t = linkTarget(type, d);
  if (!t) return;
  if (t.open === 'artist') {
    return _openById((m, from) => m.loadArtistDetail(t.id, from, { provider: t.provider, name: t.name }));
  }
  if (t.open === 'album') return _openById((m, from) => m.loadAlbumDetail(t.album, from));
  return _searchFor(t.type, t.q);
}

export function showArtist(d) { return _show('artist', d || {}); }
export function showAlbum(d) { return _show('album', d || {}); }

function _openArtist(item) {
  if (item.id) {
    // Pass the item's provider: artist ids are provider-scoped, and the search
    // fallback can serve items from a provider other than the configured one.
    import('./spotify.js').then(m => m.loadArtistDetail && m.loadArtistDetail(item.id, 'search', { provider: item.provider, name: item.name, image: item.image }));
  } else if (item.name) {
    _searchFor('artist', item.name);
  }
}

// ── Public navigation helpers (reused by the now-playing UI) ──
// Mirror the "Go to artist" / "Go to album" context-menu actions: navigate by
// id when available, otherwise fall back to a name search (same as the menu).
// Jump to Search with the type preselected. Empty states use it to offer a way
// out instead of only stating that there is nothing here.
export function searchForType(searchType, q) {
  _searchFor(searchType, q);
}
export function openArtistByName(name) {
  if (name) _searchFor('artist', name);
}
export function openAlbumByName(album) {
  if (album) _searchFor('album', album);
}

function _openItem(item, fromPage = 'search') {
  if (item.type === 'playlist' && item.id) {
    import('./spotify.js').then(m => m.loadPlaylistDetail && m.loadPlaylistDetail(item.id, item.url, fromPage,
      { provider: item.provider, name: item.name, image: item.image }));
  } else if (item.type === 'show' && item.id) {
    import('./spotify.js').then(m => m.loadShowDetail && m.loadShowDetail(item.id, item.url, fromPage, item.feed_url));
  } else {
    openModal(item);
  }
}

async function _playArtistRadio(item) {
  try {
    const params = new URLSearchParams({
      artist: item.name || item.artist || '',
      artist_id: item.id || '',
      limit: '25',
    });
    const data = await apiJson(`/api/radio?${params}`);
    const tracks = data.tracks || [];
    if (!tracks.length) { showToast('No radio tracks'); return; }
    // Under remote control the tracks are enqueued on the target, which cannot
    // learn radio mode from an enqueue; setting it here would only leave this
    // device's scratch state saying "radio" for the next transfer to carry.
    if (!store.remoteTarget) {
      store.radioMode = true;
      store.radioSeedTrack = tracks[0];
    }
    _addToQueue(tracks);
  } catch (e) {
    showToast(e.message || 'Radio failed');
  }
}

function _copyInfo(item, withArtist = true) {
  const text = (withArtist && item.artist ? `${item.artist} - ${item.name || ''}` : (item.name || '')).trim();
  try {
    navigator.clipboard.writeText(text).then(() => showToast('Copied'));
  } catch {
    showToast('Copy failed');
  }
}

// ── Visible kebab (⋯) button ──
// Creates a discoverable button that opens the SAME context menu as
// right-click / long-press. `resolveInfo()` must return the same shape as an
// attachContextMenu getItem result: { item, type, context } or { title, actions }.
// The menu is anchored at the button's on-screen position.
export function makeKebabButton(resolveInfo, opts = {}) {
  const btn = document.createElement('button');
  btn.className = 'kebab-btn' + (opts.className ? ' ' + opts.className : '');
  btn.type = 'button';
  btn.title = 'More';
  btn.setAttribute('aria-label', opts.label || 'More actions');
  btn.setAttribute('data-ctx-skip', '');
  btn.innerHTML = icon('more', 18);
  // Prevent the row/card click (play / open) from firing.
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const info = resolveInfo();
    if (!info) return;
    const actions = info.actions || (info.item ? buildActionsFor(info.item, info.type || 'track', info.context || {}) : null);
    if (!actions || !actions.length) return;
    const title = info.title || (info.item && info.item.name) || '';
    const rect = btn.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, actions, { title });
  });
  return btn;
}

export function init() {
  // No global init needed — modules call attachContextMenu after rendering.
}
