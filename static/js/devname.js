// devname.js — what another device of this user is called in the DJ desk and headphone
// UIs. Pure (no DOM, no store): cuesignal.deviceName passes the devices map in.
//
// The rule is the Devices popover's (devicelist.deviceLabel): the name from Settings,
// else the label the device reports from its user agent ("Chrome on Android"), else the
// id's first characters. A raw id (a 36-character UUID) is never shown.

/** The name of `id`: its name from Settings, then `given` (a name a message carried or
 *  the headphone setup remembered), then its label. The current name comes first: a
 *  remembered "Chrome on Android" must not hide the name the user gave it since. */
export function peerName(dev, id, given = '') {
  const d = dev || {};
  const fallback = `Device ${String(id || '').slice(0, 6)}`;
  // A remembered name that is only the old fallback ("Device 3f9a1c", saved with the
  // headphone setup) does not hide a better one the device reports now.
  const g = String(given || '').trim();
  return d.name || (g && g !== fallback ? g : '') || d.label || g || fallback;
}

/** Names for a list of devices in which no two read the same: a clash gets what the
 *  device plays now ("Chrome on Android — Get Lucky"), and if that does not tell them
 *  apart either, the id's first characters. Returns a Map id → text. */
export function distinctNames(ids, devices, nameOf = (id) => peerName((devices || {})[id], id)) {
  const all = devices || {};
  const out = new Map(ids.map((id) => [id, nameOf(id)]));
  const clashing = () => {
    const seen = new Map();
    for (const [id, n] of out) seen.set(n, [...(seen.get(n) || []), id]);
    return [...seen.values()].filter((g) => g.length > 1).flat();
  };
  for (const id of clashing()) {
    const tr = (all[id] || {}).track;
    if (tr && tr.name) out.set(id, `${out.get(id)} — ${tr.name}`);
  }
  // Then the shortest id prefix (from 4 characters) that tells the rest apart.
  const left = clashing();
  if (left.length) {
    const base = new Map(left.map((id) => [id, out.get(id)]));
    for (let n = 4; ; n++) {
      for (const id of left) out.set(id, `${base.get(id)} (${String(id).slice(0, n)})`);
      if (!clashing().length || left.every((id) => String(id).length <= n)) break;
    }
  }
  return out;
}
