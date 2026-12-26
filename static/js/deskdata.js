// deskdata.js — where the DJ desk's tracks come from: the library pool, playlists and the
// session history. Imported by the engine (Smart Queue reaching outside the queue) and by
// the desk's browser. No DOM.

import { apiJson } from './api.js';
import { getDjData, hydrateBpmByName } from './bpm.js';
import * as pool from './deskpool.js';

const LIBRARY_TTL = 60 * 1000;
const LIST_TTL = 60 * 1000;
const LOOKUP_MAX = 500;    // the server's cap on one lookup-by-name

const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ── settings ──
export const filters = () => pool.parseFilters(ls.get('ms_desk_filters'));
export const setFilters = (f) => ls.set('ms_desk_filters', JSON.stringify(f));
export const poolKind = () => (pool.POOLS.includes(ls.get('ms_desk_pool')) ? ls.get('ms_desk_pool') : 'queue');
export const setPoolKind = (v) => ls.set('ms_desk_pool', v);
export function chosenLists() {
  try { const v = JSON.parse(ls.get('ms_desk_lists') || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}
export const setChosenLists = (ids) => ls.set('ms_desk_lists', JSON.stringify(ids));
export const outsideOn = () => ls.get('ms_desk_outside') === '1';
export const setOutside = (on) => ls.set('ms_desk_outside', on ? '1' : '0');

// ── library ──
let _lib = null, _libAt = 0, _libReq = null, _libMap = new Map();

export function library(force = false) {
  if (!force && _lib && Date.now() - _libAt < LIBRARY_TTL) return Promise.resolve(_lib);
  if (_libReq) return _libReq;
  _libReq = apiJson('/api/desk/library').then((d) => {
    _lib = pool.parseLibrary(d);
    _libAt = Date.now();
    _libMap = new Map(_lib.map((it) => [pool.songKey(it), it.data]));
    return _lib;
  }).finally(() => { _libReq = null; });
  return _libReq;
}

/** DJ data for any item: the full BPM cache entry, else what the library pool said. */
export function dataOf(item) {
  if (!item) return null;
  return getDjData(item.name, item.artist) || _libMap.get(pool.songKey(item)) || null;
}

// ── playlists ──
let _lists = null, _listsAt = 0;
const _tracks = new Map();   // id → { at, tracks }

export async function playlists() {
  if (_lists && Date.now() - _listsAt < LIST_TTL) return _lists;
  const d = await apiJson('/api/library/playlists');
  _lists = (d && d.playlists) || [];
  _listsAt = Date.now();
  return _lists;
}

export async function playlistTracks(id) {
  const hit = _tracks.get(String(id));
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.tracks;
  const d = await apiJson(`/api/library/playlist/${encodeURIComponent(id)}`);
  const tracks = (d && d.tracks) || [];
  await hydrate(tracks);
  _tracks.set(String(id), { at: Date.now(), tracks });
  return tracks;
}

export async function hydrate(tracks) {
  const need = tracks.filter((t) => t && !getDjData(t.name, t.artist));
  for (let i = 0; i < need.length; i += LOOKUP_MAX) await hydrateBpmByName(need.slice(i, i + LOOKUP_MAX));
}

/** Candidates of a pool other than the queue. `playlistId`: the playlist now playing. */
export async function poolItems(kind, playlistId = null) {
  if (kind === 'playlist') return playlistId ? pool.dedupe(await playlistTracks(playlistId)) : [];
  if (kind === 'lists') {
    const all = await Promise.all(chosenLists().map((id) => playlistTracks(id).catch(() => [])));
    return pool.dedupe(all.flat());
  }
  return library();
}

// ── what has played in this session ──
const HKEY = 'ms_desk_history';
let _history = null;
export function history() {
  if (!_history) {
    try { _history = JSON.parse(sessionStorage.getItem(HKEY) || '[]'); } catch { _history = []; }
    if (!Array.isArray(_history)) _history = [];
  }
  return _history;
}
export function recordPlayed(item) {
  pool.pushHistory(history(), item);
  try { sessionStorage.setItem(HKEY, JSON.stringify(_history)); } catch {}
}
export const playedKeys = () => new Set(history().map(pool.songKey));
