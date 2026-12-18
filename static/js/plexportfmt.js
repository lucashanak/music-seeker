// plexportfmt.js — a playlist as text or CSV for someone who uses another
// service (Spotify has no import of its own; a transfer site such as
// TuneMyMusic reads either). Pure functions, node-tested
// (tests/js/plexport.test.mjs); the dialog is plexport.js.

function _dur(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  if (!s) return '';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function _clean(v) {
  // One line per track: a newline inside a title would split it in two.
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim();
}

/** "Artist - Title", one track per line, in playlist order. */
export function playlistAsText(tracks) {
  return (tracks || [])
    .map(t => {
      const name = _clean(t && t.name);
      const artist = _clean(t && t.artist);
      if (!name) return '';
      return artist ? `${artist} - ${name}` : name;
    })
    .filter(Boolean)
    .join('\n') + '\n';
}

function _csvCell(v) {
  const s = _clean(v);
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV with a header row; the ISRC lets the other side find the exact recording. */
export function playlistAsCsv(tracks) {
  const rows = [['Track name', 'Artist name', 'Album', 'ISRC', 'Duration']];
  for (const t of tracks || []) {
    if (!t || !_clean(t.name)) continue;
    rows.push([t.name, t.artist, t.album, t.isrc, _dur(t.duration_ms)]);
  }
  return rows.map(r => r.map(_csvCell).join(',')).join('\r\n') + '\r\n';
}

/** A file name that is safe on every system, from the playlist's name. */
export function exportFileName(name, ext) {
  const clean = _clean(name)
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ');
  // Cut by code point (an emoji is two UTF-16 units), then trim what the cut left.
  const base = Array.from(clean).slice(0, 80).join('').replace(/^[ .]+|[ .]+$/g, '') || 'playlist';
  return `${base}.${ext}`;
}

/** How many tracks the export holds, and how many of them carry an ISRC. */
export function exportStats(tracks) {
  const list = (tracks || []).filter(t => t && _clean(t.name));
  return { total: list.length, isrc: list.filter(t => t.isrc).length };
}
