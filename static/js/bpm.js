// bpm.js — BPM badges, filtering, and playlist analysis

import { $, $$, showToast } from './utils.js';
import { apiJson } from './api.js';

// In-memory BPM cache (artist::name → bpm data)
const _cache = {};

// Below this confidence a cached BPM is treated as "low confidence". When the
// "include low-confidence" toggle is OFF, such tracks behave like unknown-BPM
// for filtering/play purposes. Keep in sync with the DJ engine's expectations.
const CONF_FLOOR = 0.5;

// Coverage threshold: if more than this fraction of a list's tracks have no
// known BPM, the tempo controls render disabled (owned-only reality).
const LOW_COVERAGE_RATIO = 0.8;

/** Fetch cached BPM data for a playlist (no analysis, fast). */
export async function fetchPlaylistBpm(playlistId) {
  try {
    const data = await apiJson(`/api/bpm/playlist/${playlistId}`);
    if (data && data.tracks) {
      for (const t of data.tracks) _cache[_key(t.name, t.artist)] = t;
    }
    return data;
  } catch { return null; }
}

/**
 * Bulk-hydrate the BPM cache for an arbitrary track list (album / Spotify
 * playlist / search) in ONE cached-only request — avoids N slow serial calls.
 * Populates _cache using the same loop as fetchPlaylistBpm. Returns the raw
 * response or null on failure.
 */
export async function hydrateBpmByName(tracks) {
  if (!tracks || !tracks.length) return null;
  const payload = tracks
    .filter(t => t && (!t.type || t.type === 'track'))
    .map(t => ({ name: t.name || '', artist: t.artist || '' }));
  if (!payload.length) return null;
  try {
    const data = await apiJson('/api/bpm/lookup-by-name', {
      method: 'POST',
      body: { tracks: payload },
    });
    if (data && data.tracks) {
      for (const t of data.tracks) _cache[_key(t.name, t.artist)] = t;
    }
    return data;
  } catch { return null; }
}

/** Put analysis entries straight into the in-memory cache (node tests of Smart Queue). */
export function primeBpmCache(entries) {
  for (const t of entries || []) _cache[_key(t.name, t.artist)] = t;
}

/** Get cached BPM for a track. Returns number or null. */
export function getCachedBpm(name, artist) {
  return displayBpm(_cache[_key(name, artist)]);
}

/**
 * BPM usable for filtering. When includeLowConf is false, a cached entry whose
 * confidence is below CONF_FLOOR is treated as unknown (returns null), so shaky
 * detections don't silently pollute a tempo subset. Legacy entries without a
 * confidence field are treated as low-confidence (0) rather than silently trusted.
 */
function _effectiveBpm(name, artist, includeLowConf) {
  const entry = _cache[_key(name, artist)];
  if (!entry || entry.bpm == null) return null;
  const conf = entry.confidence == null ? 0 : entry.confidence;
  if (!includeLowConf && conf < CONF_FLOOR) return null;
  return displayBpm(entry);
}

/**
 * Coverage stats for a rendered track container.
 * Returns { total, known, noBpm } where `total` counts only track cards.
 * `known` respects the include-low-confidence flag (default true).
 */
export function coverageSummary(containerId, includeLowConf = true) {
  const container = typeof containerId === 'string' ? $(containerId) : containerId;
  let total = 0, known = 0;
  if (container) {
    $$('.card', container).forEach(card => {
      if (!card.dataset.item) return;
      let item;
      try { item = JSON.parse(card.dataset.item); } catch { return; }
      if (item.type && item.type !== 'track') return;
      total++;
      if (_effectiveBpm(item.name, item.artist, includeLowConf) != null) known++;
    });
  }
  return { total, known, noBpm: total - known };
}

/** The line beside the tempo filter. `shown` = rows left by an active filter, null = no filter. */
export function coverageText(cov, shown = null) {
  if (!cov.total) return '';
  if (shown != null) {
    return `Showing ${shown} of ${cov.total}` + (cov.noBpm ? ` \u00b7 ${cov.noBpm} without BPM hidden` : '');
  }
  return `BPM for ${cov.known} of ${cov.total} tracks` + (cov.noBpm ? ` (${cov.noBpm} without)` : '');
}

/** The tempo presets, on the scale the badges show (`displayBpm`): the stored BPM is
 *  folded into 60–120 and a calm track's felt tempo is halved below that, so a 128 BPM
 *  house track reads 64. Bounds on the old 90/110 split left "Fast 110+" nearly empty and
 *  put every house track under "Slow". The stored data is never changed for this.
 *  NOTE: the DJ panel's Tempo preference (djmix.js `_bandOk`) still uses 90/110. */
export const TEMPO_PRESETS = [
  { label: 'Slow &lt;75', min: 0, max: 75 },
  { label: 'Mid 75–95', min: 75, max: 95 },
  { label: 'Fast 95+', min: 95, max: 999 },
];
export const TEMPO_SCALE_NOTE = 'BPM on the half-time scale shown on the tracks (about 50–120): a 128 BPM track reads 64';
const TEMPO_INPUT_MIN = 30, TEMPO_INPUT_MAX = 130;

/** Get full cached DJ data (bpm, key, camelot, beat_grid). Returns object or null. */
export function getDjData(name, artist) {
  return _cache[_key(name, artist)] || null;
}

// Tracks the server has answered "owned: false" for (key -> expiry ms). The server,
// not the client, decides what counts as downloaded; the client only remembers the
// answer so it does not ask again.
const _notOwned = new Map();
const NOT_OWNED_TTL_MS = 10 * 60 * 1000;

/** True when the server said this track has no audio to analyse (remembered for the session). */
export function isBpmUnavailable(name, artist) {
  const key = _key(name, artist);
  const exp = _notOwned.get(key);
  if (exp == null) return false;
  if (exp <= Date.now()) { _notOwned.delete(key); return false; }
  return true;
}

/** Forget every "not downloaded" answer; called when a download finishes, since the
 *  job does not say which track it brought in. */
/** Its audio has just reached the server: asking about this track makes sense again. */
export function askBpmAgain(name, artist) { _notOwned.delete(_key(name, artist)); }

/** One track's tempo, measured on a recording that has been replaced. */
export function forgetBpm(name, artist) { delete _cache[_key(name, artist)]; _notOwned.delete(_key(name, artist)); }

export function forgetBpmUnavailable() { _notOwned.clear(); }

/** Fetch and cache BPM/DJ data for a single track. Triggers server analysis if needed. */
// One request per track at a time. The queue row, the engine's pre-analysis, Smart
// Queue and the badges all ask for the same uncached track at once; each used to open
// its own request, and an analysis takes seconds — five of them held five of the six
// HTTP/1.1 connections a browser allows per host, and every other request waited.
const _inflight = new Map();

// `bulk`: one of a list being analysed. The server ranks it behind a track about to be
// played, and it is not registered in _inflight, so the player's own request for the same
// track still goes out and moves it up.
export async function fetchTrackBpm(name, artist, { bulk = false } = {}) {
  const key = _key(name, artist);
  if (_cache[key]) return _cache[key];
  if (isBpmUnavailable(name, artist)) return null;
  if (_inflight.has(key)) return _inflight.get(key);
  if (bulk) return _fetchTrackBpm(name, artist, key, true);
  const p = _fetchTrackBpm(name, artist, key).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

async function _fetchTrackBpm(name, artist, key, bulk = false) {
  try {
    const data = await apiJson(`/api/bpm/track?name=${encodeURIComponent(name)}&artist=${encodeURIComponent(artist)}${bulk ? '&bulk=1' : ''}`);
    // owned:false = no audio to open; analysable:false = owned, but never analysed
    // (a downloaded DJ mix). Either way there is nothing to ask again for a while.
    if (data && (data.owned === false || data.analysable === false)) {
      _notOwned.set(key, Date.now() + NOT_OWNED_TTL_MS);
      return null;
    }
    if (data && data.bpm) {
      _cache[key] = data;
      return data;
    }
  } catch {}
  return null;
}

/** Add BPM badges to rendered cards in a container. */
// Energy is shown only from feature version 2 on: version 1 measured mastering
// loudness, and a meter that mixes the two would rank a loud ballad over a track
// that drives. The server re-analyses old entries in the background.
export const ENERGY_MIN_VERSION = 3;   // 3 = with the felt tempo; 2 and 3 are not comparable

/** The tempo to SHOW and filter by: the felt tempo when the server found the stored
 *  (folded, 60–120) BPM an octave away from what a listener taps. The DJ engine keeps
 *  mixing on `entry.bpm` — never use this for beat grids or tempo matching. */
export function displayBpm(entry) {
  if (!entry) return null;
  const felt = Number(entry.tempo_feel);
  return (Number.isFinite(felt) && felt > 0) ? felt : (entry.bpm ?? null);
}

/** 1..5 for a cached entry's energy, or null when there is none worth showing. */
export function energyLevel(entry) {
  if (!entry || !(entry.feature_version >= ENERGY_MIN_VERSION)) return null;
  if (entry.energy == null) return null;          // analysed, but the energy could not be measured
  const e = Number(entry.energy);
  if (!Number.isFinite(e)) return null;
  return Math.max(1, Math.min(5, Math.floor(e * 5) + 1));
}

function _energyBadge(entry) {
  const level = energyLevel(entry);
  if (level == null) return null;
  const el = document.createElement('span');
  el.className = 'energy-badge';
  el.dataset.level = String(level);
  const pct = Math.round(Number(entry.energy) * 100);
  el.title = `Energy ${pct} %`;
  el.setAttribute('aria-label', `Energy ${level} of 5`);
  for (let i = 1; i <= 5; i++) {
    const bar = document.createElement('i');
    if (i <= level) bar.className = 'on';
    el.appendChild(bar);
  }
  return el;
}

/** The energy meter of a track as an element, or null (used by the queue panel). */
export function energyBadgeFor(name, artist) {
  return _energyBadge(_cache[_key(name, artist)]);
}

/** The BPM badge of a track as an element, or null when its tempo is unknown
 *  (used by the playlist manager, which draws its own rows). */
export function bpmBadgeFor(name, artist) {
  const bpm = getCachedBpm(name, artist);
  if (bpm == null) return null;
  const badge = document.createElement('span');
  badge.className = 'bpm-badge';
  badge.textContent = `${Math.round(bpm)} BPM`;
  const e = getDjData(name, artist);
  if (e && e.bpm && Math.abs(e.bpm - bpm) > 1) badge.title = `Feels like ${Math.round(bpm)} BPM · mixed at ${Math.round(e.bpm)}`;
  return badge;
}

export function addBpmBadges(container) {
  const cards = $$(`.card`, typeof container === 'string' ? $(container) : container);
  for (const card of cards) {
    if (!card.dataset.item) continue;
    try {
      const item = JSON.parse(card.dataset.item);
      if (item.type && item.type !== 'track') continue;
      const bpm = getCachedBpm(item.name, item.artist);
      if (bpm == null) continue;
      if (!card.querySelector('.energy-badge')) {
        const eb = _energyBadge(getDjData(item.name, item.artist));
        const anchor = card.querySelector('.card-meta') || card.querySelector('.song-duration');
        if (eb && anchor) {
          if (anchor.classList.contains('card-meta')) anchor.prepend(eb);
          else anchor.parentNode.insertBefore(eb, anchor);
        }
      }
      if (card.querySelector('.bpm-badge')) continue;
      const badge = bpmBadgeFor(item.name, item.artist);
      const meta = card.querySelector('.card-meta');
      if (meta) {
        meta.prepend(badge);
      } else {
        // Flat song-row (album/playlist list) has no .card-meta — sit the badge
        // next to the duration on the right of the row.
        const dur = card.querySelector('.song-duration');
        if (!dur) continue;
        dur.parentNode.insertBefore(badge, dur);
      }
    } catch {}
  }
}

/** Take a container's filter bar and its "no tracks" line away: they speak of the previous list. */
export function removeTempoFilter(tracksContainerId) {
  const box = $(tracksContainerId);
  if (!box || !box.parentNode) return;
  box.parentNode.querySelectorAll(':scope > .bpm-filter, :scope > .bpm-empty').forEach(e => e.remove());
}

/** The filter bar mounted above a container, or null. */
export function mountedTempoFilter(tracksContainerId) {
  const box = $(tracksContainerId);
  return (box && box.parentNode && box.parentNode.querySelector(':scope > .bpm-filter')) || null;
}

/**
 * Build BPM filter bar.
 * @param {string} tracksContainerId  selector for the track-card container.
 * @param {object} [opts]
 *   - allowAnalyze {boolean=true}: show the "Analyze" action in the not-analyzed
 *     toast. Set false for unowned views where on-demand analysis mostly 404s.
 */
export function createBpmFilter(tracksContainerId, opts = {}) {
  const allowAnalyze = opts.allowAnalyze !== false;
  // Shown after the list when a filter leaves nothing in it. Beside the container, not
  // inside: library.js names a row by its position there.
  const empty = document.createElement('div');
  empty.className = 'empty-state bpm-empty';
  empty.innerHTML = '<p>No tracks in this tempo range</p>';
  const el = document.createElement('div');
  el.className = 'bpm-filter';
  el.innerHTML = `
    <button class="bpm-preset active" data-min="0" data-max="999" aria-pressed="true">All</button>
    ${TEMPO_PRESETS.map(p => `<button class="bpm-preset" data-min="${p.min}" data-max="${p.max}" aria-pressed="false" title="${TEMPO_SCALE_NOTE}">${p.label}</button>`).join('')}
    <span class="bpm-filter-sep">|</span>
    <label class="bpm-range-label" title="${TEMPO_SCALE_NOTE}">
      <input type="number" class="bpm-range-input" id="bpmMin" min="${TEMPO_INPUT_MIN}" max="${TEMPO_INPUT_MAX}" placeholder="Min" aria-label="Minimum BPM">
      &ndash;
      <input type="number" class="bpm-range-input" id="bpmMax" min="${TEMPO_INPUT_MIN}" max="${TEMPO_INPUT_MAX}" placeholder="Max" aria-label="Maximum BPM">
    </label>
    <span class="bpm-filter-sep">|</span>
    <button class="bpm-preset" id="bpmPlayFiltered">&#9654; Play filtered</button>
    <button class="bpm-preset" id="bpmPlayRamp">&#9654; Play slow&rarr;fast</button>
    <span class="bpm-filter-sep">|</span>
    <label class="bpm-lowconf-label" title="Include tracks whose BPM detection is low-confidence">
      <input type="checkbox" id="bpmLowConf" checked> Include uncertain BPM
    </label>
    <span class="bpm-coverage" id="bpmCoverage"></span>
  `;

  // Tracks the active bucket so the play buttons know whether to exclude
  // unknown-BPM tracks. "All" (min 0 / max 999) means include everything.
  let _activeMin = 0, _activeMax = 999;

  const _includeLowConf = () => !!el.querySelector('#bpmLowConf').checked;

  // Whether a non-"All" bucket/range is active. Tracks without a usable BPM are then
  // left out, of the list and of what the play buttons start.
  const _filterActive = () => !(_activeMin <= 0 && _activeMax >= 999);

  const _updateCoverage = () => {
    const cov = coverageSummary(tracksContainerId, _includeLowConf());
    const badge = el.querySelector('#bpmCoverage');
    if (!badge) return;
    const shown = $$('.card', $(tracksContainerId)).filter(c => c.dataset.item && c.style.display !== 'none').length;
    badge.textContent = coverageText(cov, _filterActive() ? shown : null);
  };

  const apply = (min, max) => {
    _activeMin = min; _activeMax = max;
    const container = $(tracksContainerId);
    if (!container) return;
    const inc = _includeLowConf();
    const all = !_filterActive();
    let rows = 0, shown = 0;
    $$('.card', container).forEach(card => {
      if (!card.dataset.item) return;
      try {
        const item = JSON.parse(card.dataset.item);
        const bpm = _effectiveBpm(item.name, item.artist, inc);
        const on = all || (bpm != null && bpm >= min && bpm <= max);
        card.style.display = on ? '' : 'none';
        rows++;
        if (on) shown++;
      } catch {}
    });
    if (rows && !shown) container.after(empty); else empty.remove();
    _updateCoverage();
    container.dispatchEvent(new CustomEvent('ms-tempo-filter'));   // library.js: the selection
  };

  el.querySelectorAll('.bpm-preset').forEach(btn => {
    if (btn.id === 'bpmPlayFiltered' || btn.id === 'bpmPlayRamp') return;
    btn.addEventListener('click', () => {
      el.querySelectorAll('.bpm-preset').forEach(b => {
        if (b.id === 'bpmPlayFiltered' || b.id === 'bpmPlayRamp') return;
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      const min = parseInt(btn.dataset.min), max = parseInt(btn.dataset.max);
      el.querySelector('#bpmMin').value = min > 0 ? min : '';
      el.querySelector('#bpmMax').value = max < 999 ? max : '';
      apply(min, max);
    });
  });

  const onRange = () => {
    el.querySelectorAll('.bpm-preset').forEach(b => {
      if (b.id === 'bpmPlayFiltered' || b.id === 'bpmPlayRamp') return;
      b.classList.remove('active');
      b.setAttribute('aria-pressed', 'false');
    });
    apply(parseInt(el.querySelector('#bpmMin').value) || 0,
          parseInt(el.querySelector('#bpmMax').value) || 999);
    // Both ends cleared: that is "All" again.
    if (!_filterActive()) { const a = el.querySelector('.bpm-preset'); a.classList.add('active'); a.setAttribute('aria-pressed', 'true'); }
  };
  el.querySelector('#bpmMin').addEventListener('input', onRange);
  el.querySelector('#bpmMax').addEventListener('input', onRange);

  // Re-apply current filter (low-conf membership may change).
  el.querySelector('#bpmLowConf').addEventListener('change', () => apply(_activeMin, _activeMax));

  // ── Collect the currently-visible (filtered) tracks from the DOM. ──
  const _visibleTracks = () => {
    const container = $(tracksContainerId);
    if (!container) return [];
    // In the order shown: a list ordered by CSS `order` (plenergy.js) plays as listed.
    return $$('.card', container)
      .filter(card => card.style.display !== 'none' && card.dataset.item)
      .map((card, i) => ({ card, i, o: Number(card.style.order) || 0 }))
      .sort((a, b) => a.o - b.o || a.i - b.i)
      .map(x => x.card)
      .map(card => { try { return JSON.parse(card.dataset.item); } catch { return null; } })
      .filter(Boolean);
  };

  // An Analyze toast for the tracks an active filter hides because they have no usable
  // (per low-conf) BPM. Counted over all rows: the hidden ones are the point.
  const _noteUnknown = () => {
    const n = _filterActive() ? coverageSummary(tracksContainerId, _includeLowConf()).noBpm : 0;
    if (!n) return false;
    if (allowAnalyze) showToast(`${n} tracks not analyzed`, false, { actionLabel: 'Analyze', duration: 5000, onAction: () => _analyzeContainer(tracksContainerId) });
    else showToast('BPM only available for tracks in your library');
    return true;
  };

  // A filtered, energy-ordered or tempo-ordered list is a view, never the playlist
  // itself: through Up Next, or a named playlist played before stays bound to this
  // queue and the next "Add to queue" is written into it.
  const _playView = async (tracks) => (await import('./plenergy.js')).playViewThroughUpNext(tracks);

  el.querySelector('#bpmPlayFiltered').addEventListener('click', async () => {
    const tracks = _visibleTracks();
    const noted = _noteUnknown();
    if (!tracks.length) { if (!noted) showToast('No tracks to play'); return; }
    _playView(tracks);
  });

  el.querySelector('#bpmPlayRamp').addEventListener('click', async () => {
    // Tempo ramp: drop unusable BPM, sort ascending by cached BPM.
    const inc = _includeLowConf();
    const tracks = _visibleTracks()
      .map(t => ({ t, bpm: _effectiveBpm(t.name, t.artist, inc) }))
      .filter(x => x.bpm != null)
      .sort((a, b) => a.bpm - b.bpm)
      .map(x => x.t);
    if (!tracks.length) {
      if (allowAnalyze) showToast('No analyzed tracks to ramp', false, { actionLabel: 'Analyze', duration: 5000, onAction: () => _analyzeContainer(tracksContainerId) });
      else showToast('BPM only available for tracks in your library');
      return;
    }
    _playView(tracks);
  });

  // For callers whose rows or BPM data changed: the filter again, and the count.
  // A slow answer may come after the bar was replaced: the rows are then not its own.
  el._refreshCoverage = () => { if (el.isConnected) apply(_activeMin, _activeMax); };
  _updateCoverage();

  return el;
}

/**
 * Mount the tempo filter above a track container, following the library.js
 * insertion pattern. Feasibility-aware: if BPM coverage is too low the controls
 * render disabled with an explanatory note (owned-only reality). Call AFTER
 * hydrateBpmByName + addBpmBadges so coverage is accurate.
 * @param {string} tracksContainerId  selector for the track container.
 * @param {object} [opts]  forwarded to createBpmFilter (e.g. allowAnalyze).
 * @returns {HTMLElement|null} the inserted filter element.
 */
export function initTempoFilter(tracksContainerId, opts = {}) {
  const tracksEl = $(tracksContainerId);
  if (!tracksEl || !tracksEl.parentNode) return null;
  // Remove any prior filter bar for this container (idempotent re-mount).
  removeTempoFilter(tracksContainerId);

  const filter = createBpmFilter(tracksContainerId, opts);

  // Read the checkbox's default state (CHECKED = include low-conf) so the gate
  // uses the same policy as the filter and badge — one consistent includeLowConf.
  const filterCheckbox = filter.querySelector('#bpmLowConf');
  const includeLowConfDefault = filterCheckbox ? filterCheckbox.checked : true;
  const cov = coverageSummary(tracksContainerId, includeLowConfDefault);
  const lowCoverage = cov.total > 0 && (cov.noBpm / cov.total) > LOW_COVERAGE_RATIO;
  if (lowCoverage && opts.allowAnalyze === false) {
    // Nothing to filter, and no way to fix it from here — unowned tracks can't
    // be analyzed. A dead control bar between the hero and the first song is
    // the most prominent thing on the page on a phone, so don't mount one.
    return null;
  }
  if (lowCoverage) {
    // Disable interactive controls; keep coverage badge visible.
    filter.classList.add('bpm-filter-disabled');
    filter.querySelectorAll('button, input').forEach(c => { c.disabled = true; });
    const note = document.createElement('span');
    note.className = 'bpm-filter-note';
    note.textContent = 'Tempo filter needs analyzed local tracks';
    filter.appendChild(note);
  }

  tracksEl.parentNode.insertBefore(filter, tracksEl);
  return filter;
}

// Trigger the existing Analyze flow by clicking the on-screen scan button if
// present; otherwise fall back to analyzing every un-analyzed track in-place.
async function _analyzeContainer(tracksContainerId) {
  const scanBtn = $('#bpmScanBtn');
  if (scanBtn && !scanBtn.disabled) { scanBtn.click(); return; }
  const cards = $$('.card', $(tracksContainerId));
  for (const card of cards) {
    if (!card.dataset.item) continue;
    try {
      const item = JSON.parse(card.dataset.item);
      if (item.type && item.type !== 'track') continue;
      if (getCachedBpm(item.name, item.artist) != null) continue;
      await fetchTrackBpm(item.name, item.artist, { bulk: true });
      addBpmBadges(tracksContainerId); // live badge progress as each track resolves
    } catch {}
  }
}

/** Add "Analyze BPM" button — fires 6 concurrent per-track requests for real-time progress. */
export function addScanButton(heroActions, playlistId, tracksContainerId) {
  const old = $('#bpmScanBtn');
  if (old) old.remove();
  const btn = document.createElement('button');
  btn.id = 'bpmScanBtn';
  btn.className = 'bpm-preset';
  btn.textContent = 'Analyze BPM';

  btn.addEventListener('click', async () => {
    btn.disabled = true;

    // Collect tracks that need analysis
    const cards = $$('.card', $(tracksContainerId));
    const toAnalyze = [];
    for (const card of cards) {
      if (!card.dataset.item) continue;
      try {
        const item = JSON.parse(card.dataset.item);
        if (item.type && item.type !== 'track') continue;
        if (getCachedBpm(item.name, item.artist) != null) continue;
        toAnalyze.push(item);
      } catch {}
    }

    if (!toAnalyze.length) {
      showToast('All tracks already analyzed');
      btn.disabled = false;
      return;
    }

    let done = 0;
    const total = toAnalyze.length;
    btn.textContent = `0 / ${total}`;

    // Analyze single track, update UI on completion
    const analyzeOne = async (item) => {
      try {
        const url = `/api/bpm/track?name=${encodeURIComponent(item.name)}&artist=${encodeURIComponent(item.artist || '')}&song_id=${item.id || ''}&bulk=1`;
        const data = await apiJson(url);
        if (data && data.bpm != null) {
          _cache[_key(data.name || item.name, data.artist || item.artist)] = data;
          addBpmBadges(tracksContainerId);
        }
      } catch {}
      done++;
      btn.textContent = `${done} / ${total}`;
    };

    // 12 concurrent requests (server has 6-thread pool, 12 keeps it saturated)
    const CONCURRENT = 4;
    for (let i = 0; i < total; i += CONCURRENT) {
      const batch = toAnalyze.slice(i, i + CONCURRENT);
      await Promise.all(batch.map(analyzeOne));
    }

    showToast(`Analyzed ${done} tracks`);
    if (heroActions._refreshCoverage) heroActions._refreshCoverage();   // an active filter may take them in now
    window.dispatchEvent(new CustomEvent('ms-bpm-scanned', { detail: { playlistId } }));
    btn.disabled = false;
    btn.textContent = 'Analyze BPM';
  });

  heroActions.appendChild(btn);
}

function _dec(s) { if (!s || !s.includes('&')) return s; const e = document.createElement('textarea'); e.innerHTML = s; return e.value; }
function _key(name, artist) {
  return `${_dec((artist || '')).toLowerCase().trim()}::${_dec((name || '')).toLowerCase().trim()}`;
}
