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

const _exact = (s) => String(s || '').normalize('NFC').trim().toLowerCase();

/** The row of playlist `plId` that is `item`, nearest to `guess`: { index, id }, or null
 *  when the playlist does not hold it. The queue's idea of the index can be off: a row
 *  removed from the queue only (its ✕) is still in the playlist. By song id first; a row
 *  added from search or recommendations keeps the provider's id in the queue, so then by
 *  exact name and artist — never loosely: a remix would answer for the original. */
export async function findRow(api, plId, item, guess) {
  const pl = await api(`/api/library/playlist/${encodeURIComponent(plId)}`);
  const rows = (pl && pl.tracks) || [];
  const nearest = (same) => {
    let best = -1;
    rows.forEach((t, i) => {
      if (same(t) && (best < 0 || Math.abs(i - guess) < Math.abs(best - guess))) best = i;
    });
    return best;
  };
  const id = item.id != null ? String(item.id) : '';
  const name = _exact(item.name), artist = _exact(item.artist);
  let at = id ? nearest((t) => String(t.id) === id) : -1;
  if (at < 0 && name) at = nearest((t) => _exact(t.name) === name && _exact(t.artist) === artist);
  return at < 0 ? null : { index: at, id: String(rows[at].id) };
}

/**
 * Remove `item` (playlist row `at` of `pl`) from the playlist.
 * `onChange()` is called after the queue row's mark changed (render + save).
 * Resolves true when the server removed the row.
 */
export async function removePlayingFromPlaylist({ api, toast, pl, at, item, cleanName, cleanArtist, onChange }) {
  if (!pl || !item || at == null || at < 0) { toast('Not in this playlist'); return false; }
  let id = item.id != null && item.id !== '' ? String(item.id) : '';
  let unread = false;
  if (id) {
    let found = { index: at, id };
    try { found = await findRow(api, pl.id, item, at); } catch { unread = true; /* the row as given */ }
    // Not "is not in": a row spelled differently there ("(feat. …)") is not matched.
    if (!found) {
      toast(`Nothing removed: ${pl.name} has no track named exactly "${_title(item)}". If it is spelled differently there, remove it in Library`, true);
      return false;
    }
    at = found.index;
    id = found.id;   // the playlist's own id, for the remove and for Undo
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
    if (unread) toast(`Could not read ${pl.name} — nothing removed`, true);
    else if (e && e.status === 409) toast(`${pl.name} changed meanwhile — nothing removed`, true);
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
