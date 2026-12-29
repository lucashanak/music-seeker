// fpimport.js — a shared playlist or song link pasted into the full player's search.
//
// The page Spotify shows without a login names the first 100 tracks at once; the rest is
// read by the server's browser in about a minute (see playlist_harvest.py). So a long
// playlist opens with what is known and grows when the rest arrives. Nothing is downloaded.

import { apiJson } from './api.js';
import { songKey } from './deskpool.js';
import { parseCollectionLink } from './importlink.js';
import { parseSongLink } from './songlink.js';

const POLL_MS = 2000;
const FULL_TIMEOUT_MS = 240000;
const RECENT_MAX = 10;
const BUSY_MS = 5000;             // the server reads one long playlist at a time
const FRESH_MS = 300000;          // pasted again later: ask again, it may have grown

const _recent = [];               // opened in this page, newest first
const _wait = (ms) => new Promise((r) => setTimeout(r, ms));
const _rows = (tracks) => (tracks || []).filter((t) => t && t.name).map((t) => ({ ...t, type: 'track' }));

export function recentShared() { return _recent.slice(); }

/** What the text links to: { collection } | { song } | null. */
export function linkIn(text) {
  const collection = parseCollectionLink(text);
  if (collection) return { collection };
  const song = parseSongLink(text);
  return song ? { song } : null;
}

/** The one track a song link names, or null. */
export async function sharedSong(text) {
  const d = await apiJson('/api/import/tracks', { method: 'POST', body: { text } });
  return _rows(d.tracks)[0] || null;
}

async function _readAll(url) {
  const until = Date.now() + FULL_TIMEOUT_MS;
  let d = null, misses = 0;
  while (!d) {
    try { d = await apiJson('/api/import/harvest', { method: 'POST', body: { url } }); }
    catch (e) {
      if (e.status !== 409 || Date.now() > until) throw e;
      await _wait(BUSY_MS);
    }
  }
  while (d.status !== 'done') {
    if (d.status === 'error' || Date.now() > until) throw new Error(d.error || 'too slow');
    await _wait(POLL_MS);
    try { d = { ...await apiJson(`/api/import/harvest/${encodeURIComponent(d.job_id)}`) }; misses = 0; }
    catch (e) { if (++misses > 2) throw e; }
  }
  return d;
}

/** Open a playlist or album link as a collection for the panel. `onChange(coll)` is called
 *  when its tracks or its note change later. Rejects with a message fit for the user. */
export async function openShared(text, onChange = () => {}) {
  const link = parseCollectionLink(text);
  const known = _recent.find((c) => c.link === `${link.source}:${link.kind}:${link.id}`);
  if (known && !known.partial && Date.now() - known.at < FRESH_MS) return known;
  const d = await apiJson('/api/import/playlist', { method: 'POST', body: { url: text } });
  const key = `imp:${d.source}:${d.kind}:${d.id}`;
  const again = _recent.findIndex((c) => c.key === key);   // read anew, or a short link to it
  if (again >= 0) _recent.splice(again, 1);
  let tracks = _rows(d.tracks), full = null;
  const coll = {
    key, link: `${link.source}:${link.kind}:${link.id}`, name: d.name || 'Shared playlist', image: d.image, addable: true,
    get sub() { return `${coll.note || `${tracks.length} tracks`} \u00b7 ${d.source === 'deezer' ? 'Deezer' : 'Spotify'}`; },
    note: '',
    at: Date.now(),
    partial: false,               // the rest was asked for and did not come
    source: async () => ({ items: tracks, empty: 'No tracks in this playlist' }),
    // Add all means all of it: wait for the rest, and if it never comes add what there is.
    load: async () => { await full; return tracks; },
  };
  if (d.truncated && d.source === 'spotify') {
    coll.note = `First ${tracks.length}, loading the rest\u2026`;
    full = _readAll(`https://open.spotify.com/${d.kind}/${d.id}`).then((all) => {
      const lengths = new Map(tracks.map((t) => [songKey(t), t.duration_ms]));
      const rows = _rows(all.tracks).map((t) => ({ ...t, duration_ms: t.duration_ms || lengths.get(songKey(t)) || 0 }));
      if (rows.length >= tracks.length) tracks = rows;
      coll.note = all.complete === false ? `${tracks.length} of ${all.expected || 'more'} tracks` : '';
    }).catch((e) => {
      console.warn('the rest of the playlist did not load', e);
      coll.partial = true;
      coll.note = `Only the first ${tracks.length} tracks. Paste the link again to retry`;
    }).then(() => onChange(coll));
  } else if (d.truncated) coll.note = `Only the first ${tracks.length} tracks`;
  _recent.unshift(coll);
  _recent.length = Math.min(_recent.length, RECENT_MAX);
  return coll;
}
