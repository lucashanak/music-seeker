// icons.js — the one set of line icons for menus, dialogs and row buttons (UX review
// 2026-12-29, VISUAL-9 / SEARCH-12 / LIBRARY-10). Colour emoji sat next to grey text
// glyphs in one menu and looked different on every system.
//
// One icon per action, wherever it is offered:
//   queueAdd    add to the queue           playlistAdd  add to a playlist
//   heart(Full) like a song                follow / following / unfollow   an artist, a DJ
//   copyText    copy words to the clipboard   duplicate   make a second playlist
//
// Pure strings, no imports and no DOM. The partials carry the same SVGs inline, marked
// data-ico="<name>"; tests/js/icons.test.mjs fails when the two drift apart.

const PATHS = {
  play: '<polygon points="6 4 20 12 6 20" fill="currentColor"/>',
  playNext: '<path d="M3 6h9M3 12h6M3 18h6"/><polygon points="14 9 21 13.5 14 18" fill="currentColor"/>',
  queueAdd: '<path d="M16 6H3M11 12H3M16 18H3M18 9v6M21 12h-6"/>',
  playlistAdd: '<path d="M12 5v14M5 12h14"/><rect x="3" y="3" width="18" height="18" rx="2"/>',
  radio: '<rect x="3" y="8" width="18" height="13" rx="2"/><path d="M6 8l11-5M14 13h4M14 17h4"/><circle cx="8.5" cy="14.5" r="2.5"/>',
  calm: '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>',
  energy: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  open: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  artist: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  album: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/>',
  follow: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M20 8v6M23 11h-6"/><circle cx="8.5" cy="7" r="4"/>',
  following: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M17 11l2 2 4-4"/><circle cx="8.5" cy="7" r="4"/>',
  unfollow: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M23 11h-6"/><circle cx="8.5" cy="7" r="4"/>',
  heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z"/>',
  heartFull: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z" fill="currentColor"/>',
  headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
  cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  copyText: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>',
  duplicate: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
  merge: '<path d="M8 6l4-4 4 4M12 2v10.3a4 4 0 0 1-1.2 2.9L4 22M20 22l-5-5"/>',
  share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>',
  toTop: '<path d="M12 21V8M6 13l6-6 6 6M5 3h14"/>',
  toBottom: '<path d="M12 3v13M6 11l6 6 6-6M5 21h14"/>',
  moveTo: '<path d="M5 12h14M12 5l7 7-7 7"/>',
  trash: '<path d="M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.7-1.5"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></g>',
};

export const ICON_NAMES = Object.keys(PATHS);

/** An inline SVG in the colour of the text around it. An unknown name draws nothing. */
export function icon(name, size = 16, cls = '') {
  const p = PATHS[name];
  if (!p) return '';
  return `<svg${cls ? ` class="${cls}"` : ' style="vertical-align:middle"'} data-ico="${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${p}</svg>`;
}

/** The icon in front of a button's words (`.hero-ico` aligns it and leaves the gap).
 *  `label` goes in as HTML: a constant, never a name from outside. */
export function iconLabel(name, label) {
  return icon(name, 16, 'hero-ico') + label;
}

/** Follow / Following of an artist, on every button that toggles it. A person, not a
 *  heart: the heart next to it likes a SONG (VISUAL-5). `iconOnly` = the round button on
 *  a card, which has no room for the word. */
export function paintFollow(btn, following, { iconOnly = false } = {}) {
  if (!btn) return;
  const name = following ? 'following' : 'follow';
  btn.innerHTML = iconOnly ? icon(name, 18) : iconLabel(name, following ? 'Following' : 'Follow');
  btn.title = following ? 'Unfollow' : 'Follow';
  if (iconOnly) btn.setAttribute('aria-label', following ? 'Unfollow this artist' : 'Follow this artist');
  btn.classList.toggle('following', !!following);
  btn.style.color = following && !iconOnly ? 'var(--accent)' : '';
}
