// A single song link pasted into Search (static/js/songlink.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSongLink } from '../../static/js/songlink.js';

const SP = 'https://open.spotify.com/track/4PTG3Z6ehGkBFwjybzWkR8';

test('one Spotify or Deezer track link', () => {
  const sp = { source: 'spotify', id: '4PTG3Z6ehGkBFwjybzWkR8' };
  assert.deepEqual(parseSongLink(SP), sp);
  assert.deepEqual(parseSongLink(`  ${SP}?si=abc  `), sp);
  assert.deepEqual(parseSongLink(SP.replace('.com/', '.com/intl-cs/')), sp);
  assert.deepEqual(parseSongLink('spotify:track:4PTG3Z6ehGkBFwjybzWkR8'), sp);
  assert.deepEqual(parseSongLink('https://www.deezer.com/en/track/3135556'), { source: 'deezer', id: '3135556' });
  assert.deepEqual(parseSongLink('deezer.com/track/3135556'), { source: 'deezer', id: '3135556' });
});

test('a list of links is not one song, also with its newlines dropped', () => {
  assert.equal(parseSongLink(`${SP} ${SP}`), null);
  assert.equal(parseSongLink(SP + SP), null);
  assert.equal(parseSongLink('spotify:track:aspotify:track:b'), null);
});

test('YouTube links are recognised, whatever the host', () => {
  for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ?t=3',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=x', 'm.youtube.com/shorts/abc']) {
    assert.deepEqual(parseSongLink(u), { source: 'youtube' }, u);
  }
});

test('ordinary queries, playlists and mixes are left alone', () => {
  for (const q of ['', null, 'youtube', 'youtube.com', 'track 3135556', 'daft punk one more time',
    'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', 'https://www.deezer.com/album/302127',
    'https://www.mixcloud.com/dj/set/', `listen ${SP}`]) {
    assert.equal(parseSongLink(q), null, String(q));
  }
});
