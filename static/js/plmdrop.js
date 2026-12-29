// plmdrop.js — where a drop in the playlist manager puts a track (pure, node-tested).
//
// `beforeIdx` is the index (in the list as drawn) of the row the track is
// dropped before; null = after the last row. Answers the `to_index` for
// POST /api/library/playlist-transfer, or undefined for "nothing to do":
//   * same playlist: the place in the list WITHOUT the dragged row (null = end);
//   * other playlist: the place in that list (null = end).

export function dropIndex({ same, fromIdx, beforeIdx, fromLen, toLen }) {
  if (same) {
    const b = beforeIdx == null ? fromLen : beforeIdx;
    if (b === fromIdx || b === fromIdx + 1) return undefined;   // dropped on itself
    const at = b > fromIdx ? b - 1 : b;
    return at >= fromLen - 1 ? null : at;
  }
  return beforeIdx == null || beforeIdx >= toLen ? null : beforeIdx;
}

// How to undo a transfer between two playlists, from the server's answer `r`
// ({status, removed, to: [tracks]}). Answers {kind, at} or null:
//   * 'move'   — the track was moved: move the row at `at` of the target back;
//   * 'remove' — it was added to the target (Copy, or a Move that could not take
//                the original out): remove the row at `at` of the target;
//   * 'copy'   — it was already in the target and the Move only removed the
//                original: copy the target's row at `at` back into the source.
// `at` is the row holding the song nearest the drop place (null = the end).
export function undoPlan(r, songId, toIdx, mode) {
  if (!r || !songId) return null;
  const ids = (r.to || []).map(x => x && x.id);
  const want = toIdx == null ? ids.length - 1 : toIdx;
  let at = -1;
  ids.forEach((id, i) => { if (id === songId && (at < 0 || Math.abs(i - want) < Math.abs(at - want))) at = i; });
  if (at < 0) return null;
  const added = r.status !== 'already';
  // Putting the row back goes through a transfer, which the server skips ('already')
  // when the source still holds another row of the song: no Undo rather than a half one.
  const srcHas = (r.from || []).some(x => x && x.id === songId);
  if (mode === 'move' && r.removed && srcHas) return null;
  if (added && mode === 'move' && r.removed) return { kind: 'move', at };
  if (added) return { kind: 'remove', at };
  if (mode === 'move' && r.removed) return { kind: 'copy', at };
  return null;
}
