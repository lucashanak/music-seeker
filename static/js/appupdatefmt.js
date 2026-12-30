// appupdatefmt.js — what an app release offers this device. Pure (node-tested); the banner
// and the installing are in appupdate.js.

// CI publishes four files. A page cannot tell Arch from Debian, so Linux lists both and the
// app itself picks the one that matches how it was installed (install_linux_update).
export const APP_ASSETS = {
  macos: { file: 'MusicSeeker.dmg', label: 'macOS (.dmg)' },
  android: { file: 'MusicSeeker.apk', label: 'Android (.apk)' },
  linux: { file: 'MusicSeeker-linux', label: 'Linux (portable)' },
  arch: { file: 'MusicSeeker-manjaro-x86_64.pkg.tar.zst', label: 'Arch / Manjaro (.pkg.tar.zst)' },
};

export function platformOf(ua) {
  if (/android/i.test(ua || '')) return 'android';
  if (/iphone|ipad|ipod/i.test(ua || '')) return null;   // no iOS build is produced
  if (/mac os x|macintosh/i.test(ua || '')) return 'macos';
  if (/linux|x11/i.test(ua || '')) return 'linux';
  return null;                                           // Windows: nothing is built
}

export function isNewer(remote, local) {
  const r = String(remote).split('.').map(Number);
  const l = String(local).split('.').map(Number);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const d = (r[i] || 0) - (l[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

/**
 * GitHub's latest release against the installed version:
 * {status: 'current'|'failed'|'available', version, reason?, url?, size?, sha256?}.
 * The jobs of one release finish minutes apart, so a release without this device's file is
 * "not ready yet", never an offer. `size` is null on Linux: only the app knows which file it takes.
 */
export function readRelease(rel, installed, platform) {
  const version = String((rel && rel.tag_name) || '').replace(/^v/, '');
  if (!version) return { status: 'failed', version: '', reason: 'GitHub sent no version' };
  if (installed && !isNewer(version, installed)) return { status: 'current', version };
  if (!platform) return { status: 'failed', version, reason: 'no app is built for this device' };
  const find = (key) => (rel.assets || []).find((a) => a.name === APP_ASSETS[key].file);
  const asset = find(platform);
  if (!asset || (platform === 'linux' && !find('arch'))) {
    return { status: 'failed', version, reason: `v${version} is still being built, try again in a few minutes` };
  }
  const sha = /^sha256:([a-f0-9]{64})$/.exec(asset.digest || '');
  return {
    status: 'available', version, url: asset.browser_download_url,
    size: platform === 'linux' ? null : asset.size, sha256: sha ? sha[1] : null,
  };
}
