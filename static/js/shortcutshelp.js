// shortcutshelp.js — the "Keyboard shortcuts" dialog (PLAYER-11).
//
// Opened by "?" anywhere outside a field and a dialog, and by the button in
// Settings › Playback. The rows come from shortcuts.js; the dialog goes on the dialog
// stack like every other (Back and Escape close it, Tab stays inside).

import { store } from './store.js';
import { $, esc, pushDialog, popDialog, isTopDialog } from './utils.js';
import { shortcutList, SHORTCUT_NOTES, isHelpKey } from './shortcuts.js';

const KBD = 'display:inline-block;min-width:22px;padding:2px 7px;margin:0 2px;border:1px solid var(--border);'
  + 'border-bottom-width:2px;border-radius:6px;background:var(--bg-input);font-family:inherit;font-weight:600;font-size:12px;line-height:1.5;'
  + 'text-align:center;color:var(--text);white-space:nowrap;';

let _open = null;   // the open dialog's close function

export function isShortcutsHelpOpen() { return !!_open; }

export function openShortcutsHelp() {
  if (_open) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay open dlg-overlay dlg-top shortcuts-overlay';
  const modal = document.createElement('div');
  modal.id = 'shortcutsHelp';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-labelledby', 'shortcutsHelpTitle');
  modal.className = 'dlg';
  const rows = shortcutList().map((r) => `<tr>
      <td style="padding:6px 12px 6px 0;white-space:nowrap;vertical-align:top;">${r.keys.map((k) => `<kbd style="${KBD}">${esc(k)}</kbd>`).join(' ')}</td>
      <td style="padding:6px 0;font-size:13px;color:var(--text);vertical-align:top;">${esc(r.what)}</td></tr>`).join('');
  modal.innerHTML = `
    <div id="shortcutsHelpTitle" class="dlg-title">Keyboard shortcuts</div>
    <table class="shortcuts-table" style="border-collapse:collapse;width:100%;"><tbody>${rows}</tbody></table>
    <ul style="margin:0;padding-left:18px;font-size:12px;color:var(--text-muted);line-height:1.5;">${SHORTCUT_NOTES.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
    <div class="dlg-actions"><button type="button" class="shortcuts-close dlg-btn">Close</button></div>`;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const done = (fromPopstate) => {
    if (!popDialog(entry, fromPopstate)) return;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    _open = null;
  };
  const entry = { kind: 'shortcuts', cancel: (fromPopstate) => done(fromPopstate) };
  const onKey = (e) => {
    if (!isTopDialog(entry)) return;
    if (e.key === 'Escape') { e.preventDefault(); done(); }
  };
  document.addEventListener('keydown', onKey);
  modal.querySelector('.shortcuts-close').addEventListener('click', () => done());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) done(); });
  _open = done;
  pushDialog(entry, modal);
  setTimeout(() => modal.querySelector('.shortcuts-close')?.focus(), 30);
}

export function init() {
  document.addEventListener('keydown', (e) => {
    const login = $('#loginScreen');
    if (!isHelpKey(e, {
      dialogOpen: !!(store.dialogStack && store.dialogStack.length),
      deskOpen: !!store.deskOpen,
      loggedIn: !login || login.style.display === 'none',
    })) return;
    e.preventDefault();
    openShortcutsHelp();
  });
  $('#settingShortcutsBtn')?.addEventListener('click', () => openShortcutsHelp());
}
