// plremove.js — "Remove from playlist" for the track that is playing (both engines).
//
// The row is named by (index, song id) — never by name: remove-by-name picks the first
// fuzzy match, so with a song in the playlist twice the server chose the row. The
// playing track keeps playing: its queue row stays and is marked `desk` (a queue row
// that is not a row of the playlist — mirrorIndex skips it, the queue's ✕ does not
// mirror it), so later rows still map to their playlist index. The toast offers Undo:
// the song goes back at the index it had.
//
// No DOM and no module state: the engines pass `api` (apiJson) and `toast` (showToast).

const _title = (item) => String((item && item.name) || 'Track');

/** Put `id` back at playlist row `at`: append it, then move the appended row up by
 *  song id against the list just read (409 when it changed meanwhile). */
export async function restoreAt(api, plId, id, at, { append = true } = {}) {
  const base = `/api/library/playlist/${encodeURIComponent(plId)}`;
  if (append) {
    const res = await api(`${base}/tracks`, { method: 'PUT', body: { song_ids: [String(id)] } });
    if (res && !res.added && res.existing) return 'exists';
  }
  const pl = await api(base);
  const read = ((pl && pl.tracks) || []).map((t) => String(t.id));
  const last = read.lastIndexOf(String(id));
  if (last < 0) return 'missing';
  const to = Math.max(0, Math.min(at, read.length - 1));
  if (last === to) return 'ok';
  const order = read.slice();
  order.splice(last, 1);
  order.splice(to, 0, String(id));
  await api(`${base}/reorder`, { method: 'PUT', body: { song_ids: order, read_ids: read } });
  return 'ok';
}

/** The row of playlist `plId` that holds song `id`, nearest to `guess`; -1 when the
 *  playlist does not hold it. The queue's idea of the index can be off: a row removed
 *  from the queue only (its ✕) is still in the playlist. */
export async function findRow(api, plId, id, guess) {
  const pl = await api(`/api/library/playlist/${encodeURIComponent(plId)}`);
  const ids = ((pl && pl.tracks) || []).map((t) => String(t.id));
  let best = -1;
  ids.forEach((x, i) => {
    if (x === id && (best < 0 || Math.abs(i - guess) < Math.abs(best - guess))) best = i;
  });
  return best;
}

/**
 * Remove `item` (playlist row `at` of `pl`) from the playlist.
 * `onChange()` is called after the queue row's mark changed (render + save).
 * Resolves true when the server removed the row.
 */
export async function removePlayingFromPlaylist({ api, toast, pl, at, item, cleanName, cleanArtist, onChange }) {
  if (!pl || !item || at == null || at < 0) { toast('Not in this playlist'); return false; }
  const id = item.id != null && item.id !== '' ? String(item.id) : '';
  if (id) {
    let found = at;
    try { found = await findRow(api, pl.id, id, at); } catch { /* unread: the index as given */ }
    if (found < 0) { toast(`"${_title(item)}" is not in ${pl.name}`, true); return false; }
    at = found;
  }
  try {
    if (id) {
      try {
        await api('/api/library/playlist-remove', {
          method: 'POST', body: { playlist_id: String(pl.id), index: at, song_id: id },
        });
      } catch (e) {
        // A playlist the manager does not count as the caller's own (403): the exact
        // index still names the row.
        if (!e || e.status !== 403) throw e;
        await api(`/api/library/playlist/${encodeURIComponent(pl.id)}/remove-by-name`, {
          method: 'POST', body: { name: cleanName, artist: cleanArtist, index: at },
        });
      }
    } else {
      await api(`/api/library/playlist/${encodeURIComponent(pl.id)}/remove-by-name`, {
        method: 'POST', body: { name: cleanName, artist: cleanArtist, index: at },
      });
    }
  } catch (e) {
    if (e && e.status === 409) toast(`${pl.name} changed meanwhile — nothing removed`, true);
    else toast('Failed: ' + ((e && e.message) || ''), true);
    return false;
  }
  item.desk = true;
  try { onChange && onChange(); } catch {}
  const undo = async () => {
    try {
      let sid = id;
      let append = true;
      if (!sid) {
        const r = await api(`/api/library/playlist/${encodeURIComponent(pl.id)}/add-by-name`, {
          method: 'POST', body: { name: cleanName, artist: cleanArtist },
        });
        sid = r && r.song_id ? String(r.song_id) : '';
        if (!sid) throw new Error('not in the library');
        if (r.skipped) { toast(`Already in ${pl.name}`); return; }
        append = false;   // add-by-name appended it; only the move is left
      }
      const how = await restoreAt(api, pl.id, sid, at, { append });
      if (how === 'exists') { toast(`Already in ${pl.name}`); return; }
      delete item.desk;
      try { onChange && onChange(); } catch {}
      toast(`Restored to ${pl.name}`);
    } catch (e) {
      toast('Undo failed: ' + ((e && e.message) || ''), true);
    }
  };
  toast(`Removed "${_title(item)}" from ${pl.name}`, false,
    { actionLabel: 'Undo', onAction: undo, duration: 8000 });
  return true;
}
