// dlmethods.js — which download methods the modal offers for an item, and what
// each one is said to do. Pure (node-tested: tests/js/uxr_search.test.mjs).

export const METHOD_HINTS = {
  'yt-dlp': 'Downloads from YouTube. Choose audio quality below.',
  slskd: 'Searches the Soulseek network. Prefers the format you pick; if no peer has it, takes the best other copy available.',
};

// Lidarr cannot fetch one track or one album: it adds the whole ARTIST, keeps it
// monitored and searches every missing album (app/services/downloader.py
// _run_lidarr). So it is offered for an artist and an album only — and for an album
// the hint says what really happens, and the Download click asks first.
export const LIDARR_TYPES = ['album', 'artist'];

export function methodsFor(type, allowed) {
  allowed = allowed || ['yt-dlp', 'slskd', 'lidarr'];
  return LIDARR_TYPES.includes(type) ? allowed : allowed.filter(m => m !== 'lidarr');
}

export function methodHint(method, item) {
  if (method !== 'lidarr') return METHOD_HINTS[method] || '';
  const who = item?.type === 'artist' ? (item?.name || 'the artist') : (item?.artist || 'the artist');
  return item?.type === 'album'
    ? `Lidarr can't fetch one album: it adds the whole artist (${who}), keeps it monitored and downloads every missing album. Check the Downloads panel for progress.`
    : `Adds ${who} to Lidarr, which keeps the artist monitored and downloads every missing album in the background.`;
}

const METHOD_NAMES = { 'yt-dlp': 'yt-dlp', slskd: 'Soulseek', lidarr: 'Lidarr' };
const FORMAT_NAMES = { flac: 'FLAC', mp3: 'MP3 320k' };

/** What "Download All Albums" on an artist page is about to do, for its confirm
 * dialog. Owned releases (`inLibrary`) are skipped; with Lidarr it is ONE artist
 * job — Lidarr takes the artist anyway, 39 album jobs were 39 ArtistSearch commands.
 * `splits`: the provider names the kind of release (Deezer's record_type). */
export function planArtistDownload(albums, { artist = '', method = 'yt-dlp', format = 'flac', splits = false } = {}) {
  const todo = albums.filter(a => !a.inLibrary);
  const owned = albums.length - todo.length;
  const who = artist || 'this artist';
  if (method === 'lidarr') {
    return {
      todo, owned, lidarr: true,
      title: `Add ${who} to Lidarr?`,
      message: `Lidarr adds the whole artist, keeps it monitored and downloads every missing album in the background.`,
      okLabel: 'Add artist to Lidarr',
    };
  }
  const n = todo.length;
  const plural = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  let what = plural(n, 'release', 'releases');
  if (splits && n) {
    const full = todo.filter(a => String(a.record_type || '').toLowerCase() === 'album').length;
    what = `${plural(full, 'album', 'albums')} and ${plural(n - full, 'single or EP', 'singles & EPs')}`;
  }
  const how = method === 'yt-dlp' || method === 'slskd'
    ? `${METHOD_NAMES[method]} (${FORMAT_NAMES[format] || format})` : (METHOD_NAMES[method] || method);
  const skip = owned ? `\n${plural(owned, 'release is', 'releases are')} already in your library and will be skipped.` : '';
  return {
    todo, owned, lidarr: false,
    title: n ? `Download ${plural(n, 'release', 'releases')}?` : 'Everything is in your library',
    message: n ? `${what} by ${who}, with ${how}.${skip}\nEach one appears in Downloads, where it can be cancelled.` : `All ${albums.length} releases are already in your library.`,
    okLabel: n ? `Download ${n}` : '',
  };
}
