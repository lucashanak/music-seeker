// downloads.js — Download modal (openModal/closeModal), downloads panel (openPanel/closePanel), refreshJobs, job management

import { downloadFields } from './mixstream.js';
import { store } from './store.js';
import { $, $$, esc, escAttr, showToast, historyBack, historySettled, setArt, showConfirmModal, rememberFocus, returnFocus, trapFocus } from './utils.js';
import { apiJson } from './api.js';
import { getPlayerModule } from './player_active.js';
import { forgetBpmUnavailable } from './bpm.js';
import { errorSentence } from './errorstate.js';
import { methodsFor, methodHint } from './dlmethods.js';
import { jobMeta, jobOpenTarget, jobOpenLabel } from './jobfmt.js';

// ── Download Modal ──
// Shown when the item has no artwork (or it fails to load): an <img> without src is drawn
// by Chromium as an empty white frame.
const NO_COVER = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="#151520"/><g fill="none" stroke="#84849e" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M40 60V34l22-4v26"/><circle cx="34" cy="60" r="6"/><circle cx="56" cy="56" r="6"/></g></svg>');

// opts.intent: 'download' when the user asked to download (the ⋯ menu's Download, a
// card's download button) — the download is then the focused, filled action. The
// default ('open') leads with Play, as a card click always did.
export function openModal(item, opts = {}) {
  history.pushState({ layer: 'modal' }, '');
  store.modalItem = item;
  setArt($('#modalImg'), item.image || NO_COVER);
  $('#modalTitle').textContent = item.name;
  const artistEl = $('#modalArtist');
  const artist = item.artist || '';
  const album = item.album || '';
  const type = item.type || 'track';
  if (type === 'track' && artist) {
    let html = `<span class="clickable" tabindex="0" role="button" data-search-type="artist" data-search-q="${escAttr(artist)}">${esc(artist)}</span>`;
    if (album) html += ` · <span class="clickable" tabindex="0" role="button" data-search-type="album" data-search-q="${escAttr(album)}">${esc(album)}</span>`;
    artistEl.innerHTML = html;
  } else if ((type === 'album' || type === 'episode') && artist) {
    artistEl.innerHTML = `<span class="clickable" tabindex="0" role="button" data-search-type="artist" data-search-q="${escAttr(artist)}">${esc(artist)}</span>`;
  } else {
    artistEl.textContent = artist;
  }
  const allowedMethods = methodsFor(type, store.currentUser?.allowed_methods);
  const allowedFormats = store.currentUser?.allowed_formats || ['mp3', 'flac'];
  const defMethod = store.appSettings.default_method || 'yt-dlp';
  const defFormat = store.appSettings.default_format || 'flac';
  const isPodcast = item.type === 'episode' || item.type === 'show';
  if (isPodcast) {
    store.selectedMethod = 'yt-dlp';
    store.selectedFormat = 'mp3';
  } else {
    store.selectedMethod = allowedMethods.includes(defMethod) ? defMethod : allowedMethods[0];
    store.selectedFormat = allowedFormats.includes(defFormat) ? defFormat : allowedFormats[0];
  }
  updateOptionGroups();
  // Hide the whole download-options panel for podcasts (always yt-dlp + mp3).
  // Format's own visibility (yt-dlp only) is otherwise owned by updateOptionGroups().
  $('#methodSection').style.display = isPodcast ? 'none' : '';
  if (isPodcast) $('#formatSection').style.display = 'none';
  $('#modalLibraryNotice').style.display = item.inLibrary ? '' : 'none';
  // An owned item has nothing to download: the notice says so, the form goes. Set on every
  // open — other modules click #modalDownload from code.
  $('#downloadModal .modal-divider').style.display = item.inLibrary ? 'none' : '';
  $('#downloadModal .modal-download-panel').style.display = item.inLibrary ? 'none' : '';
  const dlBtn = $('#modalDownload');
  // An account whose only method is Lidarr has nothing that can fetch one track.
  const noMethod = !isPodcast && !allowedMethods.length;
  dlBtn.disabled = !!item.inLibrary || noMethod;
  dlBtn.textContent = item.inLibrary ? 'Already in library' : 'Download';
  $('#downloadModal').classList.toggle('modal-intent-download', opts.intent === 'download' && !item.inLibrary);
  // Show delete button for tracks/albums already in library
  const delBtn = $('#modalDeleteTrack');
  if (delBtn) {
    const showDel = item.inLibrary && (type === 'track' || type === 'album');
    delBtn.style.display = showDel ? '' : 'none';
    delBtn.disabled = false;
    delBtn.textContent = type === 'album' ? 'Delete Album from Library' : 'Delete from Library';
  }
  rememberFocus($('#downloadModal'));
  // Focus left inside by the previous open (its opener was a menu item, gone by the
  // close, so returnFocus had nowhere to go) would read as "already placed" below.
  if ($('#downloadModal').contains(document.activeElement)) document.activeElement.blur();
  $('#downloadModal').classList.add('open');
  _focusPlay(item, opts.intent === 'download' && !item.inLibrary);

  _syncModalTrackActions(item, type);

  // Update radio/favorite buttons visibility
  const isRadioable = type === 'track' || type === 'album' || type === 'artist';
  $('#modalRadio').style.display = isRadioable ? '' : 'none';
  const isFavable = type === 'artist' || (type === 'album' && item.id) || type === 'track';
  $('#modalFavToggle').style.display = isFavable ? '' : 'none';
  // Show follow state for artists
  const isFollowed = type === 'artist' && item.id && store.favoritedArtistIds.has(item.id);
  if (isFollowed) {
    $('#modalFavToggle').innerHTML = '&#x2665; Unfollow';
    $('#modalFavToggle').style.color = '#ef4444';
  } else if (type === 'artist') {
    $('#modalFavToggle').innerHTML = '&#x2661; Follow';
    $('#modalFavToggle').style.color = '';
  } else {
    $('#modalFavToggle').style.display = 'none';
  }
  // Auto-download toggle (only for followed artists)
  const adLabel = $('#modalAutoDownload');
  const adCb = $('#modalAutoDownloadCb');
  if (isFollowed || item._isFavorite) {
    adLabel.style.display = '';
    adCb.checked = !!item._autoDownload;
    adCb.onchange = async () => {
      try {
        await apiJson(`/api/favorites/${item.id}`, { method: 'PUT', body: { auto_download: adCb.checked } });
        showToast(adCb.checked ? 'Auto-download enabled' : 'Auto-download disabled');
      } catch (e) {
        adCb.checked = !adCb.checked;
        showToast('Failed: ' + e.message);
      }
    };
  } else {
    adLabel.style.display = 'none';
  }

  // Last.fm items have no Spotify URL — resolve it (skip for playlists/podcasts)
  if (!item.url && !item.mix_url && item.type !== 'playlist' && !isPodcast) {
    if (!item.inLibrary) {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Resolving...';
    }
    apiJson('/api/discover/resolve', {
      method: 'POST',
      body: { name: item.name, artist: item.artist || '', type: item.type || 'track' },
    }).then(resolved => {
      if (!store.modalItem || store.modalItem.name !== item.name) return;
      store.modalItem.url = resolved.url;
      store.modalItem.id = resolved.id;
      if (resolved.image) $('#modalImg').src = resolved.image;
      if (item.inLibrary || noMethod) return;
      dlBtn.disabled = false;
      dlBtn.textContent = 'Download';
    }).catch(() => {
      if (!store.modalItem || store.modalItem.name !== item.name) return;
      if (!item.inLibrary) dlBtn.textContent = 'No download source found';
    });
  }
}

// The dialog cannot take focus while it is still visibility:hidden, and how long that lasts
// depends on the next painted frames. So: until it holds the focus, or somebody moved it in.
// For a download the Download button takes it (or, while it is still resolving and
// disabled, the selected method) — focus also scrolls it into view on a phone.
function _focusPlay(item, forDownload = false, tries = 20) {
  setTimeout(() => {
    if (store.modalItem !== item || store.dialogStack.length) return;
    if ($('#downloadModal').contains(document.activeElement)) return;
    const dl = $('#modalDownload');
    const target = !forDownload ? $('#modalPlay')
      : (!dl.disabled ? dl : ($('#methodGroup .option-btn.selected') || $('#modalPlay')));
    target.focus();
    if (tries) _focusPlay(item, forDownload, tries - 1);
  }, 50);
}

export function closeModal(fromPopstate) {
  if (!store.modalItem) return;
  $('#downloadModal').classList.remove('open');
  store.modalItem = null;
  returnFocus($('#downloadModal'));
  if (!fromPopstate) historyBack();
}

// Like + "Add to playlist" live beside Radio and Follow in the quick row. They
// are built here rather than in the partial because they need the modal's
// current item, and the heart has to repaint when the like state changes.
let _modalLikeBtn = null;
let _modalPlaylistBtn = null;

async function _buildModalTrackActions() {
  const row = $('#downloadModal .modal-quick-row');
  if (!row || _modalLikeBtn) return;
  const { makeHeartButton } = await import('./likes.js');
  // Plain `like-btn`: the heart rule in the head's <style> comes after
  // modal.css, so a `modal-chip` here would be overridden into a heart anyway.
  _modalLikeBtn = makeHeartButton(() => store.modalItem || {});
  _modalLikeBtn.title = 'Like this track';
  _modalPlaylistBtn = document.createElement('button');
  _modalPlaylistBtn.type = 'button';
  _modalPlaylistBtn.className = 'modal-chip';
  _modalPlaylistBtn.title = 'Add to a playlist in your library';
  _modalPlaylistBtn.innerHTML = '&#9776; Playlist';
  _modalPlaylistBtn.addEventListener('click', async () => {
    if (!store.modalItem) return;
    const item = { ...store.modalItem };
    const m = await import('./contextmenu.js');
    m._addToNavidromePlaylist(item);
  });
  row.insertBefore(_modalLikeBtn, $('#modalRadio'));
  row.appendChild(_modalPlaylistBtn);
}

// Both actions are track-only: a playlist row takes a track id, and a like is
// keyed by artist + title.
function _syncModalTrackActions(item, type) {
  _buildModalTrackActions().then(() => {
    const show = type === 'track';
    if (_modalLikeBtn) {
      _modalLikeBtn.style.display = show ? '' : 'none';
      if (show && _modalLikeBtn._refreshLike) _modalLikeBtn._refreshLike();
    }
    if (_modalPlaylistBtn) _modalPlaylistBtn.style.display = show ? '' : 'none';
  });
}

function updateOptionGroups() {
  const allowedMethods = methodsFor(store.modalItem?.type || 'track', store.currentUser?.allowed_methods);
  const allowedFormats = store.currentUser?.allowed_formats || ['mp3', 'flac'];
  $$('#methodGroup .option-btn').forEach(b => {
    b.classList.toggle('selected', b.dataset.value === store.selectedMethod);
    b.style.display = allowedMethods.includes(b.dataset.value) ? '' : 'none';
  });
  $$('#formatGroup .option-btn').forEach(b => {
    b.classList.toggle('selected', b.dataset.value === store.selectedFormat);
    b.style.display = allowedFormats.includes(b.dataset.value) ? '' : 'none';
  });
  $('#formatSection').style.display = (store.selectedMethod === 'yt-dlp' || store.selectedMethod === 'slskd') ? '' : 'none';
  const hintEl = $('#modalMethodHint');
  if (hintEl) {
    hintEl.textContent = allowedMethods.length ? methodHint(store.selectedMethod, store.modalItem)
      : 'Your account can only download with Lidarr, which takes whole artists — not a single track.';
  }
}

// ── Downloads Panel ──

// Which nav entries wear `.active` while the panel is up. The panel is not a
// page, so nothing else sets or clears this for it.
function _markNavActive(on) {
  $$('.nav-btn[data-page], .bnav-btn[data-page]').forEach(b => b.classList.remove('active'));
  const downloads = [$('#downloadsToggle'), $('#bnavDownloads')];
  if (on) {
    downloads.forEach(b => b && b.classList.add('active'));
    return;
  }
  downloads.forEach(b => b && b.classList.remove('active'));
  // Back to whichever page is actually showing underneath.
  const page = store.currentPage;
  if (!page) return;
  [$(`.nav-btn[data-page="${page}"]`), $(`.bnav-btn[data-page="${page}"]`)]
    .forEach(b => b && b.classList.add('active'));
}

export function openPanel() {
  store.panelOpen = true;
  rememberFocus($('#downloadsPanel'));
  $('#downloadsPanel').classList.add('open');
  _markNavActive(true);
  history.pushState({ layer: 'panel' }, '');
}

export function closePanel(fromPopstate) {
  if (!store.panelOpen) return;
  store.panelOpen = false;
  $('#downloadsPanel').classList.remove('open');
  returnFocus($('#downloadsPanel'));
  _markNavActive(false);
  if (!fromPopstate) historyBack();
}

// ── Jobs ──

const _ACTIVE = new Set(['running', 'queued']);

// A job handed to Lidarr finishes here and starts there. `handed_off` is a flag
// beside the status, not a status of its own: a new enum value would have to be
// taught to three filters in jobs.py, and an unknown one raises on history load.
function _jobIsHandedOff(j) {
  return !!j.handed_off;
}

function _jobCard(j) {
  const active = _ACTIVE.has(j.status);
  const handed = _jobIsHandedOff(j);
  // No percentage exists for a single-track download, so show that it is moving
  // rather than a bar frozen at zero.
  const unknownProgress = j.status === 'running' && !(j.progress > 0);
  // SHELL-10: a time tells repeated rows apart, title= shows the cut-off end, and a
  // finished row leads to what it downloaded.
  const target = jobOpenTarget(j);
  return `
      <div class="job-item">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
          <div class="job-title" style="flex:1; min-width:0;" title="${escAttr(j.title)}">${esc(j.title)}</div>
          <span class="job-status ${j.status}${handed ? ' handed-off' : ''}">${handed ? 'Sent to Lidarr' : esc(j.status)}</span>
        </div>
        <div class="job-meta">
          <span class="job-when">${esc(jobMeta(j))}</span>
          ${target ? `<button class="job-open" data-job-id="${esc(j.id)}">${esc(jobOpenLabel(target))}</button>` : ''}
          ${active ? `<button class="job-cancel" data-job-id="${esc(j.id)}">Cancel</button>` : ''}
          ${(j.status === 'failed' || j.status === 'cancelled') ? `<button class="job-retry" data-job-id="${esc(j.id)}">Retry</button>` : ''}
        </div>
        ${active ? `<div class="job-progress-bar${unknownProgress ? ' indeterminate' : ''}"><div class="job-progress-fill" style="width:${unknownProgress ? 40 : (j.progress || 0)}%"></div></div>` : ''}
        ${j.progress_text ? `<div class="job-progress-text">${esc(j.progress_text)}</div>` : ''}
        ${j.error ? `<div class="job-progress-text" style="color:var(--red)">${esc(j.error)}</div>` : ''}
      </div>`;
}

function _jobsGroup(title, list) {
  if (!list.length) return '';
  return `<div class="jobs-group"><div class="jobs-group-title">${esc(title)} &middot; ${list.length}</div>${list.map(_jobCard).join('')}</div>`;
}

// What the list was last built from. The poll runs every 2 s; rewriting an unchanged list
// threw away the button under the user's finger and the keyboard focus with it. Compared as
// a string of ours, not with innerHTML, which the browser normalises.
let _jobsHtml = null;

function _renderJobsEmpty() {
  if (_jobsHtml === '') return;
  _jobsHtml = '';
  $('#jobsList').innerHTML = `
    <div class="empty-state">
      <p>No downloads yet. Find a track, album or playlist and it will show up here while it downloads.</p>
      <button class="btn-check-new empty-state-cta" id="jobsEmptyFind">Find something to download</button>
    </div>`;
  const btn = $('#jobsEmptyFind');
  if (btn) btn.addEventListener('click', () => {
    closePanel();
    import('./contextmenu.js').then(m => m.searchForType('track', ''));
  });
}

// A failing /api/jobs used to leave the panel showing a stale list with no hint
// that it had stopped updating — this instance returned 502 twice during the
// audit. Say so, above whatever was last rendered.
function _showJobsError(err) {
  const list = $('#jobsList');
  if (!list) return;
  let box = list.querySelector('.jobs-error');
  if (!box) {
    box = document.createElement('div');
    box.className = 'jobs-error';
    box.setAttribute('role', 'status');
    const text = document.createElement('span');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'job-retry';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => refreshJobs());
    box.append(text, ' ', retry);
    list.prepend(box);
  }
  // A sentence, not the HTTP status text ("Bad Gateway"): SHELL-9. The poll keeps
  // retrying every 2 s; the button is for whoever does not want to wait.
  box.firstChild.textContent = `This list is out of date. ${errorSentence(err, 'new progress')}`;
}

function _clearJobsError() {
  const box = $('#jobsList') && $('#jobsList').querySelector('.jobs-error');
  if (box) box.remove();
}

export async function refreshJobs() {
  if (!store.authToken) {
    if (store.jobsInterval) { clearInterval(store.jobsInterval); store.jobsInterval = null; }
    return;
  }
  let jobs;
  try {
    const data = await apiJson('/api/jobs');
    jobs = data.jobs || [];
  } catch (e) {
    _showJobsError(e);
    return;
  }
  _clearJobsError();
  checkJobCompletions(jobs);
  // The mix rows (mixes.js) show the state of the job they started.
  window.dispatchEvent(new CustomEvent('ms-jobs', { detail: { jobs } }));
  const active = jobs.filter(j => _ACTIVE.has(j.status));
  $('#jobsBadge').textContent = active.length || '';
  const mobileBadge = $('#jobsBadgeMobile');
  if (mobileBadge) mobileBadge.textContent = active.length || '';
  const finished = jobs.filter(j => !_ACTIVE.has(j.status));
  _jobsById = new Map(jobs.map(j => [j.id, j]));
  _showClearHistory(finished);
  if (!jobs.length) { _renderJobsEmpty(); return; }
  const html = _jobsGroup('In progress', active) + _jobsGroup('Finished', finished);
  if (html === _jobsHtml) return;
  _jobsHtml = html;
  // A progress step rebuilds the list; keep the keyboard on the same button of the same job.
  // When that button is gone the list itself takes the focus: Retry stands where Cancel
  // stood, and a second Enter would restart what was just cancelled.
  const list = $('#jobsList');
  const had = list.contains(document.activeElement) ? document.activeElement : null;
  list.innerHTML = html;
  if (had) ($$('[data-job-id]', list).find(b => b.dataset.jobId === had.dataset.jobId && b.className === had.className) || list).focus({ preventScroll: true });
  // Attach cancel/retry handlers
  $$('.job-cancel', $('#jobsList')).forEach(btn => {
    btn.addEventListener('click', () => cancelJob(btn.dataset.jobId));
  });
  $$('.job-retry', $('#jobsList')).forEach(btn => {
    btn.addEventListener('click', () => retryJob(btn.dataset.jobId));
  });
  $$('.job-open', $('#jobsList')).forEach(btn => {
    btn.addEventListener('click', () => _openJob(_jobsById.get(btn.dataset.jobId)));
  });
}

// The jobs of the last poll, for the rows' Find / Show in Library buttons.
let _jobsById = new Map();

// Close the panel, wait for its Back to land, then go where the job leads (SHELL-10).
async function _openJob(job) {
  const target = jobOpenTarget(job);
  if (!target) return;
  closePanel();
  await historySettled();
  if (target.kind === 'library') {
    const [{ switchPage }, lib] = await Promise.all([import('./router.js'), import('./library.js')]);
    // A detail over the tab's list (a playlist, Liked Songs, a podcast show) would stay up:
    // selecting the tab it already belongs to does not close it.
    const up = (q) => { const el = $(q); return !!el && el.offsetParent !== null; };
    if (target.tab === 'downloaded' && up('#libraryDetail')) lib.closeLibraryDetail();
    else if (target.tab === 'downloaded' && up('#likedSongsDetail')) lib.closeLikedSongs();
    else if (target.tab === 'podcasts' && up('#podcastEpisodes')) (await import('./podcasts.js')).closePodcastShow();
    await historySettled();
    switchPage('library');
    lib.switchLibraryTab(target.tab);
  } else {
    const m = await import('./contextmenu.js');
    m.searchForType(target.type, target.q);
  }
}

// Clear History removes only the caller's own finished jobs (the server scopes it,
// admins included). The button counts those, hides when there are none, and asks
// first (SHELL-6): it sits 8 px from the panel's ×, and a failed job carries the
// only Retry for it.
let _ownFinished = 0;
function _showClearHistory(finished) {
  const me = store.currentUser && store.currentUser.username;
  _ownFinished = finished.filter(j => !me || !j.username || j.username === me).length;
  const btn = $('#clearHistory');
  if (btn) btn.style.display = _ownFinished ? '' : 'none';
}

async function _clearHistory() {
  const n = _ownFinished;
  if (!n) return;
  const others = store.currentUser && store.currentUser.is_admin
    ? '\nOther users\u2019 downloads stay in their lists.' : '';
  const ok = await showConfirmModal(
    `Remove ${n} finished download${n === 1 ? '' : 's'} from the list?`,
    `Failed downloads lose their Retry button. Downloaded files stay in your library.${others}`,
    { okLabel: 'Clear history' });
  if (!ok) return;
  try { await apiJson('/api/jobs', { method: 'DELETE' }); }
  catch (e) { showToast('Could not clear history: ' + e.message, true); }
  refreshJobs();
}

async function cancelJob(id) {
  try { await apiJson(`/api/jobs/${id}`, { method: 'DELETE' }); }
  catch (e) { showToast('Could not cancel: ' + e.message, true); }
  refreshJobs();
}

async function retryJob(id) {
  try {
    await apiJson(`/api/jobs/${id}/retry`, { method: 'POST' });
    refreshJobs();
  } catch (e) { showToast('Retry failed: ' + e.message, true); }
}

// A download landed (GitHub #12). Navidrome sees the file only after its scan,
// which the job starts as it ends, so the open page asks twice: soon, and once
// the scan has surely finished. Several jobs ending together share the passes.
let _regrowTimers = [];
function _libraryGrew() {
  _regrowTimers.forEach(clearTimeout);
  _regrowTimers = [5000, 20000].map(ms => setTimeout(() => {
    import('./search.js').then(m => m.recheckVisibleLibrary()).catch(() => {});
    // A download into a playlist adds its tracks when it finishes.
    window.dispatchEvent(new CustomEvent('librarychange', { detail: { url: '', method: 'job' } }));
  }, ms));
}

// ── Browser Notifications for Job Completions ──
export function checkJobCompletions(jobs) {
  for (const j of jobs) {
    const prev = store.previousJobStates[j.id];
    const wasActive = prev === 'running' || prev === 'queued';
    // A finished download may be a track the queue marked "no BPM"; ask again.
    if (wasActive && j.status === 'done') {
      forgetBpmUnavailable();
      if (!_jobIsHandedOff(j)) _libraryGrew();
    }
    if (store.notificationsEnabled && wasActive) {
      if (j.status === 'done' && _jobIsHandedOff(j)) {
        // Nothing has downloaded yet — the panel says where it went.
      } else if (j.status === 'done') {
        new Notification('MusicSeeker - Download Complete', {
          body: j.title,
          icon: '/static/icon.png',
          tag: 'ms-' + j.id,
        });
      } else if (j.status === 'failed') {
        new Notification('MusicSeeker - Download Failed', {
          body: j.title + (j.error ? ': ' + j.error : ''),
          icon: '/static/icon.png',
          tag: 'ms-' + j.id,
        });
      }
    }
    store.previousJobStates[j.id] = j.status;
  }
}

// ── Init ──
export function init() {
  $('#modalClose').addEventListener('click', () => closeModal());
  trapFocus($('#downloadModal'), () => !!store.modalItem && !store.dialogStack.length);
  $('#modalImg').addEventListener('error', () => setArt($('#modalImg'), NO_COVER));
  // The Enter that opened the dialog, still held down, must not press Play as well.
  $('#modalPlay').addEventListener('keydown', e => { if (e.repeat) e.preventDefault(); });
  $('#downloadModal').addEventListener('click', e => { if (e.target === $('#downloadModal')) closeModal(); });

  $$('#methodGroup .option-btn').forEach(btn => {
    btn.addEventListener('click', () => { store.selectedMethod = btn.dataset.value; updateOptionGroups(); });
  });
  $$('#formatGroup .option-btn').forEach(btn => {
    btn.addEventListener('click', () => { store.selectedFormat = btn.dataset.value; updateOptionGroups(); });
  });

  $('#modalDownload').addEventListener('click', async () => {
    if (!store.modalItem) return;
    const btn = $('#modalDownload');
    if (store.selectedMethod === 'lidarr' && store.modalItem.type === 'album') {
      const it = store.modalItem;
      const ok = await showConfirmModal('Add the whole artist to Lidarr?',
        `Lidarr can't fetch one album. It adds ${it.artist || 'the artist'}, keeps the artist monitored and downloads every missing album — not only "${it.name}".`,
        { okLabel: 'Add artist to Lidarr', danger: false });
      if (!ok || store.modalItem !== it) return;
    }
    btn.disabled = true; btn.textContent = 'Starting...';
    try {
      const dlBody = { url: store.modalItem.url, title: `${store.modalItem.artist} - ${store.modalItem.name}`, method: store.selectedMethod, format: store.selectedFormat, type: store.modalItem.type || 'track' };
      if (store.modalItem.type === 'playlist' && store.currentPlaylistTracks.length) {
        dlBody.playlist_tracks = store.currentPlaylistTracks;
        if ($('#createPlaylistCheck').checked) {
          dlBody.playlist_name = store.modalItem.name;
        }
      }
      if (store.modalItem.type === 'show' && store.currentShowEpisodes.length) {
        dlBody.playlist_tracks = store.currentShowEpisodes;
      }
      Object.assign(dlBody, downloadFields(store.modalItem));
      await apiJson('/api/download', { method: 'POST', body: dlBody });
      closeModal();
      openPanel();
    } catch (e) {
      showToast('Download failed: ' + e.message, true);
    } finally {
      btn.disabled = false; btn.textContent = 'Download';
    }
  });

  $('#downloadsToggle').addEventListener('click', () => store.panelOpen ? closePanel() : openPanel());
  $('#panelClose').addEventListener('click', () => closePanel());
  // SHELL-11: beside the page (wider than a phone) a press outside the panel closes it,
  // as it does for every other side panel. Only while the panel is the top layer — its
  // Back would otherwise close whatever was opened over it — and never for a press on its
  // own toggles (they toggle) or inside a dialog it opened (Clear History asks first).
  let pressClosed = false;
  document.addEventListener('pointerdown', (e) => {
    pressClosed = false;
    if (!store.panelOpen || !window.matchMedia('(min-width: 641px)').matches) return;
    if (!history.state || history.state.layer !== 'panel') return;
    if (store.dialogStack && store.dialogStack.length) return;
    const t = e.target;
    if (!(t instanceof Element) || t.closest('#downloadsPanel, #downloadsToggle, #bnavDownloads, .modal-overlay, .ctx-menu, #toastMsg')) return;
    closePanel();
    pressClosed = true;
  }, true);
  // …and the click of that one press waits for the panel's Back to land: a layer or page
  // it opened would push its entry under a Back still on its way. Never longer than 500 ms.
  document.addEventListener('click', (e) => {
    if (!pressClosed || !e.isTrusted) return;
    pressClosed = false;
    if (!store._ignorePopstate || !(e.target instanceof Element)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const t = e.target;
    Promise.race([historySettled(), new Promise(done => setTimeout(done, 500))]).then(() => t.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey })));
  }, true);

  $('#clearHistory').addEventListener('click', _clearHistory);

  // Modal play/queue buttons
  $('#modalPlay').addEventListener('click', async () => {
    if (!store.modalItem) return;
    const item = { ...store.modalItem };
    closeModal();
    const { resolveItemTracks } = await getPlayerModule();
    const tracks = await resolveItemTracks(item);
    if (tracks.length) {
      const u = await import('./upnext.js');
      u.playTracks(tracks);
    }
  });
  $('#modalAddQueue').addEventListener('click', async () => {
    if (!store.modalItem) return;
    const item = { ...store.modalItem };
    closeModal();
    const { resolveItemTracks, addToQueue } = await getPlayerModule();
    const tracks = await resolveItemTracks(item);
    if (tracks.length) addToQueue(tracks);
  });

  // Modal delete track/album
  $('#modalDeleteTrack').addEventListener('click', async () => {
    if (!store.modalItem) return;
    const item = store.modalItem;
    const isAlbum = (item.type || 'track') === 'album';
    const btn = $('#modalDeleteTrack');
    const resetLabel = isAlbum ? 'Delete Album from Library' : 'Delete from Library';
    btn.disabled = true;

    if (isAlbum) {
      const ok = await showConfirmModal('Delete album?',
        `"${item.artist} - ${item.name}" and all its tracks will be removed from the library.`,
        { okLabel: 'Delete' });
      if (!ok) { btn.disabled = false; return; }
      btn.textContent = 'Deleting...';
      try {
        await apiJson('/api/library/album/delete', {
          method: 'POST',
          body: { artist: item.artist || '', album: item.name || '' },
        });
        showToast('Album deleted');
        closeModal();
      } catch (e) {
        showToast(e.message || 'Failed to delete');
        btn.disabled = false;
        btn.textContent = resetLabel;
      }
    } else {
      btn.textContent = 'Checking...';
      try {
        const check = await apiJson('/api/library/track/check-playlists', {
          method: 'POST',
          body: { name: item.name || '', artist: item.artist || '' },
        });
        let msg = 'This removes it from the library permanently.';
        if (check.in_playlists && check.in_playlists.length) {
          msg += `\n\nThis track is in ${check.in_playlists.length} playlist(s):\n` +
            check.in_playlists.map(p => `• ${p.name}`).join('\n');
        }
        const ok = await showConfirmModal(`Delete "${item.artist} - ${item.name}"?`, msg, { okLabel: 'Delete' });
        if (!ok) { btn.disabled = false; btn.textContent = resetLabel; return; }
        btn.textContent = 'Deleting...';
        await apiJson('/api/library/track/delete', {
          method: 'POST',
          body: { name: item.name || '', artist: item.artist || '' },
        });
        showToast('Track deleted');
        closeModal();
      } catch (e) {
        showToast(e.message || 'Failed to delete');
        btn.disabled = false;
        btn.textContent = resetLabel;
      }
    }
  });

  // Modal radio button
  $('#modalRadio').addEventListener('click', async () => {
    if (!store.modalItem) return;
    const item = { ...store.modalItem };
    closeModal();
    const { startRadio } = await import('./radio.js');
    startRadio(item);
  });

  // Modal favorite toggle
  $('#modalFavToggle').addEventListener('click', async () => {
    if (!store.modalItem || store.modalItem.type !== 'artist') return;
    const item = { ...store.modalItem };
    const isFollowing = store.favoritedArtistIds.has(item.id);
    try {
      if (isFollowing) {
        await apiJson(`/api/favorites/${item.id}`, { method: 'DELETE' });
        store.favoritedArtistIds.delete(item.id);
        $('#modalFavToggle').innerHTML = '&#x2661; Follow';
        $('#modalFavToggle').style.color = '';
        showToast(`Unfollowed ${item.name}`);
      } else {
        await apiJson('/api/favorites', { method: 'POST', body: { artist_id: item.id, name: item.name, image: item.image || '' } });
        store.favoritedArtistIds.add(item.id);
        $('#modalFavToggle').innerHTML = '&#x2665; Unfollow';
        $('#modalFavToggle').style.color = '#ef4444';
        showToast(`Following ${item.name}`);
      }
    } catch (e) {
      showToast('Failed: ' + e.message);
    }
  });
}
