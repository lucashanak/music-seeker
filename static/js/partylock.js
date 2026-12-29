// partylock.js — "Party lock": while it is on, a click on a track, an album or a playlist
// asks before it replaces the playing queue. It belongs to the device it is switched on at;
// a device controlling that one reads it from its state report (`party_lock`) and asks there.
// The controlled device itself never asks: a command must not wait for a dialog.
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

// The controlled device as it last reported itself; an older page sends no `party_lock`.
const _dev = (id = store.remoteTarget) => (id && (store.remoteDevices || {})[id]) || null;
const _devName = (id) => _dev(id)?.name || 'the other device';
const _lockedAt = (id) => _dev(id)?.party_lock === true;
const _hasMusic = (id) => !!(_dev(id)?.queue_len > 0 || _dev(id)?.track);

/** Under remote control the question is about the target's music: store.playerQueue is
 *  only a scratch list then. */
export function shouldAsk() {
  if (store.deskControlling) return false;
  if (store.remoteTarget) {
    return (isOn() || _lockedAt()) && (_hasMusic() || store.remoteQueue?.queue?.length > 0);
  }
  return isOn() && store.playerQueue.length > 0 && store.playerIndex >= 0;
}

/** Sending the music to device `id` would replace what a locked device plays. */
export const locksOut = (id) => _lockedAt(id) && _hasMusic(id);

// The answer was about the device controlled when the question opened.
function _stillThere(target) {
  if (store.remoteTarget === target) return true;
  showToast('Nothing done: the controlled device has changed');
  return false;
}

const REMOTE_MAX = 200;       // a controlled device takes no more rows in one command

// May the target append rows? Its addToQueue writes them into a named playlist it plays.
function _targetTakesRows() {
  if (!store.remoteQueue) return false;       // not known yet
  const pm = store.remoteQueue.playlist_mode;
  return !pm?.id || /^__(upnext|radio)_/.test(pm.name || '') || ['Up Next', 'Radio'].includes(pm.name);
}

const _count = (n) => `${n} track${n === 1 ? '' : 's'}`;

async function _playNext(tracks) {
  const { playNext } = await import('./contextmenu.js');
  await playNext(tracks);
}

async function _addToQueue(tracks) {
  const [q, { getPlayerModule }] = await Promise.all([import('./queue.js'), import('./player_active.js')]);
  const player = await getPlayerModule();
  if (store.remoteTarget && !_targetTakesRows()) {   // it started a playlist under the question
    showToast(`Not added: ${_devName()} is playing a playlist and would write into it`);
    return;
  }
  const rows = tracks.map((t) => ({ ...t }));   // a queue row carries marks of its own
  // addToQueue would write them into a named playlist that is playing.
  if (!q.addOutsidePlaylist(rows)) player.addToQueue(rows);
  showToast(`Added ${_count(rows.length)} to the queue${store.remoteTarget ? ` on ${_devName()}` : ''}`);
}

/** May the caller replace the queue? "Play next" and "Add to queue" are carried out here
 *  and answer false. `tracks` null = not known yet (a radio): only replace or cancel. */
export function askReplace({ tracks = null, title = '' } = {}) {
  if (!shouldAsk()) return Promise.resolve(true);
  if (dialogOpen('partylock')) return Promise.resolve(false);
  const target = store.remoteTarget;
  const known = !!(tracks && tracks.length);
  const next = known && !(target && tracks.length > REMOTE_MAX);
  const add = next && (!target || _targetTakesRows());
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
      <div class="dlg-text">${esc(what)} would replace the queue${target ? ` on ${esc(_devName())}. What plays there` : '. What plays'} now goes on unless you replace it.</div>
      <div class="dlg-actions dlg-stack">
        ${next ? '<button class="plock-next dlg-btn dlg-btn-primary">Play next</button>' : ''}
        ${add ? '<button class="plock-add dlg-btn">Add to queue</button>' : ''}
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
      if ((val || work) && !_stillThere(target)) { resolve(false); return; }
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
      done(false, next ? { work: _playNext } : {});
    };
    document.addEventListener('keydown', onKey);
    const early = (e) => e.detail > 0 && Date.now() - opened < SETTLE_MS;
    const on = (cls, val, work) => modal.querySelector(cls)
      ?.addEventListener('click', (e) => { if (!early(e)) done(val, { work }); });
    if (next) on('.plock-next', false, _playNext);
    if (add) on('.plock-add', false, _addToQueue);
    on('.plock-replace', true);
    on('.plock-cancel', false);
    overlay.addEventListener('click', (e) => { if (e.target === overlay && !early(e)) done(false); });
    pushDialog(entry, overlay);
    setTimeout(() => modal.querySelector(next ? '.plock-next' : '.plock-cancel')?.focus(), 30);
  });
}

async function _confirm(text, okLabel) {
  const target = store.remoteTarget;
  return await showConfirmModal(TITLE, text, { okLabel, settleMs: SETTLE_MS }) && _stillThere(target);
}

/** Leaving the playing track for another row or another device, or by removing its own row.
 *  `sendTo`: the device the music is about to be sent to.
 *  A danger confirm on purpose: the resting focus and Enter are Cancel. */
export function askSkip({ title = '', okLabel = 'Play now', sendTo = null } = {}) {
  if (locksOut(sendTo)) return _confirm(`What plays on ${_devName(sendTo)} would be replaced at once.`, okLabel);
  if (!shouldAsk()) return Promise.resolve(true);
  const where = store.remoteTarget ? ` on ${_devName()}` : '';
  return _confirm(`${title ? `“${title}”: ` : ''}the track playing now${where} would stop at once.`, okLabel);
}

export function askClear() {
  if (!shouldAsk()) return Promise.resolve(true);
  return _confirm('Clearing the queue stops the music.', 'Clear the queue');
}

// ── The padlock in the full player and the mark in the player bar ──

// Locked only at the controlled device: nothing to unlock here.
const _onlyThere = () => !isOn() && _lockedAt();
const _sayThere = () => showToast(`Locked on ${_devName()}. Unlock it there`);

let _painted = '';
/** remote.js calls it with every report of the controlled device: only a change is drawn. */
export function paintLock() {
  const own = isOn(), there = _lockedAt(), on = own || there;
  const name = store.remoteTarget ? _devName() : '';
  const key = `${own}|${there}|${name}`;
  if (key === _painted) return;
  _painted = key;
  const where = !name ? '' : ` ${own ? 'on this device' : ''}${own && there ? ' and ' : ''}${there ? `on ${name}` : ''}`;
  const mark = $('#playerLock');
  if (mark) {
    mark.hidden = !on;
    mark.title = `Party lock is on${where}`;
    mark.setAttribute('aria-label', mark.title);
  }
  const b = $('#fpPartyLock');
  if (!b) return;
  b.innerHTML = icon(on ? 'lock' : 'unlock', 20);
  b.classList.toggle('active', on);
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = !on ? 'Party lock: ask before anything replaces the queue'
    : `Party lock is on${where}: ${own ? `hold to unlock${there ? ' this device' : ''}` : 'unlock it there'}`;
}

function _switchOn() {
  setOn(true);
  // The phone layout never holds the screen (fpinfo.js).
  const awake = !store.remoteTarget && keepAwake.supported() && $('#fullPlayer')?.dataset.fpLayout !== 'phone';
  showToast('Party lock is on: nothing replaces the queue without asking'
    + (awake ? '. The screen stays on while music plays here' : ''), false, { duration: 4000 });
}

function _unlock() {
  setOn(false);
  showToast(_lockedAt() ? `Party lock is off here, still on at ${_devName()}` : 'Party lock is off');
}

export function init() {
  paintLock();
  window.addEventListener('partylockchange', paintLock);
  window.addEventListener('storage', (e) => { if (e.key === KEY) paintLock(); });   // another tab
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
    if (!unlocked && _onlyThere()) { _sayThere(); return; }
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
    if (_onlyThere()) { if (byKey) _sayThere(); return; }
    if (!isOn()) { _switchOn(); return; }
    if (byKey && await showConfirmModal('Unlock the queue?', 'Clicks will replace the queue again without asking.',
      { okLabel: 'Unlock', danger: false })) _unlock();
  });
}
