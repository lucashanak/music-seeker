// radio.js — startRadio, radio auto-continue

import { store } from './store.js';
import { $, showToast } from './utils.js';
import { apiJson } from './api.js';
import { toggleFavoriteArtist } from './favorites.js';
import { playRadio } from './upnext.js';
import { iconLabel, paintFollow } from './icons.js';
import { shouldAsk, askReplace } from './partylock.js';

// ── Start Radio ──
export async function startRadio(item) {
  if (shouldAsk() && !(await askReplace({ tracks: null, title: `Radio: ${item.name || item.artist || ''}` }))) return;
  const params = new URLSearchParams({
    track: item.name || '',
    artist: item.artist || '',
    artist_id: (item.type === 'artist' ? item.id : '') || store.currentArtistId || '',
  });
  showToast('Starting radio...');
  try {
    const data = await apiJson(`/api/radio?${params}`);
    const tracks = data.tracks || [];
    if (!tracks.length) { showToast('No radio tracks found'); return; }
    store.radioMode = true;
    store.radioSeedTrack = item;
    store.radioLoading = false;
    // Switches active playlist context to Radio temp playlist + plays
    await playRadio(tracks, { allowed: true });
    showToast(`Playing radio based on ${item.artist || item.name}`);
  } catch (e) {
    showToast('Radio failed: ' + e.message);
  }
}

// ── Start Track Radio ("More like this") ──
export async function startTrackRadio(item, opts = {}) {
  if (shouldAsk() && !(await askReplace({ tracks: null, title: `Radio: ${item.name || item.artist || ''}` }))) return;
  const params = new URLSearchParams({
    track: item.name || '',
    artist: item.artist || '',
    limit: '25',
  });
  // Optional params: only send when present — an empty bpm/camelot would
  // fail the backend's float/typed parsing (422). Mirrors startRadio.
  if (item.id) params.set('id', item.id);
  if (item.camelot) params.set('camelot', item.camelot);
  if (item.bpm) params.set('bpm', item.bpm);
  if (opts.vibe) params.set('vibe', opts.vibe);
  showToast(opts.vibe === 'calm' ? 'Starting calm radio...' : 'Starting radio...');
  try {
    const data = await apiJson(`/api/radio/track?${params}`);
    const tracks = data.tracks || [];
    if (!tracks.length) { showToast('No radio tracks found'); return; }
    store.radioMode = true;
    store.radioSeedTrack = item;
    store.radioLoading = false;
    // Switches active playlist context to Radio temp playlist + plays
    await playRadio(tracks, { allowed: true });
    showToast(`Playing radio based on ${item.name || item.artist}`);
  } catch (e) {
    showToast('Radio failed: ' + e.message);
  }
}

// ── Init ──
export function init() {
  // Radio button on cards (event delegation)
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.card-radio-btn');
    if (!btn) return;
    e.stopPropagation();
    const card = btn.closest('.card');
    if (!card) return;
    const item = JSON.parse(card.dataset.item);
    startRadio(item);
  });

  // Favorite button on cards (event delegation)
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.card-fav-btn');
    if (!btn) return;
    e.stopPropagation();
    const card = btn.closest('.card');
    if (!card) return;
    const item = JSON.parse(card.dataset.item);
    if (item.type !== 'artist' || !item.id) return;
    await toggleFavoriteArtist(item, btn);
  });

  // Artist detail: radio + follow buttons
  $('#downloadArtist').insertAdjacentHTML('afterend', `
    <button class="btn-download btn-hero-secondary" id="radioArtist">${iconLabel('radio', 'Radio')}</button>
    <button class="btn-download btn-hero-secondary" id="followArtist" title="Follow">${iconLabel('follow', 'Follow')}</button>
  `);

  $('#radioArtist').addEventListener('click', () => {
    const name = $('#artistDetailName').textContent;
    const img = $('#artistDetailImg').src;
    startRadio({ name, artist: name, image: img, id: store.currentArtistId, type: 'artist' });
  });

  $('#followArtist').addEventListener('click', async () => {
    const name = $('#artistDetailName').textContent;
    const img = $('#artistDetailImg').src;
    const btn = $('#followArtist');
    const isFollowing = store.favoritedArtistIds.has(store.currentArtistId);
    try {
      if (isFollowing) {
        await apiJson(`/api/favorites/${store.currentArtistId}`, { method: 'DELETE' });
        store.favoritedArtistIds.delete(store.currentArtistId);
        paintFollow(btn, false);
        showToast(`Unfollowed ${name}`);
      } else {
        await apiJson('/api/favorites', { method: 'POST', body: { artist_id: store.currentArtistId, name, image: img } });
        store.favoritedArtistIds.add(store.currentArtistId);
        paintFollow(btn, true);
        showToast(`Following ${name}`);
      }
    } catch (e) {
      showToast('Failed: ' + e.message);
    }
  });
}
