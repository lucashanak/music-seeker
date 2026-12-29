// shortcuts.js — the keyboard shortcuts the player answers, as data (pure, node-tested).
//
// The keys themselves live where they act: Space and the arrows in both engines'
// keydown handlers (player.js, player_v3.js) through seekkeys.js, "/" and Escape in
// router.js. This list is what the help dialog (shortcutshelp.js) shows; keep it in step
// with those handlers — tests/js/uxr2_player.test.mjs reads them to check (PLAYER-11).

import { SEEK_STEP_S } from './seekkeys.js';

/** `{ keys: [label…], what }` rows, in the order the dialog shows them. */
export function shortcutList() {
  return [
    { keys: ['Space'], what: 'Play / pause' },
    { keys: ['←', '→'], what: `Seek back / forward ${SEEK_STEP_S} s (hold to keep going)` },
    { keys: ['Shift + ←', 'Shift + →'], what: 'Previous / next track' },
    { keys: ['↑', '↓'], what: 'Volume up / down' },
    { keys: ['/'], what: 'Search' },
    { keys: ['Esc'], what: 'Close the open panel or dialog' },
    { keys: ['?'], what: 'Show this list' },
  ];
}

/** Notes under the list: where the keys go, and where other keys are. */
export const SHORTCUT_NOTES = [
  'While this device controls another one, Space, the arrows and the volume keys act on that device.',
  'The keys do nothing while you type in a field.',
  'The DJ desk has keys of its own — press ? while it is open.',
];

function _typing(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
}

/** Does this keydown open the shortcut list? `ctx`: `{ dialogOpen, deskOpen, loggedIn }`.
 *  Not while typing, not over a dialog (it owns the keys), not on the DJ desk (its own
 *  "?" opens its own sheet), never with Ctrl/Alt/Meta (browser shortcuts). */
export function isHelpKey(e, ctx = {}) {
  if (!e || e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.repeat) return false;
  if (_typing(e.target) || ctx.dialogOpen || ctx.deskOpen || ctx.loggedIn === false) return false;
  return true;
}
