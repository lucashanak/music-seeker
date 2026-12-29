// jobfmt.js: a Downloads row tells repeated jobs apart and leads to what it downloaded (SHELL-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downloadsSummary, methodLabel, formatLabel, relTime, jobMeta, jobOpenTarget, jobOpenLabel } from '../../static/js/jobfmt.js';

const NOW = 1_800_000_000;

test('tool names become user words', () => {
  assert.equal(methodLabel('yt-dlp'), 'YouTube');
  assert.equal(methodLabel('slskd'), 'Soulseek');
  assert.equal(methodLabel('lidarr'), 'Lidarr');
  assert.equal(methodLabel('other'), 'other');
  assert.equal(methodLabel(''), '');
  assert.equal(formatLabel('flac'), 'FLAC');
  assert.equal(formatLabel('original'), 'Original quality');
  assert.equal(formatLabel('wav'), 'WAV');
  assert.equal(formatLabel(undefined), '');
});

test('downloadsSummary: the admin\'s settings in a sentence', () => {
  assert.equal(downloadsSummary({ default_method: 'slskd', default_format: 'mp3', max_concurrent: 3, search_provider: 'ytmusic', podcast_provider: 'itunes' }),
    'Downloads use Soulseek, MP3, up to 3 at a time. Music search uses YouTube Music, podcast search iTunes. Set by the server admin.');
  assert.equal(downloadsSummary({}),
    'Downloads use YouTube, FLAC, up to 10 at a time. Music search uses Deezer, podcast search iTunes. Set by the server admin.');
});

test('relTime', () => {
  assert.equal(relTime(NOW - 10, NOW), 'just now');
  assert.equal(relTime(NOW - 5 * 60, NOW), '5 min ago');
  assert.equal(relTime(NOW - 3 * 3600 - 5, NOW), '3 h ago');
  assert.equal(relTime(NOW - 30 * 3600, NOW), 'yesterday');
  assert.equal(relTime(NOW - 4 * 86400, NOW), '4 days ago');
  assert.match(relTime(NOW - 40 * 86400, NOW), /\d{4}$/);
  assert.equal(relTime(null, NOW), '');
  assert.equal(relTime(NOW + 100, NOW), 'just now');   // a clock a little ahead
});

test('jobMeta: three identical rows differ by their time', () => {
  const j = (t) => ({ method: 'yt-dlp', format: 'original', status: 'done', started_at: t - 60, finished_at: t });
  assert.equal(jobMeta(j(NOW - 120), NOW), 'YouTube · Original quality · 2 min ago');
  assert.notEqual(jobMeta(j(NOW - 120), NOW), jobMeta(j(NOW - 7200), NOW));
  assert.equal(jobMeta({ method: 'slskd', format: 'flac', status: 'running', started_at: NOW - 30 }, NOW), 'Soulseek · FLAC · just now');
});

test('jobOpenTarget: where a finished row leads', () => {
  const done = (o) => ({ status: 'done', ...o });
  assert.deepEqual(jobOpenTarget(done({ type: 'mix', title: 'DJ - Set' })), { kind: 'library', tab: 'mixes' });
  assert.deepEqual(jobOpenTarget(done({ type: 'episode' })), { kind: 'library', tab: 'podcasts' });
  assert.deepEqual(jobOpenTarget(done({ type: 'show' })), { kind: 'library', tab: 'podcasts' });
  assert.deepEqual(jobOpenTarget(done({ type: 'playlist', title: 'X' })), { kind: 'library', tab: 'downloaded' });
  assert.deepEqual(jobOpenTarget(done({ type: 'track', title: "Kassav' - Siwo" })), { kind: 'search', type: 'track', q: "Kassav' Siwo" });
  assert.deepEqual(jobOpenTarget(done({ title: 'A - B' })), { kind: 'search', type: 'track', q: 'A B' });
  assert.deepEqual(jobOpenTarget(done({ type: 'album', title: 'A - B' })), { kind: 'search', type: 'album', q: 'A B' });
  // nothing to lead to
  assert.equal(jobOpenTarget(done({ type: 'track', title: '' })), null);
  assert.equal(jobOpenTarget(done({ type: 'artist', title: 'A' })), null);
  assert.equal(jobOpenTarget(done({ type: 'album', title: 'A - B', handed_off: true })), null);
  for (const status of ['failed', 'cancelled', 'running', 'queued']) {
    assert.equal(jobOpenTarget({ status, type: 'track', title: 'A - B' }), null, status);
  }
  assert.equal(jobOpenTarget(null), null);
});

test('jobOpenLabel', () => {
  assert.equal(jobOpenLabel({ kind: 'search' }), 'Find');
  assert.equal(jobOpenLabel({ kind: 'library', tab: 'mixes' }), 'Show in Library');
  assert.equal(jobOpenLabel(null), '');
});
