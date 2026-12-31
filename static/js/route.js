// route.js — what the address bar says about the page on screen (SHELL-2, SHELL-13, SHELL-18).
// Pure: no DOM, no history; router.js does the writing. Node-tested (tests/js/route.test.mjs).
//
// The route lives in the hash ('#/library/mixes'), never in the path: the server serves the
// app only at '/', and the Android/Tauri shells load the root URL with ?app_version=… — a
// hash leaves both the path and that query alone.

export const PAGES = ['search', 'discover', 'library', 'settings'];
export const LIB_TABS = ['downloaded', 'offline', 'spotify', 'podcasts', 'mixes', 'manager', 'favorites'];

const TITLES = { search: 'Search', discover: 'Discover', library: 'Library', settings: 'Settings' };

// '#/library/mixes' for (library, mixes); a sub-tab only for Library. Unknown → Search.
export function routeHash(page, sub) {
  if (!PAGES.includes(page)) page = 'search';
  if (page === 'library' && LIB_TABS.includes(sub)) return `#/library/${sub}`;
  return `#/${page}`;
}

// The route a hash names, or null when it names none (no hash, a foreign fragment, an
// unknown page). An unknown Library sub-tab keeps the page and drops the tab.
export function parseRoute(hash) {
  const m = /^#\/([a-z]+)(?:\/([a-z]+))?\/?$/.exec(String(hash || '').trim().toLowerCase());
  if (!m || !PAGES.includes(m[1])) return null;
  const sub = m[1] === 'library' && LIB_TABS.includes(m[2]) ? m[2] : null;
  return { page: m[1], sub };
}

// The browser tab / task switcher title: the playing track, else the page.
export function pageTitle(page, track) {
  if (track && track.name) return `\u25B6 ${track.name}${track.artist ? ` \u2013 ${track.artist}` : ''} \u00B7 MusicSeeker`;
  return TITLES[page] ? `${TITLES[page]} · MusicSeeker` : 'MusicSeeker';
}

// The Android app and the Tauri desktop app: Back there is the system's, and leaving the
// WebView is never what it means. In a plain browser tab it may leave (SHELL-18).
export function isNativeShell(win, search) {
  if (win && (win.AndroidBridge || (win.__TAURI__ && win.__TAURI__.core))) return true;
  try { return new URLSearchParams(search || '').has('app_version'); } catch { return false; }
}

// The detail a history entry stands for, when it can be opened again on `page` — else
// null. `user`: whose playlist it was; given, another account does not get it.
const DETAIL_PAGE = { artist: ['artistDetail', 'search'], album: ['albumDetail', 'search'], playlist: ['libraryDetail', 'library'], tag: ['tagDetail', 'discover'] };
export function reopenable(state, page, user) {
  const open = state && state.open;
  const home = open && Object.hasOwn(DETAIL_PAGE, open.kind) && DETAIL_PAGE[open.kind];
  if (!home || state.layer !== home[0] || page !== home[1]) return null;
  if (user !== undefined && open.user && open.user !== user) return null;
  const has = open.kind === 'album' ? open.album && open.album.id : open.kind === 'tag' ? open.tag : open.id;
  return has ? open : null;
}

// Which route to open at start: the URL's own first (a reload, a bookmark); with none, the
// native shells reopen where the user was (they always load the root URL), a browser tab
// starts on Search as before.
export function startRoute(hash, saved, native) {
  const own = parseRoute(hash);
  if (own) return own;
  if (native && saved) return parseRoute(saved) || { page: 'search', sub: null };
  return { page: 'search', sub: null };
}
