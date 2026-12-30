import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, platformOf, readRelease, formatBytes } from '../../static/js/appupdatefmt.js';

const SHA = 'a'.repeat(64);
const file = (name, extra = {}) => ({ name, size: 10485760, digest: 'sha256:' + SHA, browser_download_url: 'https://x/' + name, ...extra });
const ALL = ['MusicSeeker.dmg', 'MusicSeeker.apk', 'MusicSeeker-linux', 'MusicSeeker-manjaro-x86_64.pkg.tar.zst'].map((n) => file(n));
const rel = (assets = ALL, tag = 'v1.12.24') => ({ tag_name: tag, assets });

test('versions compare as numbers', () => {
  assert.equal(isNewer('1.12.10', '1.12.9'), true);
  assert.equal(isNewer('1.12.9', '1.12.10'), false);
  assert.equal(isNewer('1.12.9', '1.12.9'), false);
  assert.equal(isNewer('2.0', '1.99.99'), true);
});

test('each app is offered its own file with its checksum', () => {
  const mac = readRelease(rel(), '1.12.23', 'macos');
  assert.deepEqual([mac.status, mac.version, mac.url, mac.sha256], ['available', '1.12.24', 'https://x/MusicSeeker.dmg', SHA]);
  assert.equal(readRelease(rel(), '1.12.23', 'android').url, 'https://x/MusicSeeker.apk');
  assert.equal(readRelease(rel(), '1.12.23', 'linux').size, null);
});

test('a release still being built is not an offer', () => {
  const r = readRelease(rel([ALL[0], ALL[2]]), '1.12.23', 'android');
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /still being built/);
  assert.equal(readRelease(rel([ALL[2]]), '1.12.23', 'linux').status, 'failed');   // the package is missing
});

test('the same or an older version is not an offer, a reinstall is', () => {
  assert.equal(readRelease(rel(), '1.12.24', 'macos').status, 'current');
  assert.equal(readRelease(rel(), '1.13.0', 'macos').status, 'current');
  assert.equal(readRelease(rel(), null, 'macos').status, 'available');
});

test('an unusable digest is no checksum', () => {
  assert.equal(readRelease(rel([file('MusicSeeker.dmg', { digest: null })]), '1.0.0', 'macos').sha256, null);
});

test('platforms', () => {
  assert.equal(platformOf('Mozilla/5.0 (Linux; Android 17; Pixel; wv)'), 'android');
  assert.equal(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'macos');
  assert.equal(platformOf('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
  assert.equal(platformOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), null);
  assert.equal(platformOf('Mozilla/5.0 (Windows NT 10.0)'), null);
  assert.equal(formatBytes(3672099), '3.5 MB');
});
