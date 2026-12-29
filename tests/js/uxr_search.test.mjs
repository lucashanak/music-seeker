// UX review 2026-12-29, Search package — the pure parts.
// SEARCH-1: Lidarr only for an album/artist, and its hint tells the truth.
// SEARCH-2: "Download All Albums" says what it will do before it does it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { methodsFor, methodHint, planArtistDownload } from '../../static/js/dlmethods.js';

test('Lidarr is not offered for a single track, a playlist or an episode', () => {
  for (const t of ['track', 'playlist', 'episode', 'show']) {
    assert.deepEqual(methodsFor(t, ['yt-dlp', 'slskd', 'lidarr']), ['yt-dlp', 'slskd'], t);
  }
});

test('Lidarr stays for an album and an artist', () => {
  assert.deepEqual(methodsFor('album', ['yt-dlp', 'lidarr']), ['yt-dlp', 'lidarr']);
  assert.deepEqual(methodsFor('artist', ['lidarr']), ['lidarr']);
  assert.deepEqual(methodsFor('track', undefined), ['yt-dlp', 'slskd']);
});

test('a lidarr-only account has no method for a track', () => {
  assert.deepEqual(methodsFor('track', ['lidarr']), []);
});

test('the Lidarr hint for an album says the whole artist is added', () => {
  const h = methodHint('lidarr', { type: 'album', name: 'Discovery', artist: 'Daft Punk' });
  assert.match(h, /whole artist \(Daft Punk\)/);
  assert.match(h, /every missing album/);
  assert.doesNotMatch(h, /downloads this/);
  assert.match(methodHint('lidarr', { type: 'artist', name: 'Daft Punk' }), /Adds Daft Punk to Lidarr/);
  assert.match(methodHint('yt-dlp', { type: 'track' }), /YouTube/);
});

const albums = [
  { name: 'Discovery', record_type: 'album' },
  { name: 'Homework', record_type: 'album', inLibrary: true },
  { name: 'One More Time', record_type: 'single' },
  { name: 'Alive EP', record_type: 'ep' },
];

test('Download All asks with the count, the kinds, the method and what is skipped', () => {
  const p = planArtistDownload(albums, { artist: 'Daft Punk', method: 'yt-dlp', format: 'flac', splits: true });
  assert.equal(p.todo.length, 3);
  assert.equal(p.owned, 1);
  assert.equal(p.title, 'Download 3 releases?');
  assert.match(p.message, /^1 album and 2 singles & EPs by Daft Punk, with yt-dlp \(FLAC\)\./);
  assert.match(p.message, /1 release is already in your library and will be skipped/);
  assert.equal(p.okLabel, 'Download 3');
  assert.ok(!p.todo.some(a => a.inLibrary));
});

test('a provider without record_type gets a plain release count', () => {
  const p = planArtistDownload(albums.map(({ record_type, ...a }) => a), { artist: 'X', method: 'slskd', format: 'mp3' });
  assert.match(p.message, /^3 releases by X, with Soulseek \(MP3 320k\)\./);
});

test('with Lidarr it is ONE artist job, not one ArtistSearch per album', () => {
  const p = planArtistDownload(albums, { artist: 'Daft Punk', method: 'lidarr' });
  assert.equal(p.lidarr, true);
  assert.equal(p.title, 'Add Daft Punk to Lidarr?');
});

test('everything owned: nothing to ask', () => {
  const p = planArtistDownload([{ name: 'A', inLibrary: true }], { artist: 'X' });
  assert.equal(p.todo.length, 0);
  assert.match(p.message, /already in your library/);
});

// SEARCH-14: an unreadable mix link offers a Mixes search from its slug.
test('mixSearchQuery reads the words of the slug', async () => {
  const mem = new Map();
  globalThis.localStorage ??= { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const { mixSearchQuery } = await import('../../static/js/mixlink.js');
  assert.equal(mixSearchQuery('https://www.mixcloud.com/NTSRadio/four-tet-16th-january-2017/'), 'four tet 16th january 2017');
  assert.equal(mixSearchQuery('https://soundcloud.com/dj/zouk_set%20live'), 'zouk set live');
  assert.equal(mixSearchQuery('https://on.soundcloud.com/AbC12'), '');
  assert.equal(mixSearchQuery('https://www.mixcloud.com/dj/bad%E0%A4%A/'), 'bad%E0%A4%A');
});
