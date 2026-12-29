// utils.js — DOM helpers, formatting, notifications

import { store } from './store.js';
// apiJson is safe to import here: api.js only imports store.js (no util→api→util
// cycle), so the "+ New playlist" picker row can create a playlist inline.
import { apiJson } from './api.js';

// ── DOM Query Helpers ──
export const $ = (s, p) => (p || document).querySelector(s);
export const $$ = (s, p) => [...(p || document).querySelectorAll(s)];

// ── HTML Escaping ──
export function esc(s) {
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML;
}

// Escape for use inside an HTML attribute value (also handles quotes, which esc() does not).
export function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── Time / Duration Formatting ──
export function searchPlaceholder(provider) {
  // Deezer indexes lyrics, so a remembered line finds the song — verified with
  // fragments sharing no word with the title ("i see a little silhouetto of a
  // man" -> Bohemian Rhapsody). The other providers match metadata only, so the
  // hint is shown for Deezer alone rather than promising something they cannot do.
  // No provider name: a phone has room for about 20 characters.
  return provider === 'deezer' ? 'Title, artist or lyrics' : 'Search for music';
}

export function setArt(el, url) {
  // `el.src = ''` is not "no image": the browser resolves the empty string to
  // the page URL, fetches the HTML document and paints a broken-image icon.
  // Removing the attribute leaves nothing to fetch, and base.css styles
  // img:not([src]) as a deliberate placeholder.
  if (!el) return;
  if (url) el.setAttribute('src', url);
  else el.removeAttribute('src');
}

export function formatDuration(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
}

/** The length of a track as a row shows it; '' when it is not known. */
export function trackLength(item) {
  const ms = Number(item && item.duration_ms);
  return ms >= 1000 ? formatDuration(ms) : '';
}

/** A total length (seconds), coarsely: "1 h 23 min" / "42 min". */
export function fmtTotal(seconds) {
  seconds = Math.round(seconds || 0);
  if (seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

export function fmtTime(s) {
  if (!s || !isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

// ── File Size Formatting ──
export function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1073741824).toFixed(2) + ' GB';
}

// ── Toast Notification ──
// Optional opts: { actionLabel, onAction, duration } — when actionLabel + onAction
// are given, render an inline action button (e.g. "Undo") and keep the toast up
// for `duration` ms (default 2000, errors 5000). Clicking the action fires onAction and hides.
export function showToast(msg, isError = false, opts = {}) {
  const { actionLabel, onAction, duration } = opts;
  let toast = $('#toastMsg');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toastMsg';
    toast.setAttribute('aria-live', 'polite');
    toast.setAttribute('role', 'status');
    // Geometry (including how far above the bottom nav and the player bar it
    // sits) is in toast.css — a fixed inline offset cannot react to either bar.
    // Only the fade is written here, because it is toggled per message.
    toast.style.opacity = '0';
    document.body.appendChild(toast);
  }
  // Honor the error flag with a distinct (red) style; default is the neutral elevated style.
  if (isError) {
    toast.style.background = 'var(--error, #d33)';
    toast.style.color = '#fff';
    toast.style.border = '1px solid var(--error, #d33)';
  } else {
    toast.style.background = 'var(--bg-elevated)';
    toast.style.color = 'var(--text)';
    toast.style.border = '1px solid var(--border)';
  }
  clearTimeout(toast._timer);
  // The box outlives its message with opacity 0, so hiding also has to switch the
  // action off: an invisible Undo must not take a tap or a Tab stop.
  let btn = null;
  const hide = () => {
    toast.style.opacity = '0';
    if (btn) { btn.disabled = true; btn.style.pointerEvents = 'none'; }
  };
  if (actionLabel && typeof onAction === 'function') {
    toast.textContent = '';
    toast.style.display = 'flex';
    toast.style.alignItems = 'center';
    const span = document.createElement('span');
    span.textContent = msg;
    btn = document.createElement('button');
    btn.textContent = actionLabel;
    btn.style.cssText = 'margin-left:16px;background:none;border:none;color:var(--accent);font-weight:600;font-size:13px;cursor:pointer;padding:0;pointer-events:auto;';
    btn.addEventListener('click', () => {
      clearTimeout(toast._timer);
      hide();
      onAction();
    });
    toast.appendChild(span);
    toast.appendChild(btn);
  } else {
    toast.style.display = '';
    toast.textContent = msg;
  }
  toast.style.opacity = '1';
  toast._timer = setTimeout(hide, duration || (isError ? 5000 : 2000));
}

// ── Browser Notifications ──
export function requestNotificationPermission() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    store.notificationsEnabled = true;
  } else if (Notification.permission !== 'denied') {
    Notification.requestPermission().then(p => { store.notificationsEnabled = p === 'granted'; });
  }
}

// ── History Navigation Helper ──
// Every history.back() answers with its own popstate, later. Two layers closed in one
// go used to share a single "ignore the next one" flag, so the second popstate was taken
// for a user's Back and closed whatever lay underneath. Only one traversal is therefore
// in flight at a time; the closes that arrive meanwhile are added up and go out together
// once it lands (engines differ in whether they merge back-to-back calls, go(-n) is one).
let _backsWaiting = 0;
export function historyBack() {
  if (store._ignorePopstate) { _backsWaiting++; return; }
  store._ignorePopstate = true;
  history.back();
}

// Scroll to the top once the closes above are through: a traversal restores the scroll
// position of the entry it lands on, after any scrollTo() made before it. The restore may
// come before or after the popstate, hence the second one in the next frame.
let _topWhenSettled = false;
export function scrollTopAfterBack() {
  window.scrollTo(0, 0);
  _topWhenSettled = store._ignorePopstate;
}

// Resolves once no historyBack() is on its way: a pushState made earlier would land
// under the traversal and be lost.
let _onSettled = [];
export function historySettled() {
  return store._ignorePopstate ? new Promise((done) => _onSettled.push(done)) : Promise.resolve();
}

// For the router's popstate handler: true when the event answers historyBack().
export function ownPopstate() {
  if (!store._ignorePopstate) return false;
  store._ignorePopstate = false;
  if (_backsWaiting) {
    const n = _backsWaiting;
    _backsWaiting = 0;
    store._ignorePopstate = true;
    history.go(-n);
    return true;
  }
  if (_topWhenSettled) {
    _topWhenSettled = false;
    window.scrollTo(0, 0);
    requestAnimationFrame(() => window.scrollTo(0, 0));
  }
  _onSettled.splice(0).forEach((done) => done());
  return true;
}

// ── Dialog layers ──
// Every full-screen dialog pushes a history entry, so hardware Back closes the
// dialog instead of navigating the page underneath it, and registers the one
// path that closes it *and settles the Promise its caller is awaiting*. The
// router only ever reads the top of this stack: document order is the opposite
// of what Back needs — querySelector returns the oldest overlay, which with a
// picker underneath a nested input modal is the wrong one.
// The stack is created here because these helpers are its only writers.
const dialogStack = store.dialogStack || (store.dialogStack = []);

// True while a dialog of this kind is already up. Opening a second copy would
// push a second history entry over a modal nobody can see behind the first.
export function dialogOpen(kind) {
  return dialogStack.some(d => d.kind === kind);
}

// `root` (optional) is the dialog's element: it gets the dialog semantics, keeps Tab
// inside and hands focus back when it is removed (trapFocus).
export function pushDialog(entry, root) {
  dialogStack.push(entry);
  history.pushState({ layer: 'dialog' }, '');
  if (root) trapFocus(root, () => isTopDialog(entry));
}

// A dialog's document-level key handler must act only while the dialog is on top:
// Escape in a name prompt used to close the picker underneath it as well.
export function isTopDialog(entry) {
  return dialogStack[dialogStack.length - 1] === entry;
}

// Returns false when the entry is already gone, which is what makes every close
// path idempotent: a dialog that resolved once must not resolve again.
export function popDialog(entry, fromPopstate) {
  const i = dialogStack.lastIndexOf(entry);
  if (i === -1) return false;
  dialogStack.splice(i, 1);
  // On a Back press the entry is already popped by the browser; calling back()
  // again here would eat a second level of history.
  if (!fromPopstate) historyBack();
  return true;
}

// ── Focus without popping the on-screen keyboard on touch devices ──
// Calling .focus() on an <input>/<textarea> raises the virtual keyboard. That's
// jarring on a phone/tablet when it happens on its own — on load, on navigating to
// a screen, or when a modal opens the user didn't tap into. Only auto-focus when the
// primary pointer is fine (mouse/trackpad); on touch, the user taps the field when
// they actually want to type. Buttons don't need this (focusing a button opens no
// keyboard), so those .focus() calls are left as-is.
export function isFinePointer() {
  try { return !window.matchMedia || window.matchMedia('(pointer: fine)').matches; }
  catch { return true; }  // unknown → behave like before (focus)
}
export function autoFocus(el, { select = false } = {}) {
  if (!el || !isFinePointer()) return;
  try { el.focus(); if (select && typeof el.select === 'function') el.select(); } catch (e) {}
}

// Give focus back to where it was before a layer opened. A text field is left alone on
// touch, where focusing it would raise the keyboard.
function _focusBack(el) {
  if (!el || el === document.body || !el.isConnected || typeof el.focus !== 'function') return;
  if (/^(INPUT|TEXTAREA)$/.test(el.tagName) && !isFinePointer()) return;
  try { el.focus({ preventScroll: true }); } catch {}
}

const _FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';
function _tabStops(root) {
  return [...root.querySelectorAll(_FOCUSABLE)].filter(el => !el.disabled && el.tabIndex >= 0
    && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
}

// Keep Tab inside a modal element for as long as it is in the page, then return focus to
// the element that had it. It watches for the removal itself, so it also covers dialogs
// with several close paths and the router removing an overlay on Back. Call it after the
// element is in the document and before moving focus into it. pushDialog does it for
// dialogs on the stack; `isTop` defaults to "nothing on the stack is above me".
export function trapFocus(root, isTop = () => !dialogStack.length) {
  if (!root || typeof root.querySelectorAll !== 'function' || typeof MutationObserver === 'undefined') return;
  if (!root.getAttribute('role')) root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  const opener = document.activeElement;
  const onKey = (e) => {
    if (e.key !== 'Tab' || !isTop()) return;
    const stops = _tabStops(root);
    if (!stops.length) { e.preventDefault(); return; }
    const at = document.activeElement;
    const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
    if (at !== edge && root.contains(at)) return;
    e.preventDefault();
    (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
  };
  document.addEventListener('keydown', onKey, true);
  const gone = new MutationObserver(() => {
    if (root.isConnected) return;
    gone.disconnect();
    document.removeEventListener('keydown', onKey, true);
    // Only when removal dropped focus on <body>: the closer may have placed it already.
    if (!document.activeElement || document.activeElement === document.body) _focusBack(opener);
  });
  gone.observe(document.body, { childList: true });
}

// The same for panels that stay in the page and only slide away: call rememberFocus as
// the panel opens and returnFocus as it closes.
export function rememberFocus(panel) {
  if (!panel || (typeof panel.contains === 'function' && panel.contains(document.activeElement))) return;
  panel._opener = document.activeElement;
}
export function returnFocus(panel) {
  if (!panel) return;
  const opener = panel._opener;
  panel._opener = null;
  if (typeof panel.contains === 'function' && panel.contains(document.activeElement)) _focusBack(opener);
}

// ── Clickable things that are not buttons ──
// Make `el` a Tab stop that Enter and Space activate (default: click it). Put it on the
// text part of a row or card, not on the row: the row holds real buttons, and a button
// must not contain buttons; the click bubbles to the row's own handler. Space has to stop
// here because both player engines take it on document as play / pause.
export function keyActivate(el, onActivate) {
  if (!el) return;
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.addEventListener('keydown', (e) => {
    if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (onActivate) onActivate(e); else el.click();
  });
}

// ── Virtual keyboard: hide bottom nav + player bar when keyboard is open ──
export function initVirtualKeyboard() {
  const inputTags = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const app = document.getElementById('appContainer');

  if (window.visualViewport) {
    function adjust() {
      const offset = window.innerHeight - visualViewport.height - visualViewport.offsetTop;
      // Only consider keyboard open if viewport shrank significantly AND an input is focused
      const active = document.activeElement;
      const inputFocused = active && inputTags.has(active.tagName) && app && app.contains(active);
      document.body.classList.toggle('keyboard-open', offset > 150 && inputFocused);
    }
    visualViewport.addEventListener('resize', adjust);
    visualViewport.addEventListener('scroll', adjust);
  }
}

// Enter on a button of the dialog is that button's own click (Cancel cancels, Delete
// deletes). Only buttons inside: Enter pressed before focus has moved in would otherwise
// click the opener behind the dialog again.
function _isOwnButtonEnter(e, overlay) {
  const b = e.key === 'Enter' && e.target.closest && e.target.closest('button');
  return !!b && overlay.contains(b);
}

// ── Playlist Picker Modal ──
export function showPlaylistPicker(playlists, { multi = true } = {}) {
  if (dialogOpen('playlistPicker')) return Promise.resolve(multi ? [] : null);
  return new Promise((resolve) => {
    const selected = new Set();
    // Zero playlists is a supported state: the "+ New playlist" row is the whole
    // point of opening the picker then, so show a hint and drop the multi-select
    // "Add" button (it could never leave its disabled state).
    const isEmpty = !playlists.length;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.setAttribute('aria-label', 'Add to playlist');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;min-width:280px;max-width:400px;max-height:70vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.5);';
    modal.innerHTML = `
      <div style="font-size:15px;font-weight:600;margin-bottom:${isEmpty ? '8px' : '14px'};">Add to playlist${multi && !isEmpty ? 's' : ''}</div>
      ${isEmpty ? `<div style="font-size:12px;color:var(--text-muted);line-height:1.5;margin-bottom:10px;">You have no playlists yet — create one to add this to.</div>` : ''}
      <div style="overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:4px;">
        <div class="pl-pick-new" style="display:flex;align-items:center;gap:10px;padding:10px 12px;border:none;background:none;color:var(--text);border-radius:10px;cursor:pointer;text-align:left;transition:background .15s;">
          <div style="width:36px;height:36px;border-radius:6px;border:2px dashed var(--border);display:flex;align-items:center;justify-content:center;font-size:20px;color:var(--text-muted);flex-shrink:0;">+</div>
          <div style="min-width:0;flex:1;"><div style="font-size:13px;font-weight:500;">New playlist</div></div>
        </div>
        ${playlists.map((p, i) => `
          <label class="pl-pick-btn" data-pl-idx="${i}" style="display:flex;align-items:center;gap:10px;padding:10px 12px;border:none;background:none;color:var(--text);border-radius:10px;cursor:pointer;text-align:left;transition:background .15s;">
            ${multi ? `<input type="checkbox" data-pl-idx="${i}" style="width:16px;height:16px;accent-color:var(--accent);flex-shrink:0;">` : ''}
            ${p.image ? `<img src="${escAttr(p.image)}" style="width:36px;height:36px;border-radius:6px;object-fit:cover;">` : `<div style="width:36px;height:36px;border-radius:6px;background:var(--bg-elevated);display:flex;align-items:center;justify-content:center;font-size:16px;">&#9835;</div>`}
            <div style="min-width:0;flex:1;">
              <div style="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.name)}</div>
              <div style="font-size:11px;color:var(--text-muted);">${p.songCount || 0} tracks</div>
            </div>
          </label>`).join('')}
      </div>
      <div style="display:flex;gap:8px;margin-top:12px;">
        ${multi && !isEmpty ? `<button class="pl-pick-add" style="flex:1;padding:10px;border:none;background:var(--accent);color:#000;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;" disabled>Add</button>` : ''}
        <button class="pl-pick-cancel" style="flex:1;padding:10px;border:1px solid var(--border);background:none;color:var(--text-muted);border-radius:10px;cursor:pointer;font-size:13px;">Cancel</button>
      </div>
    `;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    const addBtn = modal.querySelector('.pl-pick-add');

    // Until this existed the picker closed itself with three copies of
    // `overlay.remove(); resolve(...)` and had no Escape key at all, so there
    // was nothing for the Back handler to call that would settle the Promise.
    const done = (val, fromPopstate) => {
      if (!popDialog(entry, fromPopstate)) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(val);
    };
    const entry = { kind: 'playlistPicker', cancel: (fromPopstate) => done(multi ? [] : null, fromPopstate) };
    const onKey = (e) => { if (e.key === 'Escape' && isTopDialog(entry)) { e.preventDefault(); done(multi ? [] : null); } };
    document.addEventListener('keydown', onKey);

    // "+ New playlist" row — create-and-pick-immediately in both modes. A
    // cancelled name modal keeps the picker open; a successful create closes it
    // and resolves with the fresh playlist (object in single mode, array of one
    // in multi mode).
    const newRow = modal.querySelector('.pl-pick-new');
    if (newRow) newRow.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = await showInputModal('New playlist', '', { okLabel: 'Create', placeholder: 'Playlist name' });
      if (!name) return; // cancelled → leave picker open
      try {
        const res = await apiJson('/api/library/playlist', { method: 'POST', body: { name } });
        const newPl = { id: res && res.id, name, songCount: 0 };
        done(multi ? [newPl] : newPl);
      } catch (err) {
        showToast(err.message || 'Failed to create playlist');
      }
    });

    if (multi) {
      // Checkbox logic
      modal.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        cb.addEventListener('change', () => {
          const idx = parseInt(cb.dataset.plIdx);
          if (cb.checked) selected.add(idx); else selected.delete(idx);
          if (addBtn) addBtn.disabled = selected.size === 0;
        });
      });
      if (addBtn) addBtn.addEventListener('click', () => {
        done([...selected].map(i => playlists[i]));
      });
    }

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay || e.target.closest('.pl-pick-cancel')) {
        done(multi ? [] : null);
      }
      // Single-select fallback (non-multi mode)
      if (!multi) {
        const btn = e.target.closest('.pl-pick-btn');
        if (btn) {
          done(playlists[parseInt(btn.dataset.plIdx)]);
        }
      }
    });
    // Hover style
    modal.querySelectorAll('.pl-pick-btn, .pl-pick-new').forEach(b => {
      b.addEventListener('mouseenter', () => b.style.background = 'rgba(255,255,255,.06)');
      b.addEventListener('mouseleave', () => b.style.background = 'none');
    });
    pushDialog(entry, overlay);
  });
}

// Inline text-input modal — a reliable replacement for window.prompt(), which
// browsers suppress after repeated dialogs ("don't allow this site to prompt").
// Resolves to the trimmed string, or null on cancel / empty.
export function showInputModal(title, defaultValue = '', { okLabel = 'OK', placeholder = '' } = {}) {
  if (dialogOpen('input')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;min-width:280px;max-width:420px;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.5);';
    modal.innerHTML = `
      <div style="font-size:15px;font-weight:600;margin-bottom:14px;">${esc(title)}</div>
      <input type="text" class="input-modal-field" placeholder="${esc(placeholder)}" aria-label="${escAttr(placeholder || title)}" style="padding:11px 12px;border:1px solid var(--border);background:var(--bg-elevated);color:var(--text);border-radius:10px;font-size:14px;outline:none;">
      <div style="display:flex;gap:8px;margin-top:14px;">
        <button class="input-modal-ok" style="flex:1;padding:10px;border:none;background:var(--accent);color:#000;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;">${esc(okLabel)}</button>
        <button class="input-modal-cancel" style="flex:1;padding:10px;border:1px solid var(--border);background:none;color:var(--text-muted);border-radius:10px;cursor:pointer;font-size:13px;">Cancel</button>
      </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const input = modal.querySelector('.input-modal-field');
    input.value = defaultValue || '';
    const done = (val, fromPopstate) => {
      if (!popDialog(entry, fromPopstate)) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(val);
    };
    const entry = { kind: 'input', cancel: (fromPopstate) => done(null, fromPopstate) };
    const submit = () => { const v = input.value.trim(); done(v || null); };
    const onKey = (e) => {
      if (!isTopDialog(entry) || _isOwnButtonEnter(e, overlay)) return;
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') { e.preventDefault(); done(null); }
    };
    document.addEventListener('keydown', onKey);
    modal.querySelector('.input-modal-ok').addEventListener('click', submit);
    modal.querySelector('.input-modal-cancel').addEventListener('click', () => done(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    pushDialog(entry, overlay);
    setTimeout(() => autoFocus(input, { select: true }), 30);
  });
}

// Richer playlist form modal: name input + description textarea. Resolves to
// { name, description } (description may be ""), or null on cancel / empty name.
// Enter in the name field submits; the textarea keeps normal newline behavior.
export function showPlaylistFormModal({ title = 'Playlist', name = '', description = '', okLabel = 'Save' } = {}) {
  if (dialogOpen('playlistForm')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;min-width:280px;max-width:420px;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.5);';
    modal.innerHTML = `
      <div style="font-size:15px;font-weight:600;margin-bottom:14px;">${esc(title)}</div>
      <input type="text" class="pl-form-name" placeholder="Playlist name" aria-label="Playlist name" style="padding:11px 12px;border:1px solid var(--border);background:var(--bg-elevated);color:var(--text);border-radius:10px;font-size:14px;outline:none;">
      <textarea class="pl-form-desc" rows="3" placeholder="Description (optional)" aria-label="Description (optional)" style="margin-top:10px;padding:11px 12px;border:1px solid var(--border);background:var(--bg-elevated);color:var(--text);border-radius:10px;font-size:14px;outline:none;resize:vertical;font-family:inherit;"></textarea>
      <div style="display:flex;gap:8px;margin-top:14px;">
        <button class="pl-form-ok" style="flex:1;padding:10px;border:none;background:var(--accent);color:#000;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;">${esc(okLabel)}</button>
        <button class="pl-form-cancel" style="flex:1;padding:10px;border:1px solid var(--border);background:none;color:var(--text-muted);border-radius:10px;cursor:pointer;font-size:13px;">Cancel</button>
      </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const nameEl = modal.querySelector('.pl-form-name');
    const descEl = modal.querySelector('.pl-form-desc');
    nameEl.value = name || '';
    descEl.value = description || '';
    const done = (val, fromPopstate) => {
      if (!popDialog(entry, fromPopstate)) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(val);
    };
    const entry = { kind: 'playlistForm', cancel: (fromPopstate) => done(null, fromPopstate) };
    const submit = () => {
      const n = nameEl.value.trim();
      if (!n) { autoFocus(nameEl); return; } // name is required — keep the modal open
      done({ name: n, description: descEl.value.trim() });
    };
    const onKey = (e) => {
      if (!isTopDialog(entry)) return;
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      else if (e.key === 'Enter' && e.target === nameEl) { e.preventDefault(); submit(); }
    };
    document.addEventListener('keydown', onKey);
    modal.querySelector('.pl-form-ok').addEventListener('click', submit);
    modal.querySelector('.pl-form-cancel').addEventListener('click', () => done(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    pushDialog(entry, overlay);
    setTimeout(() => autoFocus(nameEl, { select: true }), 30);
  });
}

// Confirmation modal — replaces window.confirm(). Resolves true (OK) / false
// (cancel/escape/backdrop). The OK button uses the danger (red) style by default.
export function showConfirmModal(title, message = '', { okLabel = 'Delete', danger = true } = {}) {
  if (dialogOpen('confirm')) return Promise.resolve(false);
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;min-width:280px;max-width:420px;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.5);';
    const okBg = danger ? 'var(--danger-fill)' : 'var(--accent)';
    const okColor = danger ? '#fff' : '#000';
    modal.innerHTML = `
      <div style="font-size:15px;font-weight:600;margin-bottom:${message ? '10px' : '14px'};">${esc(title)}</div>
      ${message ? `<div style="font-size:13px;color:var(--text-muted);line-height:1.5;white-space:pre-line;">${esc(message)}</div>` : ''}
      <div style="display:flex;gap:8px;margin-top:16px;">
        <button class="confirm-ok" style="flex:1;padding:10px;border:none;background:${okBg};color:${okColor};border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;">${esc(okLabel)}</button>
        <button class="confirm-cancel" style="flex:1;padding:10px;border:1px solid var(--border);background:none;color:var(--text-muted);border-radius:10px;cursor:pointer;font-size:13px;">Cancel</button>
      </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const done = (val, fromPopstate) => {
      if (!popDialog(entry, fromPopstate)) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(val);
    };
    const entry = { kind: 'confirm', cancel: (fromPopstate) => done(false, fromPopstate) };
    // A danger confirm is the one dialog with no undo behind it (deleting a
    // playlist), so neither the resting focus nor a stray Enter may be the
    // destructive answer. The harmless dialogs keep Enter as OK.
    const onKey = (e) => {
      if (!isTopDialog(entry) || _isOwnButtonEnter(e, overlay)) return;
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); done(!danger); }
    };
    document.addEventListener('keydown', onKey);
    modal.querySelector('.confirm-ok').addEventListener('click', () => done(true));
    modal.querySelector('.confirm-cancel').addEventListener('click', () => done(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    pushDialog(entry, overlay);
    setTimeout(() => { modal.querySelector(danger ? '.confirm-cancel' : '.confirm-ok').focus(); }, 30);
  });
}
