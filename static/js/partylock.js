// partylock.js — "Party lock": while it is on, a click on a track, an album or a playlist
// asks before it replaces the playing queue. It belongs to the device it is switched on at.
// Playback controls (pause, next/previous and the cover swipe, seek, volume) never ask.
//
// Callers keep the unlocked path synchronous (browsers want play() inside the tap):
//   if (shouldAsk() && !(await askReplace({ tracks, title }))) return;
//
// queue.js, contextmenu.js and the engines import this module, so they are loaded lazily.
import { store } from './store.js';
import { $, esc, showToast, showConfirmModal, dialogOpen, pushDialog, popDialog, isTopDialog } from './utils.js';
import { icon } from './icons.js';
import * as keepAwake from './keepawake.js';

const KEY = 'ms_party_lock';
const HOLD_MS = 1000;            // the same time as .fp-lock-btn.holding in player.css
const SETTLE_MS = 350;           // the second tap of a double tap must not answer the dialog
const TITLE = 'Party lock is on';

let _fallback = false;           // no storage: the lock holds until a reload

export function isOn() {
  try { return localStorage.getItem(KEY) === '1'; } catch { return _fallback; }
}

export function setOn(on) {
  _fallback = !!on;
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch {}
  if (on && keepAwake.supported()) keepAwake.setOn(true);
  window.dispatchEvent(new Event('partylockchange'));
}

export function shouldAsk() {
  return isOn() && !store.remoteTarget && !store.deskControlling
    && store.playerQueue.length > 0 && store.playerIndex >= 0;
}

const _count = (n) => `${n} track${n === 1 ? '' : 's'}`;

async function _playNext(tracks) {
  const { playNext } = await import('./contextmenu.js');
  await playNext(tracks);
}

async function _addToQueue(tracks) {
  const [q, { getPlayerModule }] = await Promise.all([import('./queue.js'), import('./player_active.js')]);
  const player = await getPlayerModule();
  const rows = tracks.map((t) => ({ ...t }));   // a queue row carries marks of its own
  // addToQueue would write them into a named playlist that is playing.
  if (!q.addOutsidePlaylist(rows)) player.addToQueue(rows);
  showToast(`Added ${_count(rows.length)} to the queue`);
}

/** May the caller replace the queue? "Play next" and "Add to queue" are carried out here
 *  and answer false. `tracks` null = not known yet (a radio): only replace or cancel. */
export function askReplace({ tracks = null, title = '' } = {}) {
  if (!shouldAsk()) return Promise.resolve(true);
  if (dialogOpen('partylock')) return Promise.resolve(false);
  const known = !!(tracks && tracks.length);
  const name = title || (known && tracks.length === 1 && tracks[0].name) || '';
  const n = known && tracks.length > 1 ? _count(tracks.length) : '';
  const what = !name || name === n ? (n ? `Playing ${n}` : 'This') : `“${name}”${n && ` (${n})`}`;
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open dlg-overlay dlg-top';
    overlay.setAttribute('aria-label', TITLE);
    const modal = document.createElement('div');
    modal.className = 'dlg';
    modal.innerHTML = `
      <div class="dlg-title">${TITLE}</div>
      <div class="dlg-text">${esc(what)} would replace the queue. What plays now goes on unless you replace it.</div>
      <div class="dlg-actions dlg-stack">
        ${known ? `<button class="plock-next dlg-btn dlg-btn-primary">Play next</button>
        <button class="plock-add dlg-btn">Add to queue</button>` : ''}
        <button class="plock-replace dlg-btn dlg-btn-quiet-danger">Replace the queue</button>
        <button class="plock-cancel dlg-btn">Cancel</button>
      </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    const opened = Date.now();
    const done = async (val, { fromPopstate, work } = {}) => {
      if (!popDialog(entry, fromPopstate)) return;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (work) {
        try { await work(tracks); } catch { showToast('Could not add to the queue', true); }
      }
      resolve(val);
    };
    const entry = { kind: 'partylock', cancel: (fromPopstate) => done(false, { fromPopstate }) };
    const onKey = (e) => {
      if (!isTopDialog(entry)) return;
      if (e.key === 'Escape') { e.preventDefault(); done(false); return; }
      if (e.key !== 'Enter') return;
      // The Enter that opened the dialog, still held down.
      if (e.repeat) { e.preventDefault(); return; }
      if (e.target?.closest?.('button') && overlay.contains(e.target)) return;   // its own click
      e.preventDefault();
      done(false, known ? { work: _playNext } : {});
    };
    document.addEventListener('keydown', onKey);
    const early = (e) => e.detail > 0 && Date.now() - opened < SETTLE_MS;
    const on = (cls, val, work) => modal.querySelector(cls)
      ?.addEventListener('click', (e) => { if (!early(e)) done(val, { work }); });
    if (known) {
      on('.plock-next', false, _playNext);
      on('.plock-add', false, _addToQueue);
    }
    on('.plock-replace', true);
    on('.plock-cancel', false);
    overlay.addEventListener('click', (e) => { if (e.target === overlay && !early(e)) done(false); });
    pushDialog(entry, overlay);
    setTimeout(() => modal.querySelector(known ? '.plock-next' : '.plock-cancel')?.focus(), 30);
  });
}

/** Leaving the playing track for another row or another device, or by removing its own row.
 *  A danger confirm on purpose: the resting focus and Enter are Cancel. */
export function askSkip({ title = '', okLabel = 'Play now' } = {}) {
  if (!shouldAsk()) return Promise.resolve(true);
  return showConfirmModal(TITLE, `${title ? `“${title}”: ` : ''}the track playing now would stop at once.`, { okLabel, settleMs: SETTLE_MS });
}

export function askClear() {
  if (!shouldAsk()) return Promise.resolve(true);
  return showConfirmModal(TITLE, 'Clearing the queue stops the music.', { okLabel: 'Clear the queue', settleMs: SETTLE_MS });
}

// ── The padlock in the full player and the mark in the player bar ──

function _paint() {
  const on = isOn();
  const mark = $('#playerLock');
  if (mark) mark.hidden = !on;
  const b = $('#fpPartyLock');
  if (!b) return;
  b.innerHTML = icon(on ? 'lock' : 'unlock', 20);
  b.classList.toggle('active', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? 'Party lock is on: hold to unlock' : 'Party lock: ask before anything replaces the queue';
}

function _switchOn() {
  setOn(true);
  // The phone layout never holds the screen (fpinfo.js).
  const awake = keepAwake.supported() && $('#fullPlayer')?.dataset.fpLayout !== 'phone';
  showToast('Party lock is on: nothing replaces the queue without asking'
    + (awake ? '. The screen stays on while music plays here' : ''), false, { duration: 4000 });
}

function _unlock() {
  setOn(false);
  showToast('Party lock is off');
}

export function init() {
  _paint();
  window.addEventListener('partylockchange', _paint);
  window.addEventListener('storage', (e) => { if (e.key === KEY) _paint(); });   // another tab
  const b = $('#fpPartyLock');
  if (!b) return;
  let timer = null;
  let unlocked = false;          // by this very press: its click must not lock again
  const stop = () => {
    clearTimeout(timer);
    timer = null;
    b.classList.remove('holding');
  };
  b.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    stop();
    unlocked = false;
    if (!isOn()) return;
    b.classList.add('holding');
    timer = setTimeout(() => { stop(); unlocked = true; _unlock(); }, HOLD_MS);
  });
  // Here and not on click: a touch held for half a second gets no click.
  b.addEventListener('pointerup', () => {
    if (!timer) return;
    stop();
    showToast('Hold to unlock');
  });
  b.addEventListener('pointercancel', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  b.addEventListener('click', async (e) => {
    const byKey = !e.detail;     // keyboard or a screen reader: there is nothing to hold
    if (unlocked && !byKey) { unlocked = false; return; }
    if (!isOn()) { _switchOn(); return; }
    if (byKey && await showConfirmModal('Unlock the queue?', 'Clicks will replace the queue again without asking.',
      { okLabel: 'Unlock', danger: false })) _unlock();
  });
}
