// deskbrowser.js — the DJ desk's track browser: Queue | Suggestions | Playlists |
// Library | Search | Played. It draws rows and names what was pressed; loading, pre-listen,
// "next" and "add" are carried out by djdesk.js (the `host`).
//
// A queue row carries data-qi (index in store.playerQueue); a row from anywhere else
// carries data-ref (index into what is drawn). Rows are only redrawn when something they
// show changed, and the controls sit outside them, so typing keeps its focus.

import { store } from './store.js';
import { $, $$, esc, trackLength } from './utils.js';
import { apiJson } from './api.js';
import { playOrder } from './queue.js';
import { displayBpm, energyLevel, hydrateBpmByName } from './bpm.js';
import * as pool from './deskpool.js';
import * as data from './deskdata.js';

const HP_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 18v-6a9 9 0 0118 0v6"/><path d="M21 19a2 2 0 01-2 2h-1a2 2 0 01-2-2v-3a2 2 0 012-2h3zM3 19a2 2 0 002 2h1a2 2 0 002-2v-3a2 2 0 00-2-2H3z"/></svg>';

let host = null;             // { info, live, loaded, djmix, engine, act(act, item, idx) }
let tab = 'queue';
let shown = pool.PAGE;
let sig = '';
let rev = 0;                 // bumped when a source arrives or a control changes
let drawn = [];              // items of the data-ref rows
let playlistId = '';         // Playlists tab
let libText = '', searchText = '', online = null, onlineFor = '';
const src = new Map();       // source key → { items, error, loading, at }
const SRC_TTL = 60 * 1000;
let hydratedQueue = null, hydratedLen = 0;
// Phones show one action per row (Next, or Load in Manual) plus the headphones; ⋯ opens
// the row's other buttons on a line of their own. The open row is remembered by song so a
// redraw keeps it open; a desk wider than a phone never shows ⋯ (CSS).
let openKey = null;

function changed() { rev++; render(); }

/** A source's items, loading them behind; null while the first load runs. */
function source(key, load) {
  let s = src.get(key);
  if (!s) src.set(key, s = { items: null, error: false, loading: false, at: 0 });
  if (!s.loading && (!s.at || Date.now() - s.at > SRC_TTL)) {
    s.loading = true;
    load().then((items) => { s.items = items; s.error = false; })
      .catch(() => { s.error = true; })
      .finally(() => { s.loading = false; s.at = Date.now(); changed(); });
  }
  return s;
}

const smartMode = () => { try { const v = localStorage.getItem('ms_dj_smart_queue'); return v && v !== 'off' ? v : null; } catch { return null; } };

// What the browser draws from. This device's own player by default; while the desk of
// ANOTHER device is shown, djdesk.js supplies that device's queue and settings instead
// (host.env()), and nothing here reads or writes this device's.
const LOCAL = {
  get queue() { return store.playerQueue; },
  order: () => playOrder(),
  get shuffle() { return store.shuffleEnabled; },
  get repeat() { return store.repeatMode; },
  get radio() { return store.radioMode; },
  get playlistId() { return store.playlistMode?.id || ''; },
  get smart() { return smartMode(); },
  get energyDir() { return localStorage.getItem('ms_dj_energy_dir') || 'auto'; },
  setEnergyDir: (v) => import('./djpanel.js').then((m) => { m.setEnergyDirection(v); changed(); }).catch(() => {}),
  filters: data.filters, setFilters: data.setFilters,
  poolKind: data.poolKind, setPoolKind: data.setPoolKind,
  chosenLists: data.chosenLists, setChosenLists: data.setChosenLists,
  outsideOn: data.outsideOn, setOutside: data.setOutside,
  history: data.history,
  unplayed: null, pick: null,
};
const env = () => host?.env?.() || LOCAL;

function queueIndexOf(item) {
  const q = env().queue;
  const i = q.indexOf(item);
  if (i >= 0) return i;
  const k = pool.songKey(item);
  return q.findIndex((t) => pool.songKey(t) === k);
}

// ───────────────────────── rows ─────────────────────────

function rowHtml(item, { qi = -1, ref = null, pos = '', chips = [], info, loaded }) {
  const d = data.dataOf(item);
  const bpm = d ? displayBpm(d) : null;
  const level = d ? energyLevel(d) : null;
  const now = qi >= 0 && qi === info.index;
  const next = qi >= 0 && qi === (info.deskNext != null ? info.deskNext : info.next);
  const deck = qi >= 0 ? loaded[qi] : null;
  const tags = [];
  if (now) tags.push('<span class="dd-chip dd-chip-live">LIVE</span>');
  if (deck) tags.push(`<span class="dd-chip dd-chip-cue">ON ${deck}</span>`);
  if (next) tags.push('<span class="dd-chip dd-chip-next">NEXT</span>');
  for (const c of chips) tags.push(`<span class="dd-chip ${c.cls}">${esc(c.text)}</span>`);
  let meter = '';
  if (level != null) {
    let bars = '';
    for (let i = 1; i <= 5; i++) bars += `<i${i <= level ? ' class="on"' : ''}></i>`;
    meter = `<span class="energy-badge" data-level="${level}" title="Energy ${Math.round(Number(d.energy) * 100)} %" aria-label="Energy ${level} of 5">${bars}</span>`;
  }
  const add = ref == null ? '' : '<button class="dd-btn dd-mini dd-ic" type="button" data-act="add" title="Add to the queue" aria-label="Add to the queue">+</button>';
  const acts = now ? '' : `
      <button class="dd-btn dd-mini" type="button" data-act="load" title="Load onto the free deck">Load</button>
      <button class="dd-btn dd-mini dd-ic" type="button" data-act="cue" title="Listen in the headphones" aria-label="Listen in the headphones">${HP_SVG}</button>
      <button class="dd-btn dd-mini" type="button" data-act="next" title="Play this next">Next</button>${add}`;
  const open = !!acts && openKey === `${tab}|${pool.songKey(item)}`;
  const more = acts ? `<button class="dd-btn dd-mini dd-ic dd-row-more" type="button" data-act="more" aria-expanded="${open}" title="More actions" aria-label="More actions">&#8943;</button>` : '';
  const id = ref == null ? `data-qi="${qi}"` : `data-ref="${ref}"`;
  return `<div class="dd-row${now ? ' is-now' : ''}${next ? ' is-next' : ''}${deck ? ' is-loaded' : ''}${tags.length ? ' has-tags' : ''}${open ? ' dd-row-open' : ''}" role="listitem" ${id}>
    <span class="dd-row-pos">${pos}</span>
    <div class="dd-row-main"><div class="dd-row-name">${esc(item.name || '')}</div><div class="dd-row-sub">${esc(item.artist || '')}${tags.length ? ` <span class="dd-row-tags">${tags.join('')}</span>` : ''}</div></div>
    <span class="dd-row-meta">${bpm != null ? `<span class="dd-row-bpm">${Math.round(Number(bpm))}</span>` : '<span class="dd-row-bpm dd-dim">–</span>'}<span class="dd-row-key">${d && d.camelot ? esc(d.camelot) : ''}</span>${meter}<span class="track-len">${trackLength(item)}</span></span>
    <span class="dd-row-acts">${acts}${more}</span>
  </div>`;
}

function paint(el, rows, total, empty) {
  if (!el) return;
  const top = el.scrollTop;
  const more = total > rows.length ? `<button class="dd-btn dd-more" type="button" data-more>Show more (${total - rows.length})</button>` : '';
  // The box is the tab's panel; the rows are a list inside it.
  el.innerHTML = rows.length ? `<div class="dd-rows-list" role="list">${rows.join('')}</div>${more}` : `<p class="dd-empty">${esc(empty)}</p>`;
  el.scrollTop = top;
}

/** Rows of a list from outside the queue: entries are [item, chips]. */
function paintRefs(entries, empty, info, loaded) {
  drawn = entries.slice(0, shown).map((e) => e[0]);
  paint($('#ddOther'), entries.slice(0, shown).map(([item, chips], n) =>
    rowHtml(item, { ref: n, qi: queueIndexOf(item), pos: n + 1, chips, info, loaded })), entries.length, empty);
}

// ───────────────────────── suggestions ─────────────────────────

/** The ranked suggestions for the live track: { entries: [{item, qi, chips}], empty }.
 *  The order is Smart Queue's own (djmix.rankSmartCandidates); the desk's filters only
 *  take rows out of it, so with them open the first row is the automatic pick. */
export function suggestions({ djmix, info, liveData, filters, kind, items, history, from = LOCAL }) {
  const q = from.queue;
  const cur = q[info.index];
  if (!djmix || !cur || !liveData || !liveData.bpm) return { entries: [], empty: 'The live track has no BPM yet.' };
  const mode = from.smart;
  const liveE = djmix.usableEnergy(liveData);
  let list;
  if (kind === 'queue') {
    // Smart Queue on: the whole queue minus what IT has played, as the automatic pick
    // sees it. Off (or shuffle): it has no notion of either — only what is still to come.
    const engine = !!mode && !from.shuffle;
    let allowed = null;
    // Another device's queue: what Smart Queue has played there, as that device says.
    if (engine && from.unplayed && filters.hidePlayed) allowed = new Set(from.unplayed);
    if (!engine) { const order = from.order(); allowed = new Set(order.slice(order.indexOf(info.index) + 1)); }
    list = djmix.rankSmartCandidates(q, info.index, liveData, mode || 'bpm_key', false, { includePlayed: !filters.hidePlayed })
      .filter((r) => !allowed || allowed.has(r.index))
      .map((r) => ({ item: q[r.index], qi: r.index }))
      .filter((e) => pool.passes(engine ? { ...filters, hidePlayed: false } : filters, liveData, cur, e.item, data.dataOf(e.item), history));
    if (engine && list.length) {
      const pick = from.pick ?? djmix.pickSmartNext(q, info.index, liveData, mode, false);
      for (const e of list) e.pick = e.qi === pick;
    }
  } else {
    const cands = pool.dedupe(items, new Set([pool.songKey(cur)])).filter((it) => {
      const d = data.dataOf(it);
      return d && d.bpm > 0 && pool.passes(filters, liveData, cur, it, d, history);
    });
    const virtual = [cur, ...cands];
    list = djmix.rankSmartCandidates(virtual, 0, liveData, mode || 'bpm_key', false,
      { lookup: data.dataOf, includePlayed: !filters.hidePlayed })
      .map((r) => ({ item: virtual[r.index], qi: queueIndexOf(virtual[r.index]) }));
  }
  for (const e of list) {
    const d = data.dataOf(e.item);
    e.chips = pool.reasons(liveData, d, liveE, d ? djmix.usableEnergy(d) : NaN);
    if (e.pick) e.chips.unshift({ text: 'Smart pick', cls: 'dd-chip-smart' });
  }
  return { entries: list, empty: 'No track passes these filters.' };
}

// ───────────────────────── render ─────────────────────────

export function render(force) {
  if (!host || !store.deskOpen) return;
  const info = host.info();
  if (!info) return;
  const e_ = env();
  const q = e_.queue;
  if (hydratedQueue !== q || hydratedLen !== q.length) {
    hydratedQueue = q; hydratedLen = q.length;
    hydrateBpmByName(q).then(() => changed()).catch(() => {});
  }
  const loaded = host.loaded();
  const live = host.live();
  const f = e_.filters();
  const kind = e_.poolKind();
  const next = [tab, shown, rev, q.length, q.slice(0, 300).map((t) => t.name).join('\u0001'), info.index, info.next, info.deskNext, JSON.stringify(loaded),
    e_.order().slice(0, 200).join(','), e_ === LOCAL, e_.pick, (e_.unplayed || []).length, e_.history().length, e_.playlistId, live ? `${live.bpm}${live.camelot}${live.energy}` : '-',
    e_.energyDir, e_.smart, e_.shuffle].join('|');
  if (!force && next === sig) return;
  sig = next;
  syncControls(f, kind);
  const sub = (text) => { const el = $('#ddListSub'); if (el) el.textContent = text; };

  if (tab === 'queue') {
    const order = e_.order();
    const at = order.indexOf(info.index);
    const upcoming = at >= 0 ? order.slice(at) : order;
    paint($('#ddQueue'), upcoming.slice(0, 150 + shown).map((i, n) =>
      rowHtml(q[i], { qi: i, pos: n === 0 ? '▶' : n, info, loaded })), upcoming.length, 'The queue is empty.');
    sub(upcoming.length ? `${upcoming.length - 1} to come${e_.shuffle ? ' · shuffle' : ''}` : '');
    return;
  }
  if (tab === 'suggest') {
    let items = [], waiting = null;
    if (kind !== 'queue') {
      const listId = kind === 'playlist' ? e_.playlistId : e_.chosenLists().join(',');
      const s = source(`pool:${kind}:${listId}`, () => (kind === 'lists'
        ? Promise.all(e_.chosenLists().map((id) => data.playlistTracks(id).catch(() => []))).then((all) => pool.dedupe(all.flat()))
        : data.poolItems(kind, e_.playlistId)));
      items = s.items;
      if (!items) waiting = s.error ? 'Could not load the pool.' : 'Loading…';
      if (kind === 'playlist' && !e_.playlistId) waiting = 'No playlist is playing.';
      if (kind === 'lists' && !e_.chosenLists().length) waiting = 'Choose playlists above.';
    }
    const res = waiting ? { entries: [], empty: waiting }
      : suggestions({ djmix: host.djmix(), info, liveData: live, filters: f, kind, items, history: new Set(e_.history().map(pool.songKey)), from: e_ });
    drawn = [];
    const rows = res.entries.slice(0, shown).map((e, n) => {
      if (kind === 'queue') return rowHtml(e.item, { qi: e.qi, pos: n + 1, chips: e.chips, info, loaded });
      drawn.push(e.item);
      return rowHtml(e.item, { ref: n, qi: e.qi, pos: n + 1, chips: e.chips, info, loaded });
    });
    paint($('#ddSuggest'), rows, res.entries.length, res.empty);
    sub(res.entries.length ? `${res.entries.length} matches` : '');
    return;
  }
  if (tab === 'playlists') {
    const lists = source('playlists', () => data.playlists());
    fillPlaylists(lists.items);
    if (!playlistId) return paintRefs([], lists.error ? 'Could not load playlists.' : lists.items ? 'No playlists.' : 'Loading…', info, loaded);
    const s = source(`pl:${playlistId}`, () => data.playlistTracks(playlistId));
    paintRefs((s.items || []).map((it) => [it, []]), s.error ? 'Could not load the playlist.' : s.items ? 'This playlist is empty.' : 'Loading…', info, loaded);
    sub(s.items ? `${s.items.length} tracks` : '');
    return;
  }
  if (tab === 'library' || tab === 'search') {
    const s = source('library', () => data.library());
    const text = (tab === 'library' ? libText : searchText).trim().toLowerCase();
    const match = (it) => !text || `${it.artist} ${it.name}`.toLowerCase().includes(text);
    if (tab === 'library') {
      const found = (s.items || []).filter(match);
      paintRefs(found.map((it) => [it, []]), s.error ? 'Could not load the library.' : s.items ? 'No analysed track found in your download folder.' : 'Loading…', info, loaded);
      sub(s.items ? `${found.length} tracks with BPM` : '');
      return;
    }
    const mine = text ? (s.items || []).filter(match).map((it) => [it, [{ text: 'Library', cls: '' }]]) : [];
    const have = new Set(mine.map((e) => pool.songKey(e[0])));
    const net = (online || []).filter((it) => !have.has(pool.songKey(it))).map((it) => [it, [{ text: 'Online', cls: '' }]]);
    paintRefs(mine.concat(net), text ? (online ? 'Nothing found.' : 'Nothing in your library. Press Enter to search online.') : 'Type to search your library.', info, loaded);
    sub(onlineFor === 'loading' ? 'Searching online…' : onlineFor === 'error' ? 'Online search failed' : '');
    return;
  }
  const played = e_.history().slice().reverse();
  paintRefs(played.map((it) => [it, []]), 'Nothing has played yet.', info, loaded);
  sub(played.length ? `${played.length} played` : '');
}

// ───────────────────────── controls ─────────────────────────

function fillPlaylists(lists) {
  if (!lists) return;
  const sel = $('#ddPlaylist');
  if (!playlistId || !lists.some((p) => String(p.id) === playlistId)) {
    const playing = lists.find((p) => String(p.id) === String(env().playlistId));
    playlistId = String((playing || lists[0] || {}).id || '');
  }
  const html = lists.map((p) => `<option value="${esc(String(p.id))}">${esc(p.name)}</option>`).join('');
  if (sel && sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  if (sel) sel.value = playlistId;
}

function syncControls(f, kind) {
  $$('#ddTabs [data-tab]').forEach((b) => {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  });
  $$('#ddBrowser [data-for]').forEach((el) => { el.hidden = el.dataset.for !== tab; });
  const q = $('#ddQueue'), s = $('#ddSuggest'), o = $('#ddOther');
  // One panel serves Playlists, Library, Search and Played: it is named by whichever is chosen.
  if (o && tab !== 'queue' && tab !== 'suggest') o.setAttribute('aria-labelledby', `ddTab-${tab}`);
  if (q) q.hidden = tab !== 'queue';
  if (s) s.hidden = tab !== 'suggest';
  if (o) o.hidden = tab === 'queue' || tab === 'suggest';
  if (tab !== 'suggest') return;
  const set = (sel, v) => { const el = $(sel); if (el && document.activeElement !== el) el.value = v; };
  set('#ddPool', kind);
  set('#ddFTempo', String(f.tempo));
  set('#ddFKey', f.key);
  const e_ = env();
  set('#ddFEnergy', e_.energyDir);
  $('#ddFPlayed')?.setAttribute('aria-pressed', String(f.hidePlayed));
  $('#ddFArtist')?.setAttribute('aria-pressed', String(f.noSameArtist));
  const out = e_.outsideOn();
  $('#ddFOutside')?.setAttribute('aria-pressed', String(out));
  const note = $('#ddOutsideNote');
  if (note) {
    note.hidden = !out;
    note.textContent = !e_.smart || e_.shuffle || e_.repeat !== 'off' || e_.radio
      ? 'Needs Smart Queue on, with shuffle, repeat and radio off.'
      : `When the queue has no match, Smart Queue takes one from ${kind === 'queue' ? 'your library' : 'the pool'}. Not while casting or remote controlling.`;
  }
  const box = $('#ddLists');
  if (box) {
    box.hidden = kind !== 'lists';
    if (kind === 'lists') {
      const lists = source('playlists', () => data.playlists()).items || [];
      const on = new Set(e_.chosenLists());
      const html = lists.map((p) => `<button class="dd-btn dd-mini" type="button" data-list="${esc(String(p.id))}" aria-pressed="${on.has(String(p.id))}">${esc(p.name)}</button>`).join('');
      if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
    }
  }
}

function setFilter(patch) {
  env().setFilters({ ...env().filters(), ...patch });
  shown = pool.PAGE;
  changed();
  settingsChanged();
}
function settingsChanged() {
  if (env() === LOCAL && data.outsideOn()) { try { host.engine()?.reachOutside?.(); } catch {} }
}

function select(t) {
  tab = t; shown = pool.PAGE; openKey = null;
  changed();
}

async function searchOnline() {
  const text = searchText.trim();
  if (!text) return;
  onlineFor = 'loading'; online = null; changed();
  try {
    const d = await apiJson(`/api/search?q=${encodeURIComponent(text)}&type=track&limit=30`);
    if (searchText.trim() !== text) return;
    online = (d && d.results) || [];
    onlineFor = '';
    await data.hydrate(online).catch(() => {});
  } catch { online = []; onlineFor = 'error'; }
  changed();
}

function onClick(e) {
  if (e.target.closest('[data-more]')) { shown += pool.PAGE; changed(); return; }
  const btn = e.target.closest('button[data-act]');
  const row = btn && btn.closest('.dd-row');
  if (!row) return;
  const ref = row.dataset.ref;
  const idx = ref == null ? parseInt(row.dataset.qi, 10) : null;
  const item = ref == null ? env().queue[idx] : drawn[parseInt(ref, 10)];
  if (!item) return;
  if (btn.dataset.act === 'more') { toggleMore(row, btn, item); return; }
  if (openKey) closeMore(row.parentElement);
  const at = idx ?? queueIndexOf(item);
  host.act(btn.dataset.act, item, at >= 0 ? at : null);
}

function closeMore(list) {
  openKey = null;
  for (const r of $$('.dd-row-open', list)) {
    r.classList.remove('dd-row-open');
    r.querySelector('[data-act="more"]')?.setAttribute('aria-expanded', 'false');
  }
}

/** ⋯ on a phone row: show or hide the row's other buttons. Done on the row itself (a
 *  redraw would take the focus off the ⋯ just pressed); one row is open at a time. */
function toggleMore(row, btn, item) {
  const open = !row.classList.contains('dd-row-open');
  closeMore(row.parentElement);
  if (!open) return;
  openKey = `${tab}|${pool.songKey(item)}`;
  row.classList.add('dd-row-open');
  btn.setAttribute('aria-expanded', 'true');
}

/** Something mirrored from another device changed: redraw. */
export function invalidate() { changed(); }

export function init(h) {
  host = h;
  const root = $('#ddBrowser');
  if (!root) return;
  for (const id of ['#ddQueue', '#ddSuggest', '#ddOther']) $(id)?.addEventListener('click', onClick);
  $('#ddTabs')?.addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) select(b.dataset.tab); });
  $('#ddTabs')?.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const all = $$('#ddTabs [data-tab]').map((b) => b.dataset.tab);
    const t = all[(all.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length];
    e.preventDefault(); e.stopPropagation();
    select(t);
    $(`#ddTabs [data-tab="${t}"]`)?.focus();
  });
  $('#ddPool')?.addEventListener('change', (e) => { env().setPoolKind(e.target.value); e.target.blur(); shown = pool.PAGE; changed(); settingsChanged(); });
  $('#ddFTempo')?.addEventListener('change', (e) => { e.target.blur(); setFilter({ tempo: Number(e.target.value) }); });
  $('#ddFKey')?.addEventListener('change', (e) => { e.target.blur(); setFilter({ key: e.target.value }); });
  $('#ddFEnergy')?.addEventListener('change', (e) => {
    const v = e.target.value;
    e.target.blur();
    env().setEnergyDir(v);
  });
  $('#ddFPlayed')?.addEventListener('click', () => setFilter({ hidePlayed: !env().filters().hidePlayed }));
  $('#ddFArtist')?.addEventListener('click', () => setFilter({ noSameArtist: !env().filters().noSameArtist }));
  $('#ddFOutside')?.addEventListener('click', () => { env().setOutside(!env().outsideOn()); changed(); settingsChanged(); });
  $('#ddLists')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-list]');
    if (!b) return;
    const on = new Set(env().chosenLists());
    if (on.has(b.dataset.list)) on.delete(b.dataset.list); else on.add(b.dataset.list);
    env().setChosenLists([...on]);
    changed(); settingsChanged();
  });
  $('#ddPlaylist')?.addEventListener('change', (e) => { playlistId = e.target.value; e.target.blur(); shown = pool.PAGE; changed(); });
  $('#ddLibFilter')?.addEventListener('input', (e) => { libText = e.target.value; shown = pool.PAGE; changed(); });
  $('#ddSearchQ')?.addEventListener('input', (e) => { searchText = e.target.value; online = null; onlineFor = ''; shown = pool.PAGE; changed(); });
  $('#ddSearchForm')?.addEventListener('submit', (e) => { e.preventDefault(); searchOnline(); });
}
