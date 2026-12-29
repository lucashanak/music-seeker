// UX review 2026-12-29, Search package — the pure parts.
// SEARCH-1: Lidarr only for an album/artist, and its hint tells the truth.
// SEARCH-2: "Download All Albums" says what it will do before it does it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { methodsFor, methodHint, planArtistDownload, downloadDefaults, lidarrConfirm } from '../../static/js/dlmethods.js';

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

test('a Lidarr default never reaches a single track: yt-dlp, then Soulseek, else nothing', () => {
  const s = { default_method: 'lidarr', default_format: 'flac' };
  const m = (type, allowed_methods) => downloadDefaults(type, allowed_methods && { allowed_methods }, s).method;
  assert.equal(m('track'), 'yt-dlp');
  assert.equal(m(undefined, ['lidarr', 'slskd', 'yt-dlp']), 'yt-dlp');
  assert.equal(m('track', ['lidarr', 'slskd']), 'slskd');
  assert.equal(m('track', ['lidarr']), '');
  assert.equal(m('album', ['lidarr']), 'lidarr');
  assert.equal(m('artist'), 'lidarr');
  assert.equal(downloadDefaults('album', { allowed_methods: ['lidarr'] }, {}).method, 'lidarr', 'the only one allowed');
});

test('the saved defaults win where they are allowed', () => {
  const d = downloadDefaults('track', { allowed_methods: ['yt-dlp', 'slskd'], allowed_formats: ['mp3'] }, { default_method: 'slskd', default_format: 'flac' });
  assert.equal(d.method, 'slskd');
  assert.equal(d.format, 'mp3');
  assert.deepEqual([downloadDefaults('track', null, undefined).method, downloadDefaults('track', null, undefined).format], ['yt-dlp', 'flac']);
});

test('the players and the dialogs ask one helper for the method', () => {
  for (const f of ['player.js', 'player_v3.js', 'fullplayer.js', 'downloads.js', 'spotify.js']) {
    const src = fs.readFileSync(new URL(`../../static/js/${f}`, import.meta.url), 'utf8');
    assert.match(src, /downloadDefaults\([^)]*store\.appSettings\)/, f);
    assert.doesNotMatch(src, /appSettings\.default_method/, f);
  }
});

test('Lidarr asks for an artist as well as for an album', () => {
  assert.equal(lidarrConfirm({ type: 'artist', name: 'Daft Punk' }).title, 'Add Daft Punk to Lidarr?');
  assert.match(lidarrConfirm({ type: 'artist', name: 'Daft Punk' }).message, /every missing album/);
  assert.match(lidarrConfirm({ type: 'album', name: 'Discovery', artist: 'Daft Punk' }).message, /can't fetch one album\. It adds Daft Punk,.*not only "Discovery"/);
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
