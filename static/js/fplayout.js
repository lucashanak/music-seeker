// fplayout.js — which of the four layouts the full player has. The ONE owner of that
// decision: it is written to #fullPlayer[data-fp-layout] and announced as `fplayout` on
// window; the stylesheets and the side panel (fppanel.js) only read it.
//
//   phone   width <= 640: one column, the queue in its own sheet
//   tabs    landscape: player | side panel
//   three   landscape, >= 1500 px: player | queue | finder (both inside #fpQueueSide)
//   stack   portrait: the side panel on top, the player under it

import { store } from './store.js';
import { closeFpQueuePanel } from './queue.js';

export const PHONE_MAX = 640;      // the same number as queue.js and the media queries
export const THREE_MIN = 1500;     // 1920 px at 125 % scaling is 1536
const BLUR_SETTLE_MS = 400;        // the on-screen keyboard slides away after the blur

export function layoutFor(w, h) {
  if (w <= PHONE_MAX) return 'phone';
  if (w <= h) return 'stack';
  return w >= THREE_MIN ? 'three' : 'tabs';
}

const _NO_KEYBOARD = new Set(['range', 'checkbox', 'radio', 'button', 'submit', 'color', 'file']);
/** A field that brings up the on-screen keyboard. */
export function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && !_NO_KEYBOARD.has(el.type);
}

let _layout = 'phone';
let _width = 0;

export function fpLayout() { return _layout; }
export function isWideLayout() { return _layout !== 'phone'; }

/** Work the layout out again. Opening the keyboard makes a portrait tablet wider than it is
 *  tall; the finder would move, its input lose the focus and the keyboard close again. So
 *  the height is not listened to while a text field in the player has the focus. */
export function updateLayout() {
  const fp = document.getElementById('fullPlayer');
  if (!fp) return;
  const w = window.innerWidth;
  const typing = isTextField(document.activeElement) && fp.contains(document.activeElement);
  if (typing && w === _width) return;
  _width = w;
  const next = layoutFor(w, window.innerHeight), prev = _layout;
  if (next === prev) return;
  _layout = next;
  fp.dataset.fpLayout = next;
  // The phone's queue sheet has no place in a layout that shows the queue itself.
  if (prev === 'phone' && store.fpQueuePanelOpen) closeFpQueuePanel();
  window.dispatchEvent(new CustomEvent('fplayout', { detail: { layout: next, prev } }));
}

export function initLayout() {
  if (window.__TAURI__ && /Mac/.test(navigator.platform || '')) document.getElementById('fullPlayer')?.classList.add('mac-app');
  updateLayout();
  window.addEventListener('resize', updateLayout);
  document.getElementById('fullPlayer')
    ?.addEventListener('focusout', () => setTimeout(updateLayout, BLUR_SETTLE_MS));
}
