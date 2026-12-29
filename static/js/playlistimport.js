// playlistimport.js — import a shared playlist/album link (or a pasted list of
// track links) and drop the user into the normal playlist detail view.
//
// The imported playlist is playable immediately WITHOUT downloading anything:
// queueing never downloads and the backend's stream resolver falls back to
// YouTube for tracks that aren't in the library. So this module only ever
// produces a track list — every download here is an explicit user action
// through the existing download job (the hero's "Download All" / a track's ⋮).

import { store } from './store.js';
import { $, esc, escAttr, showToast, autoFocus, trapFocus } from './utils.js';
import { apiFetch, apiJson } from './api.js';
import { openModal } from './downloads.js';
import { getPlayerModule } from './player_active.js';
import { showImportedPlaylist } from './spotify.js';
import { doSearch, setSearchType } from './search.js';
import { parseSongLink } from './songlink.js';
import { iconLabel } from './icons.js';
import { parseMixLink, renderMixLoading, renderMixBanner, fetchMixInfo, addMixSearchAction } from './mixlink.js';

// ── Link sniffing ──
// Only playlist/album shapes count as a "collection link" — a bare track link
// must not fire an import banner (it belongs to the paste path instead).
const COLLECTION_RES = [
  // spotify:playlist:<id> / spotify:album:<id>
  { re: /spotify:(playlist|album):([A-Za-z0-9]+)/i, source: 'spotify' },
  // open.spotify.com/[intl-xx/]playlist|album/<id>
  { re: /open\.spotify\.com\/(?:intl-[A-Za-z-]+\/)?(playlist|album)\/([A-Za-z0-9]+)/i, source: 'spotify' },
  // [www.]deezer.com/[en/]playlist|album/<id>
  { re: /deezer\.com\/(?:[a-z]{2}\/)?(playlist|album)\/(\d+)/i, source: 'deezer' },
];

// Per-track links (or "Artist - Title" lines) go to /api/import/tracks instead.
const TRACK_LINK_RE = /(?:open\.spotify\.com\/(?:intl-[A-Za-z-]+\/)?track\/|spotify:track:|deezer\.com\/(?:[a-z]{2}\/)?track\/)[A-Za-z0-9]+/i;

// Returns { source, kind, id } for a playlist/album link found in `text`, else null.
export function parseCollectionLink(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const { re, source } of COLLECTION_RES) {
    const m = s.match(re);
    if (m) return { source, kind: m[1].toLowerCase(), id: m[2] };
  }
  return null;
}

const SOURCE_LABEL = { spotify: 'Spotify', deezer: 'Deezer' };

function sourceLabel(data) {
  const src = SOURCE_LABEL[data.source] || data.source || 'Import';
  const kind = data.kind === 'album' ? 'album' : 'playlist';
  return `${src} ${kind}`;
}

// ── Banner state ──
// Keyed by the parsed link so retyping the same URL doesn't re-import, and a
// stale response can't paint over a newer one.
let _bannerKey = '';
let _bannerGen = 0;
let _debounceTimer = null;

// Bumped by every fresh import RESULT (banner render or a modal/paste import).
// The auto-harvest job outlives the view that started it (it takes minutes), so
// it captures this and refuses to paint anything once it no longer matches —
// same discipline as _bannerGen, one level up.
let _importSeq = 0;
function markNewImport() { _importSeq++; }

function bannerEl() { return $('#importBanner'); }

// While the banner owns the search page, the (inevitably empty) search results
// underneath it would read as "your search failed". Hide them — search.js still
// renders into #searchResults, we only toggle visibility, so nothing fights.
function _setResultsHidden(hidden) {
  const results = $('#searchResults');
  if (results) results.style.display = hidden ? 'none' : '';
  const more = $('#searchLoadMore');
  // Restore symmetrically: hiding it and never putting it back left load-more /
  // infinite scroll dead for the rest of the session after clearing the input.
  if (more) more.style.display = hidden ? 'none' : (store.searchHasMore ? '' : 'none');
}

// router.js resets `#searchResults` to display:'' whenever the search page is
// (re)shown — returning from the imported playlist's detail view, or navigating
// back to Search from the nav. Re-assert the hide so the banner doesn't end up
// stacked on top of the empty "no results" state for the pasted URL.
function reassertResultsHidden() {
  const el = bannerEl();
  if (el && el.style.display !== 'none' && _bannerKey) _setResultsHidden(true);
}

// Exported so router.js can dismiss the banner when it sets #searchInput
// programmatically (searchFor), which fires no `input` event.
export function hideBanner() {
  const el = bannerEl();
  if (!el) return;
  el.style.display = 'none';
  el.innerHTML = '';
  _bannerKey = '';
  _setResultsHidden(false);
}

function renderBannerLoading(link) {
  const el = bannerEl();
  if (!el) return;
  el.innerHTML = `
    <div class="import-banner-thumb import-banner-thumb--empty"></div>
    <div class="import-banner-info">
      <div class="import-banner-title">Reading ${esc(SOURCE_LABEL[link.source] || link.source)} ${esc(link.kind)}…</div>
      <div class="import-banner-meta">${link.kind === 'track' ? 'Looking up the song' : 'Fetching the track list'}</div>
    </div>`;
  el.style.display = '';
  _setResultsHidden(true);
}

// A 400 means "not a playlist link" — a one-line hint, not a broken banner.
function renderBannerHint(msg) {
  const el = bannerEl();
  if (!el) return;
  el.innerHTML = `<div class="import-banner-hint">${esc(msg)}</div>`;
  el.style.display = '';
  _setResultsHidden(false);
}

function renderBanner(data) {
  const el = bannerEl();
  if (!el) return;
  markNewImport();
  const count = data.tracks ? data.tracks.length : 0;
  el.innerHTML = `
    ${data.image
      ? `<img class="import-banner-thumb" src="${escAttr(data.image)}" alt="" loading="lazy" onerror="this.removeAttribute('src');this.classList.add('import-banner-thumb--empty')">`
      : `<div class="import-banner-thumb import-banner-thumb--empty"></div>`}
    <div class="import-banner-info">
      <div class="import-banner-title">${esc(data.name || 'Imported playlist')}</div>
      <div class="import-banner-meta">${count} track${count === 1 ? '' : 's'} &middot; ${esc(sourceLabel(data))}</div>
      ${data.truncated
        ? `<div class="import-banner-note"><span>${esc(data.note || TRUNCATED_NOTE)}</span></div>`
        : ''}
    </div>
    <div class="import-banner-actions">
      <button type="button" class="import-btn import-btn-primary" data-import-act="play">&#9654; Play all</button>
      <button type="button" class="import-btn" data-import-act="queue">${iconLabel('queueAdd', 'Add all to queue')}</button>
      <button type="button" class="import-btn" data-import-act="open">Open</button>
      <button type="button" class="import-btn" data-import-act="download">Download all</button>
    </div>`;
  el.style.display = '';
  _setResultsHidden(true);

  el.querySelectorAll('[data-import-act]').forEach(btn => {
    btn.addEventListener('click', () => runBannerAction(btn.dataset.importAct, data));
  });
  // Keeping the import is a one-click action from here too; the wordier
  // explanation stays on the detail view, where there's room for it.
  const actions = el.querySelector('.import-banner-actions');
  if (actions) actions.appendChild(buildSaveAction(data, { hint: false }));
  const note = el.querySelector('.import-banner-note');
  if (note) note.appendChild(buildTruncatedActions(data));
}

// Player-shaped tracks. Nothing here downloads: playTracks / addToQueue only
// touch the queue, and the backend streams whatever isn't in the library.
function tracksFor(data) {
  return (data.tracks || []).map(t => ({
    name: t.name,
    artist: t.artist || '',
    album: t.album || '',
    image: t.image || '',
    duration_ms: t.duration_ms || 0,
    type: 'track',
  }));
}

async function runBannerAction(act, data) {
  const tracks = tracksFor(data);
  if (!tracks.length) { showToast('Nothing to play — the import came back empty'); return; }
  if (act === 'play') {
    const m = await import('./upnext.js');
    await m.playTracks(tracks);           // replaces the queue and starts playing
  } else if (act === 'queue') {
    const m = await getPlayerModule();
    m.addToQueue(tracks);                 // append; showToast comes from the player
  } else if (act === 'open') {
    openImported(data, 'search');
  } else if (act === 'download') {
    // The download modal builds its playlist job from store.currentPlaylistTracks
    // (see downloads.js #modalDownload), which is what the playlist detail view
    // publishes — so publish the imported list the same way before opening it.
    store.currentPlaylistTracks = tracks.map(t => ({ name: t.name, artist: t.artist, album: t.album, image: t.image }));
    openModal({
      name: data.name || 'Imported playlist',
      artist: 'Playlist',
      image: data.image || '',
      url: data.url || '',
      type: 'playlist',
    });
  }
}

// Render an import in the shared playlist detail view, wiring the truncation
// escape hatch so it's one click from there too.
//
// The detail hero's note (spotify.js #_setPlaylistNote) renders at most ONE
// action button, and a truncated import now needs two (automatic + manual), so
// we pass no action and append our own widget into #plDetailNote instead.
function openImported(data, fromPage) {
  showImportedPlaylist({
    ...data,
    // `savedNote` is the provenance line for an already-saved import; a
    // truncation note always wins over it.
    note: data.truncated ? (data.note || TRUNCATED_NOTE) : (data.savedNote || ''),
    onImportMore: null,
  }, fromPage);
  const note = $('#plDetailNote');
  if (!note) return;
  if (data.truncated) note.appendChild(buildTruncatedActions(data));
  // A transient import can be kept; one that IS a saved playlist already is.
  if (!data.saved) {
    note.appendChild(buildSaveAction(data));
    // _setPlaylistNote only reveals the note when there's note TEXT, and an
    // untruncated import has none — so reveal it ourselves for the button.
    note.style.display = '';
  }
}

// Open a saved import (Library → Downloaded → Imported playlists) in the same
// detail view a fresh import lands in: Play All / Shuffle / + Add All stream,
// Download All stays available. `saved` is the GET /api/import/saved/{id} body.
export function openSavedImport(saved, fromPage) {
  markNewImport();   // a harvest still running belongs to a previous import
  openImported({
    source: saved.source || 'import',
    kind: 'playlist',
    id: saved.id,
    name: saved.name || 'Imported playlist',
    image: saved.image || '',
    tracks: saved.tracks || [],
    total: (saved.tracks || []).length,
    truncated: false,
    url: saved.source_url || '',
    saved: true,
    savedNote: 'Saved import — these tracks stream. They only enter Navidrome once you download them.',
  }, fromPage || store.currentPage);
}

// Which page the detail view should fall back to on Back. Re-rendering an
// already-open detail view must not repoint it at itself.
function importFromPage() {
  const detail = $('#playlistDetail');
  const open = detail && detail.style.display !== 'none';
  return open ? (store.playlistDetailSource || store.currentPage) : store.currentPage;
}

// ── Save an import into the Library ──
// A Navidrome playlist can only hold tracks the user owns, so a kept import
// lives in an app-side store (/api/import/saved) and streams from there;
// getting it into Navidrome stays the explicit "Download All". Nothing here
// auto-saves — it is always the user's click.

// Every import the user has already saved this session, so a re-render (the
// banner repaints on any import result) can't hand back an enabled Save button
// for something that is already in the Library. The track count is part of the
// identity on purpose: a harvested full list is a different thing to save than
// the 100-track partial it replaced.
const _savedKeys = new Set();
let _saving = false;

function importKey(data) {
  return [data.source || 'import', data.id || 'paste', (data.tracks || []).length].join(':');
}

// The POST body. Tracks come from the payload we already hold (what openImported
// was given) — nothing is re-fetched, and the FULL list is sent.
function savePayload(data) {
  return {
    name: data.name || 'Imported playlist',
    source: data.source || 'import',
    source_url: harvestUrl(data),
    image: data.image || '',
    tracks: (data.tracks || []).map(t => ({
      name: t.name,
      artist: t.artist || '',
      album: t.album || '',
      image: t.image || '',
      duration_ms: t.duration_ms || 0,
      id: t.id || '',
    })),
  };
}

function markSaveDone(btn) {
  btn.disabled = true;
  btn.classList.add('import-save-btn--done');
  btn.textContent = '✓ Saved to Library';
}

// Built with DOM APIs so it can be appended to either host (the banner's action
// row, the detail hero's note) after that host's innerHTML is already set.
function buildSaveAction(data, { hint = true } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'import-save';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'import-btn import-save-btn';
  btn.textContent = 'Save to Library';
  wrap.appendChild(btn);
  if (hint) {
    const why = document.createElement('span');
    why.className = 'import-save-hint';
    why.textContent = 'Keeps it in Library and streams it. Download all still gets the files.';
    wrap.appendChild(why);
  }
  if (_savedKeys.has(importKey(data))) markSaveDone(btn);
  else btn.addEventListener('click', () => saveImport(data, btn));
  return wrap;
}

async function saveImport(data, btn) {
  // Double-click guard: the button is disabled for the whole round trip and
  // stays disabled on success, so one import can't be posted twice.
  if (_saving || btn.disabled) return;
  const payload = savePayload(data);
  if (!payload.tracks.length) { showToast('Nothing to save — the import came back empty', true); return; }
  _saving = true;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Saving…';
  try {
    const res = await apiJson('/api/import/saved', { method: 'POST', body: payload }) || {};
    _savedKeys.add(importKey(data));
    markSaveDone(btn);
    const name = res.name || payload.name;
    const n = Number(res.count) || payload.tracks.length;
    // `truncated` means the server capped the list — say so rather than
    // reporting a clean save of a shorter playlist than the user just saw.
    showToast(res.truncated
      ? `Saved "${name}" — only the first ${n} track${n === 1 ? '' : 's'} were kept`
      : `Saved "${name}" to Library — ${n} track${n === 1 ? '' : 's'}`);
    // Library re-reads /api/import/saved when it hears this.
    window.dispatchEvent(new Event('savedimportschange'));
  } catch (e) {
    btn.disabled = false;
    btn.textContent = label;
    showToast(e.message || 'Could not save to Library', true);
  } finally {
    _saving = false;
  }
}

// ── Automatic full-playlist harvest ──
// The server can drive a headless browser over the public playlist page and
// scroll the whole (virtualised) list, which is what the console helper below
// does by hand. It takes 1.5-3 minutes, so the API is job-based: POST to start,
// then poll. Only one harvest runs at a time, and progress is painted into
// whichever truncation widget is currently on screen (the banner and the detail
// note can both host one).
const HARVEST_POLL_MS = 2000;
const HARVEST_TIMEOUT_MS = 4 * 60 * 1000;
const TRUNCATED_NOTE = 'The public playlist page only gave us the first 100 tracks.';

// Short, toast-sized wording per refusal. 503 = this server has no browser
// helper installed, which is not a failure of anything the user did, so it must
// not read like one; 409 = the single harvester is busy; 429 = rate limited.
const HARVEST_REFUSAL = {
  409: 'Another full-playlist collection is running — try again shortly',
  429: 'Too many collections — try again in a few minutes',
  503: 'Automatic collecting isn\'t available on this server',
};

let _harvestBusy = false;
let _harvestUI = null;         // the widget showing progress right now
let _harvestStatusText = '';   // so a mid-job re-render can restore the line

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The link to hand the harvester. `data.url` may be the whole pasted blob (the
// banner stores the raw input), so pull the URL back out of it; a spotify: URI
// carries no http(s) and passes through unchanged.
function harvestUrl(data) {
  return firstUrlIn(data.url) || String(data.url || '').trim();
}

// The truncation escape hatches: automatic first (when we have a link to feed
// it), the console helper demoted to a plain text link underneath. Built with
// DOM APIs so it can be dropped into either host after its innerHTML is set.
function buildTruncatedActions(data) {
  const wrap = document.createElement('div');
  wrap.className = 'import-harvest';

  if (harvestUrl(data)) {
    const auto = document.createElement('button');
    auto.type = 'button';
    auto.className = 'import-btn import-btn-primary import-harvest-btn';
    auto.textContent = 'Get all tracks automatically';
    auto.addEventListener('click', () => { _harvestUI = wrap; runHarvest(data); });
    wrap.appendChild(auto);
  }

  const manual = document.createElement('button');
  manual.type = 'button';
  manual.className = 'import-banner-notebtn import-harvest-manual';
  manual.textContent = 'or paste track links yourself…';
  manual.addEventListener('click', () => openImportModalForTruncated(data));
  wrap.appendChild(manual);

  const status = document.createElement('div');
  status.className = 'import-harvest-status';
  status.hidden = true;
  status.innerHTML = '<span class="import-harvest-spin"></span>' +
    '<span class="import-harvest-text"></span>';
  wrap.appendChild(status);

  // A re-render mid-job (the banner repaints on any import result) must not hand
  // the user a fresh, enabled button for a job that is already running.
  if (_harvestBusy) {
    _harvestUI = wrap;
    setHarvestRunning(true);
    setHarvestStatus(_harvestStatusText);
  }
  return wrap;
}

function setHarvestRunning(running) {
  const btn = _harvestUI && _harvestUI.querySelector('.import-harvest-btn');
  if (!btn) return;
  btn.disabled = running;
  btn.textContent = running ? 'Collecting…' : 'Get all tracks automatically';
}

function setHarvestStatus(text, { error = false } = {}) {
  _harvestStatusText = text || '';
  const ui = _harvestUI;
  if (!ui) return;
  const box = ui.querySelector('.import-harvest-status');
  if (!box) return;
  if (!text) { box.hidden = true; return; }
  box.hidden = false;
  box.classList.toggle('import-harvest-status--error', !!error);
  const spin = box.querySelector('.import-harvest-spin');
  if (spin) spin.hidden = error;
  box.querySelector('.import-harvest-text').textContent = text;
}

// FastAPI's `detail`, defensively (it can be an array of validation errors).
function detailOf(body, fallback) {
  const d = body && body.detail;
  if (Array.isArray(d)) return d[0]?.msg || fallback;
  return (typeof d === 'string' && d) ? d : fallback;
}

async function runHarvest(data) {
  if (_harvestBusy) return;                 // one job at a time, no double-start
  const url = harvestUrl(data);
  if (!url) { showToast('No playlist link to collect from', true); return; }
  const seq = _importSeq;
  _harvestBusy = true;
  setHarvestRunning(true);
  setHarvestStatus('Opening the playlist page…');
  try {
    const res = await apiFetch('/api/import/harvest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const body = await res.json().catch(() => ({}));
    // Every refusal reads the same way: the server's own (often long)
    // explanation in the status line, which wraps inside the note, and a SHORT
    // toast — showToast renders one unwrapped line, so a 160-character detail
    // there would overflow the viewport on a phone.
    if (!res.ok) {
      setHarvestStatus(detailOf(body, HARVEST_REFUSAL[res.status] || 'Could not start collecting'), { error: true });
      showToast(HARVEST_REFUSAL[res.status] || 'Could not collect the full list', true);
      return;
    }
    // A cached harvest comes back finished on the POST itself.
    if (body.status === 'done') { finishHarvest(data, body, seq); return; }
    if (!body.job_id) throw new Error('The server did not return a job');
    const done = await pollHarvest(body.job_id);
    finishHarvest(data, done, seq);
  } catch (e) {
    // The partial import stays exactly as it was — this only reports.
    setHarvestStatus(e.message || 'Collecting failed', { error: true });
    showToast(e.toast || e.message || 'Collecting the full list failed', true);
  } finally {
    _harvestBusy = false;
    setHarvestRunning(false);
  }
}

// Poll until the job reports done; throws on error, on a dead server, or when
// the cap is reached. Resolves with the final status payload.
async function pollHarvest(jobId) {
  const deadline = Date.now() + HARVEST_TIMEOUT_MS;
  let misses = 0;
  while (Date.now() < deadline) {
    await sleep(HARVEST_POLL_MS);
    let st;
    try {
      st = await apiJson(`/api/import/harvest/${encodeURIComponent(jobId)}`);
      misses = 0;
    } catch (e) {
      // A blip mid-harvest shouldn't throw away a 2-minute job.
      if (++misses >= 3) throw new Error(e.message || 'Lost contact with the server');
      continue;
    }
    if (!st) continue;
    if (st.status === 'done') return st;
    if (st.status === 'error') throw new Error(st.error || 'Collecting the full list failed');
    // The live number arrives as `progress` (an absolute track count, updated as
    // the sidecar scrolls) while `count` stays 0 until the job finishes — read
    // whichever is populated so a swap on either side can't blank the line.
    const n = Math.max(Number(st.count) || 0, Number(st.progress) || 0);
    setHarvestStatus(n > 0
      ? `Collecting… ${n} track${n === 1 ? '' : 's'}`
      : (st.status === 'queued' ? 'Waiting for a free browser…' : 'Scrolling the playlist page…'));
  }
  // Long form in the (wrapping) status line, short form in the one-line toast.
  const err = new Error('Still collecting after 4 minutes — your imported tracks are untouched. Try again in a moment.');
  err.toast = 'Collecting is taking too long — try again in a moment';
  throw err;
}

// Swap the partial import for the full list. Everything downstream (Play all /
// + Add to queue / Download all) reads the same shapes, so re-opening through
// openImported is the whole integration.
function finishHarvest(data, res, seq) {
  const tracks = res.tracks || [];
  if (!tracks.length) throw new Error('Collecting finished but found no tracks');
  const full = {
    ...data,
    name: res.name || data.name,
    image: res.image || data.image,
    tracks,
    total: tracks.length,
    truncated: false,
    note: '',
  };
  // A newer import happened while we were collecting — never paint over it. The
  // result is cached server-side, so re-importing the link is instant.
  if (seq !== _importSeq) {
    showToast(`Collected all ${tracks.length} tracks — import that link again to open them`);
    return;
  }
  const banner = bannerEl();
  const bannerUp = banner && banner.style.display !== 'none' && _bannerKey;
  const fromPage = importFromPage();
  if (bannerUp) renderBanner(full);
  showToast(`Imported all ${tracks.length} tracks`);
  openImported(full, fromPage);
}

// ── The "grab the whole playlist" helper ──
// A Spotify link alone can never give us more than 100 tracks: the public embed
// page carries only the first 100 and ignores offset/limit. The web player gets
// the rest from a private, TOTP-signed endpoint whose own response says using it
// is "not permitted under the Spotify Developer Terms" — so we don't replicate
// it server-side. Instead the USER runs this in their own browser, on the page
// they legitimately opened, and pastes the resulting links into the import box.
//
// Shipped as source text (via Function.prototype.toString) rather than a string
// literal so there is nothing to escape and `node --check` validates it. It runs
// on open.spotify.com, so it must stay 100% self-contained — no imports, no
// globals of ours, no throwing on a page that isn't a playlist.
async function harvestSpotifyPlaylist() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const seen = new Set();

  const grab = () => document.querySelectorAll('a[href*="/track/"]').forEach(a => {
    const m = (a.getAttribute('href') || '').match(/\/track\/([A-Za-z0-9]{22})/);
    if (m) seen.add('https://open.spotify.com/track/' + m[1]);
  });

  // The track list is virtualised: only the visible rows exist in the DOM, so
  // the tallest scrollable element has to be scrolled to page the rest in.
  const scroller = () => [...document.querySelectorAll('*')]
    .filter(e => e.scrollHeight > e.clientHeight + 200 && e.clientHeight > 200)
    .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];

  const hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;' +
    'padding:10px 14px;border-radius:10px;background:#1db954;color:#000;' +
    'font:600 13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.4)';
  const say = (text) => { hud.textContent = 'MusicSeeker: ' + text; };
  say('scanning…');
  document.body.appendChild(hud);

  grab();
  let stagnant = 0, prev = 0;
  for (let i = 0; i < 200 && stagnant < 8; i++) {
    const el = scroller();
    if (el) el.scrollTop += el.clientHeight * 0.85; else window.scrollBy(0, 900);
    await sleep(550);
    grab();
    if (seen.size === prev) stagnant++; else stagnant = 0;
    prev = seen.size;
    say('collected ' + seen.size + ' tracks…');
  }
  hud.remove();

  if (!seen.size) {
    alert('MusicSeeker: no track links found on this page.\n\n' +
      'Open a Spotify playlist or album page, let it load, then run this again.');
    return;
  }

  const list = [...seen].join('\n');
  // Clipboard fallback: a readonly textarea, focused and selected, so Ctrl+C works.
  const manualCopy = () => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;padding:24px;' +
      'background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center';
    const box = document.createElement('div');
    box.style.cssText = 'background:#121212;color:#fff;border-radius:12px;padding:16px;' +
      'width:640px;max-width:100%;font:13px/1.5 system-ui,sans-serif';
    const label = document.createElement('div');
    label.style.cssText = 'font-weight:600;margin-bottom:10px';
    label.textContent = 'MusicSeeker: ' + seen.size + ' track links. Press Ctrl+C ' +
      '(Cmd+C on a Mac) to copy, then click outside this box to close it.';
    const field = document.createElement('textarea');
    field.readOnly = true;
    field.value = list;
    field.style.cssText = 'width:100%;height:40vh;background:#000;color:#eee;' +
      'border:1px solid #333;border-radius:8px;padding:10px;font:12px/1.4 monospace';
    box.appendChild(label);
    box.appendChild(field);
    wrap.appendChild(box);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) wrap.remove(); });
    document.body.appendChild(wrap);
    field.focus();
    field.select();
  };

  try {
    await navigator.clipboard.writeText(list);
    alert('MusicSeeker: copied ' + seen.size + ' track links to the clipboard.\n\n' +
      'Paste them into the MusicSeeker import box.');
  } catch (e) {
    manualCopy();
  }
}

// Console form: paste, press Enter. Bookmarklet form: `void` keeps the returned
// promise from replacing the page in browsers that navigate on a truthy result.
const HARVEST_SNIPPET = '(' + String(harvestSpotifyPlaylist) + ')();';
const HARVEST_BOOKMARKLET = 'javascript:' + encodeURIComponent('void (' + String(harvestSpotifyPlaylist) + ')();');

const HARVEST_STEPS = [
  'Copy the helper below.',
  'Open the playlist on open.spotify.com in a browser tab and let the page load.',
  'Open the browser console (F12 → Console), paste the helper and press Enter.',
  'Wait — it scrolls the list itself and reports how many tracks it found.',
  'Come back here and paste the copied links into the box above.',
];

// Reveal `field` with `text` pre-selected. The manual path for every clipboard
// refusal (no permission, no secure context, an older browser).
function revealForManualCopy(field, text) {
  field.value = text;
  field.style.display = '';
  autoFocus(field, { select: true });
}

async function copyHelper(text, label, field) {
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard API');
    await navigator.clipboard.writeText(text);
    field.style.display = 'none';
    showToast(`${label} copied to the clipboard`);
  } catch (e) {
    revealForManualCopy(field, text);
    showToast(`Couldn't reach the clipboard — the ${label.toLowerCase()} is selected below, press Ctrl+C`, true);
  }
}

// Built with DOM APIs on purpose: the snippet and the bookmarklet both contain
// quotes, so interpolating them into innerHTML would break out of the attribute.
function buildHarvestHelper() {
  const box = document.createElement('details');
  box.className = 'import-helper';

  const summary = document.createElement('summary');
  summary.className = 'import-helper-summary';
  summary.textContent = 'More than 100 tracks? …or do it yourself in your browser';
  box.appendChild(summary);

  const why = document.createElement('p');
  why.className = 'import-helper-why';
  why.textContent = 'A Spotify playlist link alone gives at most 100 tracks. ' +
    'Normally “Get all tracks automatically” on the import handles the rest for you — ' +
    'this is the manual alternative for when that isn’t available: it grabs the whole ' +
    'list from the playlist page in your own browser.';
  box.appendChild(why);

  const steps = document.createElement('ol');
  steps.className = 'import-helper-steps';
  HARVEST_STEPS.forEach((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    steps.appendChild(li);
  });
  box.appendChild(steps);

  const field = document.createElement('textarea');
  field.className = 'import-helper-field';
  field.readOnly = true;
  field.rows = 4;
  field.style.display = 'none';

  const actions = document.createElement('div');
  actions.className = 'import-helper-actions';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'import-btn';
  copyBtn.textContent = 'Copy helper';
  copyBtn.addEventListener('click', () => copyHelper(HARVEST_SNIPPET, 'Helper', field));
  const markBtn = document.createElement('button');
  markBtn.type = 'button';
  markBtn.className = 'import-btn';
  markBtn.textContent = 'Copy as bookmarklet';
  markBtn.addEventListener('click', () => copyHelper(HARVEST_BOOKMARKLET, 'Bookmarklet', field));
  actions.appendChild(copyBtn);
  actions.appendChild(markBtn);
  box.appendChild(actions);

  const markHint = document.createElement('p');
  markHint.className = 'import-helper-why';
  markHint.textContent = 'The bookmarklet is the same helper as a bookmark: paste it as a ' +
    'new bookmark’s address, then it’s one click on the playlist page next time.';
  box.appendChild(markHint);

  box.appendChild(field);
  return box;
}

// ── Import modal (link OR pasted track links / "Artist - Title" lines) ──
// utils.js has no multi-line modal (showInputModal is single-line and
// showPlaylistFormModal is a name+description form), so this is a local one in
// the same overlay style.
function showImportModal({ hint = '', prefill = '' } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.setAttribute('aria-label', 'Import playlist');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);';
    const modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg-card);border-radius:16px;padding:20px;min-width:280px;max-width:460px;width:calc(100vw - 32px);display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.5);';
    modal.innerHTML = `
      <div style="font-size:15px;font-weight:600;margin-bottom:10px;">Import playlist</div>
      <div style="font-size:12px;color:var(--text-muted);line-height:1.5;margin-bottom:10px;">
        ${hint ? `${esc(hint)}<br>` : ''}Paste a Spotify or Deezer playlist/album link — or the playlist's track links (in Spotify: select all &rarr; Copy links), one per line. Plain <em>Artist - Title</em> lines work too.
      </div>
      <textarea class="import-modal-field" rows="6" placeholder="https://open.spotify.com/playlist/…" style="padding:11px 12px;border:1px solid var(--border);background:var(--bg-elevated);color:var(--text);border-radius:10px;font-size:13px;outline:none;resize:vertical;font-family:inherit;"></textarea>
      <div class="import-modal-actions" style="display:flex;gap:8px;margin-top:14px;">
        <button class="import-modal-ok" style="flex:1;padding:10px;border:none;background:var(--accent);color:#000;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;">Import</button>
        <button class="import-modal-cancel" style="flex:1;padding:10px;border:1px solid var(--border);background:none;color:var(--text-muted);border-radius:10px;cursor:pointer;font-size:13px;">Cancel</button>
      </div>`;
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    // Secondary and collapsed, but always available: the 100-track ceiling isn't
    // visible until after an import, and the user may want it before pasting.
    modal.insertBefore(buildHarvestHelper(), modal.querySelector('.import-modal-actions'));
    const field = modal.querySelector('.import-modal-field');
    field.value = prefill || '';
    const done = (val) => { document.removeEventListener('keydown', onKey); overlay.remove(); resolve(val); };
    const submit = () => { const v = field.value.trim(); done(v || null); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      // Enter inserts a newline (multi-line input); Ctrl/Cmd+Enter submits.
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    };
    document.addEventListener('keydown', onKey);
    modal.querySelector('.import-modal-ok').addEventListener('click', submit);
    modal.querySelector('.import-modal-cancel').addEventListener('click', () => done(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    trapFocus(overlay);
    setTimeout(() => autoFocus(field), 30);
  });
}

// Entry point for the Library "Import playlist…" button and the truncation note.
export async function openImportModal(opts = {}) {
  const text = await showImportModal(opts);
  if (!text) return;
  await runImport(text);
}

function openImportModalForTruncated(data) {
  const total = data.total || (data.tracks || []).length;
  return openImportModal({
    hint: `Paste the playlist's track links to import all ${total > 0 ? 'of the ' : ''}tracks — the public page only gave us ${total}.`,
  });
}

// Sniff which endpoint the pasted blob wants: a playlist/album link anywhere in
// it → the collection import; anything else (track links, "Artist - Title"
// lines) → the per-track import.
export async function runImport(text) {
  if (parseMixLink(text)) {
    showToast('That\'s a Mixcloud/SoundCloud mix — paste it into Search to download it', true);
    return null;
  }
  const link = parseCollectionLink(text);
  markNewImport();   // any harvest still running is now for the previous import
  showToast('Importing…');
  try {
    if (link) {
      const data = await apiJson('/api/import/playlist', { method: 'POST', body: { url: text.trim() } });
      openImported({ ...data, url: firstUrlIn(text) || '' }, store.currentPage);
      return data;
    }
    const data = await apiJson('/api/import/tracks', { method: 'POST', body: { text } });
    const tracks = data.tracks || [];
    if (!tracks.length) {
      showToast('Nothing recognised in that text', true);
      return data;
    }
    // Surface every way the backend can return less than what was pasted —
    // silently handing back a short list is the bug class this feature exists to
    // avoid. `capped` = the paste exceeded the per-request entry limit,
    // `timed_out` = the resolve deadline hit and these are partial results.
    if (data.capped || data.timed_out) {
      showToast(data.capped
        ? `Imported the first ${tracks.length} tracks — paste the rest separately`
        : `Imported ${tracks.length} of ${data.requested} tracks before timing out — try again for the rest`, true);
    } else if (data.failed) {
      showToast(`Imported ${tracks.length} of ${data.requested} tracks`);
    }
    const shortfall = data.capped || data.timed_out;
    openImported({
      source: 'paste',
      kind: 'playlist',
      id: 'paste',
      name: `Imported tracks (${tracks.length})`,
      image: tracks[0] ? tracks[0].image : '',
      tracks,
      total: tracks.length,
      truncated: !!shortfall,
      note: shortfall
        ? (data.capped
            ? `Only the first ${tracks.length} pasted entries were imported. Paste the remainder as a second import.`
            : `Resolving timed out after ${tracks.length} of ${data.requested} tracks. Paste the remainder as a second import.`)
        : '',
      url: '',
    }, store.currentPage);
    return data;
  } catch (e) {
    showToast(e.message || 'Import failed', true);
    return null;
  }
}

// The banner/detail "source link" we show and hand to the download job: the
// first http(s) URL in the pasted text, since the user may have pasted a whole
// sentence around it.
function firstUrlIn(text) {
  const m = String(text || '').match(/https?:\/\/\S+/);
  return m ? m[0].replace(/[)\]}.,]+$/, '') : '';
}

// ── Paste-a-URL-into-search detection ──
// Our own listener on #searchInput. It never calls preventDefault and never
// clears or rewrites the input — search.js's listener keeps running exactly as
// before (it just searches for a URL and finds nothing, which is why the banner
// hides #searchResults while it's up).
function onSearchInputChanged() {
  const input = $('#searchInput');
  if (!input) return;
  const raw = input.value || '';
  // A Mixcloud/SoundCloud mix is one file to download, not a list to import.
  const mix = parseMixLink(raw);
  if (mix) { showMixBanner(mix); return; }
  const song = parseSongLink(raw);
  if (song) { openSongLink(song, raw.trim()); return; }
  const link = parseCollectionLink(raw);
  if (!link) {
    clearTimeout(_debounceTimer);
    // A track link pasted into search isn't a collection — point at the modal
    // rather than silently doing nothing.
    if (TRACK_LINK_RE.test(raw)) {
      _bannerKey = '';
      renderBannerHint('That\'s a track link — use Library → Import playlist… to import a list of them.');
      return;
    }
    hideBanner();
    return;
  }
  const key = `${link.source}:${link.kind}:${link.id}`;
  // Same link already shown or in flight — return WITHOUT touching the pending
  // timer. A real paste fires `input` and then `paste`, so this runs twice for
  // one action; clearing the timer here (as it used to) cancelled the scheduled
  // import and left the banner stuck on "Loading…" for every actual paste.
  if (key === _bannerKey) return;
  clearTimeout(_debounceTimer);
  // Cancel search.js's own debounced search for this value: it would run a real
  // query for the raw URL (finding nothing) and persist the whole link as a
  // recent-search chip. This is the one case where pre-empting it is correct.
  clearTimeout(store.searchTimeout);
  _bannerKey = key;
  renderBannerLoading(link);
  // Debounced: a URL typed (or dictated) character by character parses as soon
  // as the id is long enough, so only the settled value should hit the API.
  const gen = ++_bannerGen;
  _debounceTimer = setTimeout(() => importForBanner(raw.trim(), key, gen), 450);
}

// Same key/generation discipline as the collection banner below: one request
// per settled link, and a stale answer never paints over a newer one.
function showMixBanner(mix) {
  const key = `mix:${mix.url}`;
  if (key === _bannerKey) return;
  clearTimeout(_debounceTimer);
  clearTimeout(store.searchTimeout);
  _bannerKey = key;
  const el = bannerEl();
  if (!el) return;
  renderMixLoading(el, mix);
  el.style.display = '';
  _setResultsHidden(true);
  const gen = ++_bannerGen;
  _debounceTimer = setTimeout(async () => {
    try {
      const info = await fetchMixInfo(mix.url);
      if (gen !== _bannerGen || key !== _bannerKey) return;
      renderMixBanner(el, info);
      el.style.display = '';
      _setResultsHidden(true);
    } catch (e) {
      if (gen !== _bannerGen || key !== _bannerKey) return;
      renderBannerHint(e.message || 'Not a mix link');
      addMixSearchAction(bannerEl(), mix.url);
    }
  }, 450);
}

// One song's link: read its title and search for that, as if it had been typed. Same
// key/generation discipline as the banners. search.js leaves such a value alone.
function openSongLink(song, url) {
  if (song.source === 'youtube') {
    clearTimeout(_debounceTimer);
    _bannerKey = '';
    renderBannerHint('A YouTube link can’t be searched. Type the song’s name, or search Mixes for a DJ set.');
    return;
  }
  const key = `song:${song.source}:${song.id}`;
  if (key === _bannerKey) return;
  clearTimeout(_debounceTimer);
  _bannerKey = key;
  renderBannerLoading({ source: song.source, kind: 'track' });
  const gen = ++_bannerGen;
  _debounceTimer = setTimeout(async () => {
    let track = null;
    try {
      const data = await apiJson('/api/import/tracks', { method: 'POST', body: { text: url } });
      track = (data.tracks || [])[0];
    } catch (e) { console.warn('Song link failed', e); }
    if (gen !== _bannerGen || key !== _bannerKey) return;
    if (!track || !track.name) {
      _bannerKey = '';   // Enter on the same link tries again
      renderBannerHint('That link could not be read. Type the song’s name instead.');
      return;
    }
    hideBanner();
    $('#searchInput').value = `${track.artist || ''} ${track.name}`.trim();
    if (store.searchType !== 'all') setSearchType('track');   // an album or a DJ set of that name is not the song
    doSearch();
  }, 450);
}

async function importForBanner(url, key, gen) {
  try {
    const data = await apiJson('/api/import/playlist', { method: 'POST', body: { url } });
    if (gen !== _bannerGen || key !== _bannerKey) return;  // superseded
    renderBanner({ ...data, url });
  } catch (e) {
    if (gen !== _bannerGen || key !== _bannerKey) return;
    renderBannerHint(e.message || 'Not a playlist link');
  }
}

// For a query put back by history (search.js restoreSearchEntry), which fires no `input`:
// true when the box holds a link and the banner speaks for it, so nothing is to be searched.
export function refreshBanner() {
  onSearchInputChanged();
  const el = bannerEl();
  return !!el && el.style.display !== 'none';
}

// ── Init (called from app.js) ──
export function init() {
  const input = $('#searchInput');
  if (input) {
    input.addEventListener('input', onSearchInputChanged);
    // 'paste' fires before the value updates, so read it on the next tick. The
    // browser also fires 'input' right after — onSearchInputChanged is
    // idempotent for an unchanged link, so the duplicate call is free.
    input.addEventListener('paste', () => setTimeout(onSearchInputChanged, 0));
  }
  const clear = $('#searchClear');
  if (clear) clear.addEventListener('click', hideBanner);

  // Both paths that re-show the search page (back out of the playlist detail
  // view, or tap Search in the nav) reset #searchResults' inline display.
  window.addEventListener('popstate', () => setTimeout(reassertResultsHidden, 0));
  document.addEventListener('click', (e) => {
    if (e.target.closest('.nav-btn[data-page="search"], .bnav-btn[data-page="search"]')) {
      setTimeout(reassertResultsHidden, 0);
    }
  });
}
