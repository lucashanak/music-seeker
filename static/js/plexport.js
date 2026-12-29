// plexport.js — "Share for Spotify": a playlist as a CSV file or as plain text
// for someone who does not use MusicSeeker. Spotify itself imports neither, so
// the dialog says how: a transfer site (TuneMyMusic, free up to 500 tracks)
// takes the file or the pasted text and builds the playlist in their account.
// The overlay sits at z-index 998, under the toast (999), so its messages show.
// Formats: plexportfmt.js. Opened from the playlist menu (library.js) and the
// playlist manager's panes (plmanager.js).

import { esc, showToast, dialogOpen, pushDialog, popDialog } from './utils.js';
import { apiJson } from './api.js';
import { ab } from './androidbridge.js';
import { playlistAsText, playlistAsCsv, exportFileName, exportStats } from './plexportfmt.js';

const BTN = 'padding:13px 12px;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;';
const PRIMARY = BTN + 'border:none;background:var(--accent);color:#000;';
const SECONDARY = BTN + 'border:1px solid var(--border);background:none;color:var(--text);';
const HINT = 'font-weight:400;opacity:.8;';

function _download(text, fileName) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function _copy(text, field) {
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    showToast('Track list copied');
  } catch {
    // No clipboard (permission, older WebView): show the text selected instead.
    field.value = text;
    field.style.display = '';
    field.focus();
    field.select();
    showToast('Could not reach the clipboard — the list is selected below', true);
  }
}

async function _share(name, text, csv, fileName) {
  try {
    const file = typeof File === 'function' ? new File([csv], fileName, { type: 'text/csv' }) : null;
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ title: name, files: [file] });
    } else {
      await navigator.share({ title: name, text });
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;   // the user closed the share sheet
    showToast('Sharing failed: ' + (e.message || ''), true);
  }
}

/** Open the export dialog for tracks already in hand. */
export function showPlaylistExport(name, tracks) {
  if (dialogOpen('export')) return;
  const stats = exportStats(tracks);
  if (!stats.total) { showToast('The playlist is empty'); return; }
  const text = playlistAsText(tracks);
  const csv = playlistAsCsv(tracks);
  const csvName = exportFileName(name, 'csv');
  // Neither the Android app's WebView nor the desktop app's has a download
  // handler; a blob link does nothing there (desktop/src-tauri/src/lib.rs).
  const canDownload = !ab() && !(window.__TAURI__ && window.__TAURI__.core);
  const canShare = typeof navigator.share === 'function';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay open plexport-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:998;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);padding:16px;';
  const modal = document.createElement('div');
  modal.className = 'plexport-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'Share playlist');
  modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;width:100%;max-width:440px;max-height:calc(100vh - 32px);overflow-y:auto;display:flex;flex-direction:column;gap:12px;box-shadow:0 16px 48px rgba(0,0,0,.5);';
  modal.innerHTML = `
    <div style="font-size:15px;font-weight:600;">Share “${esc(name)}”</div>
    <div style="font-size:13px;color:var(--text-muted);line-height:1.5;">
      For someone on Spotify (or another service): send them the file or the track list.
      Spotify cannot import it by itself — on
      <a class="plexport-tmm" href="https://www.tunemymusic.com/" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;">tunemymusic.com</a>
      they choose <i>Upload file</i> (for the file) or <i>Free text</i> (for the copied list)
      as the source and Spotify as the destination, and the playlist appears in their
      account. Free up to 500 tracks.
    </div>
    <div class="plexport-stats" style="font-size:12px;color:var(--text-dim);">
      ${stats.total} track${stats.total === 1 ? '' : 's'}${stats.isrc ? ` · ${stats.isrc} with an ISRC code, which helps find the exact recording` : ''}
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;">
      ${canDownload ? `<button type="button" class="plexport-csv" style="${PRIMARY}">Download file (CSV)<span style="${HINT}"> — for Upload file</span></button>` : ''}
      ${canShare ? `<button type="button" class="plexport-share" style="${canDownload ? SECONDARY : PRIMARY}">Share…<span style="${HINT}"> — the file, for Upload file</span></button>` : ''}
      <button type="button" class="plexport-copy" style="${SECONDARY}">Copy track list<span style="${HINT}"> — paste into Free text</span></button>
    </div>
    <textarea class="plexport-text" readonly style="display:none;width:100%;height:30vh;background:var(--bg-elevated);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px;font:12px/1.4 monospace;"></textarea>
    <button type="button" class="plexport-close" style="${BTN}border:none;background:none;color:var(--text-muted);font-weight:400;">Close</button>`;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const field = modal.querySelector('.plexport-text');
  const done = (fromPopstate) => {
    if (!popDialog(entry, fromPopstate)) return;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  const entry = { kind: 'export', cancel: (fromPopstate) => done(fromPopstate) };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(); } };
  document.addEventListener('keydown', onKey);
  const csvBtn = modal.querySelector('.plexport-csv');
  if (csvBtn) csvBtn.addEventListener('click', () => { _download(csv, csvName); showToast(`Downloading ${csvName}`); });
  const shareBtn = modal.querySelector('.plexport-share');
  if (shareBtn) shareBtn.addEventListener('click', () => _share(name, text, csv, csvName));
  modal.querySelector('.plexport-copy').addEventListener('click', () => _copy(text, field));
  modal.querySelector('.plexport-close').addEventListener('click', () => done());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) done(); });
  pushDialog(entry, modal);
  setTimeout(() => (csvBtn || shareBtn || modal.querySelector('.plexport-copy')).focus(), 30);
}

/** Load the playlist as the server holds it now, then open the dialog. */
export async function exportPlaylistById(id, name) {
  try {
    const d = await apiJson(`/api/library/playlist/${encodeURIComponent(id)}`);
    showPlaylistExport(name || d.name || 'Playlist', d.tracks || []);
  } catch (e) {
    showToast('Could not load the playlist: ' + (e.message || ''), true);
  }
}
