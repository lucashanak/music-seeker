// deskpool.js — pure rules of the DJ desk's track browser and of Smart Queue reaching
// outside the queue. No DOM, no engine, no network. Tests: tests/js/desk_pool.test.mjs.

import { foldedBpmDistance, camelotRelation, camelotCompatible } from './deskmath.js';

export const PAGE = 50;
export const HISTORY_MAX = 300;
export const DEFAULT_FILTERS = Object.freeze({ tempo: 0, key: 'any', hidePlayed: true, noSameArtist: false });
export const POOLS = ['queue', 'playlist', 'lists', 'library'];
export const TEMPO_WINDOWS = [0, 3, 6, 10];

const fold = (s) => String(s || '').normalize('NFC').trim().toLowerCase();
export const songKey = (t) => `${fold(t && t.artist)}::${fold(t && t.name)}`;
export const artistKey = (t) => fold(t && t.artist);

export function parseFilters(raw) {
  let v = null;
  try { v = JSON.parse(raw); } catch {}
  v = v || {};
  return {
    tempo: TEMPO_WINDOWS.includes(Number(v.tempo)) ? Number(v.tempo) : 0,
    key: v.key === 'compat' ? 'compat' : 'any',
    hidePlayed: v.hidePlayed !== false,
    noSameArtist: v.noSameArtist === true,
  };
}

/** The server's compact answer → [{name, artist, type, data}], data shaped like a BPM
 *  cache entry (without the beat grid: never put it into that cache). */
export function parseLibrary(payload) {
  const fields = (payload && payload.fields) || [];
  return ((payload && payload.rows) || []).map((row) => {
    const d = {};
    fields.forEach((f, i) => { if (row[i] != null) d[f] = row[i]; });
    return { name: d.name || '', artist: d.artist || '', type: 'track', duration_ms: d.duration_ms, data: d };
  });
}

/** One row per title + artist, first wins; the live track and `exclude` keys are left out. */
export function dedupe(items, exclude = new Set()) {
  const seen = new Set(exclude), out = [];
  for (const it of items || []) {
    if (!it || !it.name) continue;
    const k = songKey(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

/** Does a candidate pass the desk's filters against the live track? A filter that needs
 *  a value the candidate lacks rejects it. */
export function passes(f, liveData, liveItem, item, data, history = null) {
  if (f.hidePlayed && history && history.has(songKey(item))) return false;
  if (f.noSameArtist && liveItem && artistKey(item) && artistKey(item) === artistKey(liveItem)) return false;
  if (f.tempo) {
    if (!data || !liveData || !(Number(data.bpm) > 0) || !(Number(liveData.bpm) > 0)) return false;
    if (foldedBpmDistance(Number(liveData.bpm), Number(data.bpm)) > Number(liveData.bpm) * f.tempo / 100 + 1e-9) return false;
  }
  if (f.key === 'compat' && !camelotCompatible(liveData && liveData.camelot, data && data.camelot)) return false;
  return true;
}

const REL = { same: 'same key', relative: 'relative', adjacent: 'key ±1', energy: 'key ±2', clash: 'key clash' };

/** Reason chips of a row: [{text, cls}]. Unknown values give no chip. */
export function reasons(liveData, data, liveEnergy, energy) {
  const out = [];
  if (!data || !(Number(data.bpm) > 0)) return [{ text: 'no BPM', cls: '' }];
  if (liveData && Number(liveData.bpm) > 0) {
    const d = foldedBpmDistance(Number(liveData.bpm), Number(data.bpm));
    out.push({ text: `Δ${d < 10 ? d.toFixed(1) : Math.round(d)} BPM`, cls: '' });
  }
  const rel = liveData ? camelotRelation(liveData.camelot, data.camelot) : null;
  if (rel) out.push({ text: REL[rel], cls: `rel-${rel}` });
  if (Number.isFinite(liveEnergy) && Number.isFinite(energy)) {
    const pct = Math.round((energy - liveEnergy) * 100);
    out.push({ text: Math.abs(pct) <= 3 ? 'energy =' : `energy ${pct > 0 ? '+' : '−'}${Math.abs(pct)}`, cls: '' });
  }
  return out;
}

/** Is there a queue track Smart Queue can still go to? "Within reach" is the engine's own
 *  rule (2 × tempo band); a track not analysed yet counts — the user's queue comes first. */
export function isSuitable(f, liveData, liveItem, item, data, band = 8) {
  if (!passes({ ...f, hidePlayed: false }, liveData, liveItem, item, data)) return false;
  if (!data || !(Number(data.bpm) > 0)) return true;
  return foldedBpmDistance(Number(liveData.bpm), Number(data.bpm)) <= 2 * band;
}

export const isDeskRow = (t) => !!(t && t.desk);

/** Where "Add to queue" puts a row: after the current track's next one, behind the desk
 *  rows already waiting there, so several additions keep their order. */
export function addPosition(queue, index, next) {
  if (!queue.length) return 0;
  let at = index + 1;
  if (next === index + 1) at = index + 2;
  while (at < queue.length && isDeskRow(queue[at])) at++;
  return Math.min(at, queue.length);
}

/** The index a queue row has in the playlist that mirrors the queue without desk rows. */
export function mirrorIndex(queue, idx) {
  let n = 0;
  for (let i = 0; i < idx && i < queue.length; i++) if (isDeskRow(queue[i])) n++;
  return idx - n;
}

export function pushHistory(list, item, now = Date.now()) {
  if (!item || !item.name) return list;
  const last = list[list.length - 1];
  if (last && songKey(last) === songKey(item)) return list;
  const { name, artist, album, image, id, type, mix_url, duration_ms } = item;
  list.push({ name, artist, album, image, id, type, mix_url, duration_ms, at: now });
  if (list.length > HISTORY_MAX) list.splice(0, list.length - HISTORY_MAX);
  return list;
}
