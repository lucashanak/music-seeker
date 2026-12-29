// discover.js — Tags cloud, tag results, loadTags

import { store } from './store.js';
import { $, $$, esc, historyBack } from './utils.js';
import { apiJson } from './api.js';
import { openModal } from './downloads.js';
import { renderResults, checkLibrary, addCardKebabs, cardPlayBtn, cardDlBtn, cardRadioBtn, cardFavBtn, cardSubHtml } from './search.js';
import { wasLongPress } from './contextmenu.js';
import { errorSentence, renderErrorState } from './errorstate.js';

// Curated quick-access genre chips for zouk-family discovery. A tag page is
// served by the backend's musicmeta facade (Last.fm while it answers, mined
// Deezer playlists for the tag otherwise), so a chip is any scene term — the
// list was originally picked by what Last.fm had tracks for. Mirrored by
// DISCOVER_PRESETS in app/services/musicmeta.py (known scene terms).
const ZOUK_PRESETS = ['zouk', 'zouk love', 'brazilian zouk', 'kizomba', 'cabo love', 'tarraxinha', 'lambada', 'ghetto zouk'];

// ── Load Tags ──
export async function loadTags() {
  const presets = $('#tagPresets');
  if (presets && !presets.dataset.built) {
    presets.innerHTML = ZOUK_PRESETS.map(t =>
      `<button class="tag-chip tag-chip-preset" data-tag="${esc(t)}">${esc(t)}</button>`
    ).join('');
    $$('.tag-chip', presets).forEach(chip => {
      chip.addEventListener('click', () => loadTagResults(chip.dataset.tag));
    });
    presets.dataset.built = '1';
  }

  const cloud = $('#tagCloud');
  cloud.innerHTML = '<div class="skeleton" style="height:200px;"></div>';
  $('#tagCloudView').style.display = '';
  $('#tagDetailView').style.display = 'none';
  $('#tagFilter').value = '';
  _dropTagLoad();
  try {
    const data = await apiJson('/api/discover/tags?limit=60');
    if (!data.tags || !data.tags.length) {
      cloud.innerHTML = '<div class="empty-state"><p>No tags yet</p></div>';
      return;
    }
    cloud.innerHTML = data.tags.map(t =>
      `<button class="tag-chip" data-tag="${esc(t.name)}">${esc(t.name)}<span class="tag-count">${t.count.toLocaleString()}</span></button>`
    ).join('');
    $$('.tag-chip', cloud).forEach(chip => {
      chip.addEventListener('click', () => loadTagResults(chip.dataset.tag));
    });
  } catch (e) {
    renderErrorState(cloud, { what: 'genres', err: e, retry: () => loadTags() });
  }
}

// ── Load Tag Results ──
// The server takes "New to me" / "In library" out of each page after reading it, so a page may
// come back short or empty with more behind it (`has_more`). One trigger therefore reads on, up
// to FILTER_PAGES pages, until FILTER_ROWS rows are in. When that brings too little to scroll,
// the scroll listener has nothing to fire on and a button takes over (_waiting).
const TAG_PAGE = 20;
const FILTER_PAGES = 5;
const FILTER_ROWS = 8;
let _tagGen = 0;          // a newer tag, type or filter: an older answer is nobody's
let _waiting = false;     // stopped with more to come: only the button goes on
let _cloudScroll = 0;

export async function loadTagResults(tag, type, append) {
  if (!append) {
    const switchingTag = tag !== store.currentTag;
    store.currentTag = tag;
    store.discoverTagType = type || 'track';
    store.tagPage = 1;
    store.tagHasMore = true;
    store.allTagResults = [];
    // Reset discovery-mode filters when opening a different tag.
    if (switchingTag) {
      store.tagNovelty = '';
      store.tagDepth = '';
    }
    // Opened from the cloud (a type or filter button comes through here too, with the detail
    // already up): start at the top, and remember the place to come back to.
    const opening = $('#tagCloudView').offsetParent !== null;
    if (opening) _cloudScroll = window.scrollY;
    $('#tagCloudView').style.display = 'none';
    $('#tagDetailView').style.display = '';
    if (opening) {
      history.pushState({ layer: 'tagDetail' }, '');
      window.scrollTo(0, 0);
    }
    $('#tagDetailName').textContent = tag;
    $('#tagFilter').value = '';
    _renderFilterEmpty('', 0, 0);
    $$('[data-tagtype]').forEach(b => b.classList.toggle('active', b.dataset.tagtype === store.discoverTagType));
    $$('[data-novelty]').forEach(b => b.classList.toggle('active', b.dataset.novelty === (store.tagNovelty || '')));
    $$('[data-depth]').forEach(b => b.classList.toggle('active', b.dataset.depth === (store.tagDepth || '')));
    // Filters apply only where the backend honors them: novelty → track+album, depth → track.
    // Hide the inert toggles for the other result types.
    const novEl = $('#tagNovelty'); if (novEl) novEl.style.display = (store.discoverTagType === 'artist') ? 'none' : '';
    const depEl = $('#tagDepth'); if (depEl) depEl.style.display = (store.discoverTagType === 'track') ? '' : 'none';
    $('#tagResults').innerHTML = Array(8).fill('<div class="skeleton skeleton-card"></div>').join('');
  }
  const gen = ++_tagGen;
  const novelty = store.discoverTagType === 'artist' ? '' : (store.tagNovelty || '');
  _waiting = false;
  store.tagLoading = true;
  $('#tagMore').style.display = 'none';
  $('#tagLoadMore').style.display = '';
  let error = '';
  try {
    let added = 0;
    for (let i = 0; i < (novelty ? FILTER_PAGES : 1) && store.tagHasMore && added < (novelty ? FILTER_ROWS : 1); i++) {
      let qs = `type=${store.discoverTagType}&limit=${TAG_PAGE}&page=${store.tagPage}`;
      if (novelty) qs += `&novelty=${novelty}`;
      if (store.tagDepth) qs += `&depth=${store.tagDepth}`;
      const data = await apiJson(`/api/discover/tag/${encodeURIComponent(tag)}?${qs}`);
      if (gen !== _tagGen) return;
      const rows = data.results || [];
      store.tagHasMore = data.has_more ?? rows.length >= TAG_PAGE;
      store.tagPage++;
      if (rows.length) _showTagRows(rows);
      added += rows.length;
    }
    $('#tagLoadMore').style.display = 'none';
    const scrolls = document.documentElement.scrollHeight > window.innerHeight + 1;
    _waiting = store.tagHasMore && ((!!novelty && added < FILTER_ROWS) || !scrolls);
  } catch (e) {
    if (gen !== _tagGen) return;
    error = errorSentence(e, `“${tag}”`);
    _waiting = true;
  }
  store.tagLoading = false;
  $('#tagLoadMore').style.display = 'none';
  _renderTagEnd(tag, novelty, error);
  if ($('#tagFilter').value.trim()) applyTagFilter();   // its "Load more" waits for the load to end
}

// Rows of one page: the first ones take the skeletons' place, later ones go below.
function _showTagRows(rows) {
  const first = !store.allTagResults.length;
  store.allTagResults = store.allTagResults.concat(rows);
  if (first) {
    renderResults(store.allTagResults, '#tagResults', 'discover');
    applyTagFilter();
    return;
  }
  const grid = $('#tagResults');
  const fragment = document.createElement('div');
  fragment.innerHTML = rows.map(item => `
        <div class="card" data-item='${JSON.stringify(item).replace(/&/g, "&amp;").replace(/'/g, "&#39;")}'>
          ${cardPlayBtn(item)}${cardRadioBtn(item)}${cardFavBtn(item)}<img class="card-img" ${item.image ? `src="${item.image}"` : ''} alt="" loading="lazy" onerror="this.style.background='var(--bg-elevated)'">
          <div class="card-body">
            <div class="card-title">${esc(item.name)}</div>
            <div class="card-sub">${cardSubHtml(item)}</div>
            <div class="card-meta"></div>
          </div>
        </div>
      `).join('');
  const newCards = Array.from(fragment.children);
  newCards.forEach(card => {
    card.addEventListener('click', (e) => {
      if (wasLongPress()) return;
      if (e.target.closest('.clickable') || e.target.closest('.card-play-btn') || e.target.closest('.card-dl-btn') || e.target.closest('.card-radio-btn') || e.target.closest('.card-fav-btn')) return;
      openModal(JSON.parse(card.dataset.item));
    });
    grid.appendChild(card);
  });
  addCardKebabs(newCards);
  checkLibrary(rows, grid, newCards);
  applyTagFilter();
}

// What stands under the grid when loading stopped: nothing while scrolling goes on, else why it
// stopped and a way on.
function _renderTagEnd(tag, novelty, error) {
  const none = !store.allTagResults.length;
  const more = store.tagHasMore;
  if (none) $('#tagResults').innerHTML = '';
  let msg = '';
  if (error) msg = error;
  else if (none && novelty) {
    const what = store.discoverTagType === 'album' ? 'albums' : 'tracks';
    const seen = more ? `the first ${(store.tagPage - 1) * TAG_PAGE} “${tag}” ${what}` : `the “${tag}” ${what}`;
    msg = novelty === 'library' ? `None of ${seen} are in your library.` : `You already have all of ${seen}.`;
  } else if (none) msg = 'No results found';
  else if (_waiting && novelty) msg = `Checked ${(store.tagPage - 1) * TAG_PAGE} so far.`;
  const btns = [
    _waiting ? `<button type="button" class="btn-check-new" data-tag-end="more">${error ? 'Try again' : novelty ? 'Keep looking' : 'Load more'}</button>` : '',
    none && novelty && !error ? '<button type="button" class="btn-check-new" data-tag-end="all">Show all</button>' : '',
  ].join('');
  const box = $('#tagMore');
  box.style.display = msg || btns ? '' : 'none';
  box.innerHTML = `${msg ? `<p>${esc(msg)}</p>` : ''}${btns ? `<div class="tag-more-btns">${btns}</div>` : ''}`;
  $$('[data-tag-end]', box).forEach(b => b.addEventListener('click', () => {
    if (b.dataset.tagEnd === 'all') { $('#tagNovelty [data-novelty=""]').click(); return; }
    loadTagResults(store.currentTag, store.discoverTagType, true);
  }));
}

function applyTagFilter() {
  const raw = $('#tagFilter').value.trim();
  const filter = raw.toLowerCase();
  const cards = $$('#tagResults .card');
  let shown = 0;
  cards.forEach(card => {
    if (!filter) { card.style.display = ''; return; }
    const item = JSON.parse(card.dataset.item);
    const text = `${item.name} ${item.artist}`.toLowerCase();
    const hit = text.includes(filter);
    card.style.display = hit ? '' : 'none';
    if (hit) shown++;
  });
  _renderFilterEmpty(raw, shown, cards.length);
}

// The filter only sees the rows loaded so far, and a grid it empties no longer
// scrolls, so infinite scroll cannot fetch the next page: a blank page with no word.
// Say what was checked and offer the next page and a way out.
function _renderFilterEmpty(raw, shown, checked) {
  const box = $('#tagFilterEmpty');
  if (!box) return;
  if (!raw || shown || !checked) { box.style.display = 'none'; box.innerHTML = ''; return; }
  const more = store.tagHasMore && !store.tagLoading;
  box.innerHTML = `<p>No loaded results match “${esc(raw)}” (${checked} checked).</p>
    <div class="tag-more-btns">${more ? '<button type="button" class="btn-check-new" data-filter-act="more">Load more</button>' : ''}<button type="button" class="btn-check-new" data-filter-act="clear">Clear filter</button></div>`;
  box.style.display = '';
  $$('[data-filter-act]', box).forEach(b => b.addEventListener('click', () => {
    if (b.dataset.filterAct === 'clear') {
      $('#tagFilter').value = '';
      applyTagFilter();
      $('#tagFilter').focus();
      return;
    }
    b.disabled = true;
    loadTagResults(store.currentTag, store.discoverTagType, true);
  }));
}

// The detail is gone: whatever is still on its way must not paint into it.
function _dropTagLoad() {
  _tagGen++;
  store.tagLoading = false;
}

export function closeTagDetail(fromPopstate) {
  $('#tagCloudView').style.display = '';
  $('#tagDetailView').style.display = 'none';
  store.currentTag = null;
  _dropTagLoad();
  window.scrollTo(0, _cloudScroll);
  if (!fromPopstate) historyBack();
}

// ── Init ──
export function init() {
  $('#tagFilter').addEventListener('input', applyTagFilter);

  $('#backToTags').addEventListener('click', () => closeTagDetail());

  $$('[data-tagtype]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (store.currentTag) loadTagResults(store.currentTag, btn.dataset.tagtype);
    });
  });

  $$('[data-novelty]').forEach(btn => {
    btn.addEventListener('click', () => {
      store.tagNovelty = btn.dataset.novelty || '';
      $$('[data-novelty]').forEach(b => b.classList.toggle('active', b === btn));
      // Re-run with the same tag so switchingTag stays false and filters persist.
      if (store.currentTag) loadTagResults(store.currentTag, store.discoverTagType);
    });
  });

  $$('[data-depth]').forEach(btn => {
    btn.addEventListener('click', () => {
      store.tagDepth = btn.dataset.depth || '';
      $$('[data-depth]').forEach(b => b.classList.toggle('active', b === btn));
      if (store.currentTag) loadTagResults(store.currentTag, store.discoverTagType);
    });
  });

  // Infinite scroll (discover part)
  window.addEventListener('scroll', () => {
    const scrollBottom = window.innerHeight + window.scrollY;
    if (scrollBottom < document.body.offsetHeight - 300) return;

    if (store.currentPage === 'discover' && store.currentTag && !store.tagLoading && store.tagHasMore && !_waiting && $('#tagDetailView').style.display !== 'none') {
      loadTagResults(store.currentTag, store.discoverTagType, true);
    }
  });
}
