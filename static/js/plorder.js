// plorder.js — what one drag in the queue means for the named playlist behind it. Pure.
//
// The playlist is only ever REORDERED, by song id: the result is a permutation of what
// the server holds, so no row can be lost and none is added. Only the dragged row
// moves: it goes right after the playlist track it now follows in the queue (or before
// the first one it precedes). Every other row keeps its place — also one the queue no
// longer shows ("Remove from queue") or whose queue row cannot be matched.

const exact = (s) => String(s || '').normalize('NFC').trim().toLowerCase();
const loose = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s(feat|ft)\b\.?.*$/, ' ').replace(/[^\p{L}\p{N}]+/gu, '');

// An online track is often spelled differently in Navidrome. A wrong pair here can
// only misplace a row, never remove one.
const LOOSE = (row, t) => {
  const a = loose(row.artist), b = loose(t.artist);
  return !!loose(row.name) && loose(row.name) === loose(t.name) && !!a && !!b && (a.includes(b) || b.includes(a));
};

const PASSES = [
  (row, t) => !!row.id && String(row.id) === String(t.id),
  (row, t) => exact(row.name) === exact(t.name) && exact(row.artist) === exact(t.artist),
  LOOSE,
];

/** Which server row each queue row is: Map(row → index). The desk's own rows
 *  (`desk`) only take what no other row claimed. */
export function matchRows(rows, tracks) {
  const at = new Map(), taken = new Set();
  for (const desk of [false, true]) {
    for (const same of PASSES) {
      // A desk row is unmarked by its match, and its ✕ then removes by name: an id or
      // the exact name and artist only.
      if (desk && same === LOOSE) continue;
      for (const row of rows) {
        if (!row || !!row.desk !== desk || at.has(row)) continue;
        const i = tracks.findIndex((t, j) => !taken.has(j) && same(row, t));
        if (i >= 0) { at.set(row, i); taken.add(i); }
      }
    }
  }
  return at;
}

/** The playlist's song ids after `moved` was dragged to where it is in `rows`, or
 *  null when the dragged row is not in the playlist. */
export function orderAfterMove(rows, moved, tracks, at = matchRows(rows, tracks)) {
  const m = at.get(moved);
  if (m == null) return null;
  const ids = tracks.map((t) => t.id);
  const pos = rows.indexOf(moved);
  const before = rows.slice(0, pos).reverse().find((r) => at.has(r));
  const after = rows.slice(pos + 1).find((r) => at.has(r));
  if (!before && !after) return ids;
  const rest = ids.map((id, i) => i).filter((i) => i !== m);
  const to = before ? rest.indexOf(at.get(before)) + 1 : rest.indexOf(at.get(after));
  rest.splice(to, 0, m);
  return rest.map((i) => ids[i]);
}
