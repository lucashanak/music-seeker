// The toast after adding to one or more playlists. The server decides what was
// already there (`add-and-download` answers status "exists"; the batch and the copy
// by id count `existing`) — this only words it. Pure, node-tested
// (tests/js/playlist_dedupe.test.mjs).

// results: [{ name, exists }] — one per picked playlist, for one track.
export function singleAddMessage(results) {
  const added = results.filter(r => !r.exists).map(r => r.name);
  const already = results.filter(r => r.exists).map(r => r.name);
  if (!already.length) return `Added to ${added.join(', ')}`;
  if (!added.length) return `Already in ${already.join(', ')}`;
  return `Added to ${added.join(', ')} · already in ${already.join(', ')}`;
}

// results: [{ name, existing }] — one per picked playlist, for the same `total` tracks.
// `verb` is what the action is called ("Added", "Copied").
export function batchAddMessage(results, total, verb = 'Added') {
  const n = (k) => `${k} track${k === 1 ? '' : 's'}`;
  if (results.every(r => !r.existing)) {
    return `${verb} ${n(total)} to ${results.map(r => r.name).join(', ')}`;
  }
  return results.map(r => {
    const ex = r.existing || 0;
    if (!ex) return `${verb} ${n(total)} to ${r.name}`;
    if (ex >= total) return total === 1 ? `Already in ${r.name}` : `All ${n(total)} already in ${r.name}`;
    return `${verb} ${n(total - ex)} to ${r.name} (${ex} already there)`;
  }).join(' · ');
}
