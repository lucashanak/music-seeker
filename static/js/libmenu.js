// libmenu.js — the ⋯ menu of a library playlist. One list of actions for both
// places it opens from: a row of the Library list and the hero of the open
// playlist (UX review 2026-12-29, LIBRARY-9). They used to differ: the list said
// "Rename…" and "Queue all" with a × for Delete, the hero said "Edit details…"
// with a bin and had Duplicate, Merge and Share the list could not reach.
//
// Pure: the caller passes the handlers, this module only decides the order,
// wording and icons, so a node test can read it without a DOM.

import { icon } from './icons.js';

/**
 * @param {object} h  handlers: play, queue, edit, cover, duplicate, merge, share, remove
 * @param {object} [opts]
 * @param {boolean} [opts.inHero]  the open playlist's hero: Play all and Add all to
 *   queue are its own buttons there, so the menu leaves them out.
 * @returns {Array<object>} actions for showContextMenu / makeKebabButton
 */
export function playlistMenuActions(h, opts = {}) {
  const out = [];
  if (!opts.inHero) {
    out.push({ label: 'Play all', icon: icon('play'), onClick: h.play });
    out.push({ label: 'Add all to queue', icon: icon('queueAdd'), onClick: h.queue });
    out.push({ divider: true });
  }
  out.push(
    { label: 'Edit details…', icon: icon('edit'), onClick: h.edit },
    { label: 'Change cover…', icon: icon('image'), onClick: h.cover },
    { label: 'Duplicate…', icon: icon('duplicate'), onClick: h.duplicate },
    { label: 'Merge in…', icon: icon('merge'), onClick: h.merge },
    { label: 'Share for Spotify…', icon: icon('share'), onClick: h.share },
    ...(h.offline || []),
    { divider: true },
    { label: 'Delete playlist', icon: icon('trash'), danger: true, onClick: h.remove },
  );
  return out;
}
