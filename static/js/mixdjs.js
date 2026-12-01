// mixdjs.js — the DJs row above mix search results: DJs the sites found for the query
// (Mixcloud, hearthis.at — GET /api/mixes/djs) joined with the uploaders of the mix
// results already on screen (the only DJ source SoundCloud and YouTube give us), folded
// when the same name turns up on several sites. Pure: no DOM, no imports, so node can
// test it (tests/js/mix_djs.test.mjs).

/** A DJ's identity on one site. */
export const djKey = (d) => `${d.source}/${d.user_id}`;

const nameKey = (s) => String(s || '').normalize('NFC').trim().toLocaleLowerCase();

/** A YouTube result with no channel id (no `uploader_id`) has no page to open. */
function listable(it) {
  if (!it || !it.uploader_id || !it.source) return false;
  if (it.source === 'youtube') return /^UC[A-Za-z0-9_-]{22}$/.test(it.uploader_id);
  return true;
}

/**
 * The uploaders of `results`, one entry per (site, DJ), most mixes first. Copies of a set
 * folded under `also` are not uploaders of their own here: the row's own site is.
 */
export function deriveDjs(results) {
  const by = new Map();
  for (const it of results || []) {
    if (!listable(it)) continue;
    const d = { source: it.source, source_label: it.source_label || it.source, user_id: it.uploader_id,
      name: it.uploader || it.uploader_id, image: '', url: it.uploader_url || '', followers: 0, uploads: 0, inResults: 0 };
    const k = djKey(d);
    const cur = by.get(k) || d;
    cur.inResults += 1;
    by.set(k, cur);
  }
  return [...by.values()].sort((a, b) => b.inResults - a.inResults);
}

/**
 * Cards for the row: the sites' own answers first (their order is the site's relevance),
 * then uploaders of the results not already there, at most `max`. A (site, id) is one card;
 * entries with the exact same name (case and accents as typed, trimmed) fold into the one with
 * the most followers, the others kept in `also`. `sources` limits to the switched-on sites.
 */
export function mergeDjs(serverDjs, results, { max = 12, sources = null } = {}) {
  const on = (d) => !sources || sources.includes(d.source);
  const seen = new Map();
  const list = [];
  for (const d of [...(serverDjs || []), ...deriveDjs(results)]) {
    if (!d || !d.user_id || !on(d)) continue;
    const k = djKey(d);
    const dup = seen.get(k);
    if (dup) { dup.inResults = Math.max(dup.inResults || 0, d.inResults || 0); continue; }
    const e = { ...d, also: [] };
    seen.set(k, e);
    list.push(e);
  }
  const folded = [];
  const byName = new Map();
  for (const d of list) {
    const nk = nameKey(d.name);
    const into = nk ? byName.get(nk) : null;
    if (!into) { if (nk) byName.set(nk, d); folded.push(d); continue; }
    // The bigger audience is the card; the other becomes "also on …".
    if ((d.followers || 0) > (into.followers || 0)) {
      const idx = folded.indexOf(into);
      const { also, ...asAlso } = into;
      d.also = [asAlso, ...also];
      folded[idx] = d;
      byName.set(nk, d);
    } else {
      const { also, ...asAlso } = d;
      into.also.push(asAlso);
    }
  }
  return folded.slice(0, max);
}

/** How the feed keeps asking while DJs are still being read: 6 s, then 1.5x longer each time up to
 *  30 s, as long as the number still pending keeps dropping. It gives up after `stallLimit` asks
 *  in a row that did not lower it, or after `maxMs` in all. */
export const FEED_POLL = Object.freeze({ base: 6000, max: 30000, stallLimit: 3, maxMs: 4 * 60 * 1000 });

/** The next step of that loop: `state` is what the previous call returned (null at the start).
 *  -> { state, delay } to ask again after `delay` ms, { giveUp: true } to stop and say so, or
 *  { state: null, delay: null } when nothing is pending any more. Pure. */
export function nextFeedPoll(state, pending, now) {
  if (!(pending > 0)) return { state: null, delay: null, giveUp: false };
  const s = state || { prev: null, stalls: 0, delay: FEED_POLL.base, started: now };
  const stalls = s.prev === null || pending < s.prev ? 0 : s.stalls + 1;
  if (stalls >= FEED_POLL.stallLimit || now - s.started > FEED_POLL.maxMs) return { state: s, delay: null, giveUp: true };
  return {
    state: { prev: pending, stalls, delay: Math.min(FEED_POLL.max, Math.round(s.delay * 1.5)), started: s.started },
    delay: s.delay, giveUp: false,
  };
}

/** "1,111 followers · 809 mixes" — whatever the site told us, nothing invented. */
export function djMeta(d) {
  const parts = [d.source_label || d.source];
  if (d.followers > 0) parts.push(`${d.followers.toLocaleString('en-US')} follower${d.followers === 1 ? '' : 's'}`);
  if (d.uploads > 0) parts.push(`${d.uploads.toLocaleString('en-US')} mix${d.uploads === 1 ? '' : 'es'}`);
  else if (d.inResults > 0) parts.push(`${d.inResults} in these results`);
  return parts.join(' · ');
}

/** Up to two letters for an avatar that has no picture. */
export function djInitials(name) {
  const w = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return '?';
  return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[1][0]).toLocaleUpperCase();
}
