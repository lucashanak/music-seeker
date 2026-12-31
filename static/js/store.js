// store.js — Shared application state
// All global variables extracted from the monolithic script block.

const _TAB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A fresh id for this browser tab (remote control, B3). Letters, digits, `_`, `-`
 *  only — the server validates it with `^[A-Za-z0-9_-]{1,64}$`. */
export function newTabId() {
  let r = '';
  try { r = Array.from(crypto.getRandomValues(new Uint8Array(9)), b => b.toString(36).padStart(2, '0')).join(''); } catch {}
  return (r || Math.random().toString(36).slice(2)) + Date.now().toString(36);
}

// sessionStorage, not localStorage: the device id is shared by every tab of the
// browser profile, the tab id must not be — it survives a reload of the same tab.
function _loadTabId() {
  try {
    let id = sessionStorage.getItem('ms_tab_id');
    if (!id || !_TAB_ID_RE.test(id)) { id = newTabId(); sessionStorage.setItem('ms_tab_id', id); }
    return id;
  } catch { return newTabId(); }
}

// What belongs to the account and not to the device.
const USER_KEYS = ['ms_token', 'ms_handed', 'ms_party_session', 'ms_recs_feedback_v1', 'ms_route'];
export function forgetUser() {
  try {
    Object.keys(localStorage).forEach(k => { if (USER_KEYS.includes(k) || k.startsWith('ms_recent_searches')) localStorage.removeItem(k); });
  } catch {}
}

// The installed app opens this page with ms_signed_out after somebody signed out on its offline
// page, which has another address and so another storage (offline.js handOver).
function _token() {
  try {
    if (/[?&]ms_signed_out=1/.test(location.search)) {
      forgetUser();
      window.__TAURI__?.core?.invoke('offline_signed_out', { local: true }).catch(() => {});
      history.replaceState(history.state, '', location.href.replace(/&ms_signed_out=1/, ''));
    }
  } catch {}
  return localStorage.getItem('ms_token') || '';
}

export const store = {
  // ── Version / Providers ──
  APP_VERSION: '1.8.0',
  searchProvider: 'deezer',
  podcastProvider: 'itunes',
  spotifyAvailable: false,
  spotifyStatus: null,
  spotifyUser: true,

  // ── Auth ──
  authToken: _token(),
  streamToken: null,            // short-lived, stream-scoped token used in stream URLs
  streamTokenInterval: null,
  currentUser: null,

  // ── App Init ──
  jobsInterval: null,

  // ── Page / UI State ──
  currentPage: 'search',
  searchType: 'all',
  searchTimeout: null,
  modalItem: null,
  selectedMethod: 'yt-dlp',
  selectedFormat: 'flac',
  panelOpen: false,

  // ── Playlists ──
  currentPlaylistId: null,
  currentPlaylistUrl: null,
  currentPlaylistTracks: [],
  playlistDetailSource: null,

  // ── Discover ──
  currentTag: null,
  discoverTagType: 'track',
  tagPage: 1,
  tagLoading: false,
  tagHasMore: true,
  allTagResults: [],
  tagNovelty: '',
  tagDepth: '',

  // ── Search ──
  searchOffset: 0,
  searchLoading: false,
  searchHasMore: true,
  searchQuery: '',

  // ── Settings ──
  appSettings: {
    default_format: 'flac',
    default_method: 'yt-dlp',
    search_provider: 'deezer',
    search_fallback: '',
    podcast_provider: 'itunes',
    max_concurrent: 10,
    recommendation_source: 'combined',
  },

  // ── Radio ──
  radioMode: false,
  radioSeedTrack: null,
  radioLoading: false,

  // ── Favorites ──
  favoritedArtistIds: new Set(),
  currentArtistId: null,

  // ── Microphone Recognition ──
  mediaRecorder: null,
  micState: 'idle',
  micStream: null,
  micTimer: null,
  micStopTimer: null,       // handle for the 12s auto-stop timeout (must be cleared on manual stop/reset)
  micAbort: null,           // AbortController for the in-flight /api/recognize request, so Cancel can abort it
  micGen: 0,                // bumped by resetMic(); lets an in-flight attempt detect it has been superseded
  micAudioCtx: null,        // AudioContext backing the live level meter; must be closed in resetMic (Chrome caps ~6 concurrent)
  micLevelTimer: null,      // handle for the RMS level-meter sampling interval

  // ── Recognized Item ──
  recognizedItem: null,

  // ── Spotify Library ──
  spCache: { playlists: null, albums: null, artists: null, podcasts: null },
  activeSpTab: 'playlists',

  // ── Show (Podcast) Detail ──
  currentShowEpisodes: [],
  currentShowSpotifyId: '',
  currentShowFeedUrl: '',

  // ── Artist Detail ──
  currentArtistAlbums: [],

  // ── Browser Notifications ──
  notificationsEnabled: false,
  previousJobStates: {},

  // ── Back button / popstate ──
  _ignorePopstate: false,

  // ── Player ──
  playerQueue: [],
  playerIndex: -1,
  playerPlaying: false,
  playerVolume: 1.0,
  queuePanelOpen: false,
  // Žánrový žebříček je vrstva bez vlastního prvku v DOM, takže router nemá
  // podle čeho poznat, že je otevřená — drží si ji tady (search.js ji nastavuje,
  // handlePopstate se na ni ptá).
  genreOpen: false,
  playerSaveTimer: null,
  playerSavePending: false, // a queue save is due (saveQueueDebounced) and has not gone out yet

  // ── Playlist Mode ──
  playlistMode: null, // { id, name } or null

  // ── Device Identity ──
  deviceId: localStorage.getItem('ms_device_id') || (() => { const id = crypto.randomUUID?.() || ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)); localStorage.setItem('ms_device_id', id); return id; })(),
  // Per tab (sessionStorage `ms_tab_id`): the remote-control broker delivers a
  // command to ONE tab of a device, not to every tab that shares the device id.
  tabId: _loadTabId(),
  deviceName: '',
  deviceOutputMode: 'default', // 'default' | 'local' | 'dlna_only'
  deviceDlnaRendererUrl: '',

  // ── DLNA Cast ──
  castDevice: null, // { id, name } or null
  castPollTimer: null,

  // ── Remote Control ──
  remoteEventSource: null,
  remoteStateTimer: null,
  remoteDevices: {},
  controlledFrom: '',          // names of the devices controlling THIS one ('' = none)
  remoteTarget: null,          // device id this device is CONTROLLING (null = plays itself)
  deskControlling: false,      // controlling another device's DJ desk: nothing here may start
  remoteReconnectTimer: null,
  // The target's saved queue (GET /api/remote/queue) while controlling it:
  // { queue, current_index, shuffle_order, playlist_mode, radio_mode } | null.
  // The queue panel draws this under remote control, never store.playerQueue.
  remoteQueue: null,

  // ── Full Player ──
  fullPlayerOpen: false,
  shuffleEnabled: false,
  repeatMode: 'off', // 'off' | 'all' | 'one'
  fpQueuePanelOpen: false,

  // ── DJ desk (djdesk.js) ── a fixed overlay: offsetParent cannot tell, so the flag does.
  deskOpen: false,
};

/** This page is a remote for another device (plain remote control, or its DJ desk):
 *  nothing started here earlier may start or change local playback now. */
export const playsElsewhere = () => !!(store.remoteTarget || store.deskControlling);

/** The track the controlled device reports, as the full row of its saved queue when that
 *  row is it (the report carries no `url` / `mix_url`, which Download needs). */
export function remoteTrack() {
  const dev = store.remoteDevices[store.remoteTarget] || null;
  const tr = dev && dev.track;
  if (!tr) return null;
  const row = store.remoteQueue && store.remoteQueue.queue && store.remoteQueue.queue[dev.index];
  return row && row.name === tr.name && row.artist === tr.artist ? row : tr;
}
