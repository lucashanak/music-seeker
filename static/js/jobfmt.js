// jobfmt.js — how a row of the Downloads panel reads, and where it leads (SHELL-10).
// Pure: no DOM. Node-tested (tests/js/jobfmt.test.mjs).

// The tool names the server keeps ('yt-dlp', 'slskd') are not words a user knows.
const METHODS = { 'yt-dlp': 'YouTube', slskd: 'Soulseek', lidarr: 'Lidarr' };
const FORMATS = { flac: 'FLAC', mp3: 'MP3', original: 'Original quality', opus: 'Opus', m4a: 'AAC' };

export function methodLabel(method) {
  return METHODS[method] || method || '';
}

export function formatLabel(format) {
  return FORMATS[format] || (format ? String(format).toUpperCase() : '');
}

const PROVIDERS = { deezer: 'Deezer', ytmusic: 'YouTube Music', apple: 'Apple Music', spotify: 'Spotify', itunes: 'iTunes' };

// The admin's download settings in a sentence, for a user who may only read them (SHELL-16).
export function downloadsSummary(s) {
  const n = Number(s.max_concurrent) || 10;
  const find = (p, dflt) => PROVIDERS[p] || p || PROVIDERS[dflt];
  return `Downloads use ${methodLabel(s.default_method || 'yt-dlp')}, ${formatLabel(s.default_format || 'flac')}, up to ${n} at a time. `
    + `Music search uses ${find(s.search_provider, 'deezer')}, podcast search ${find(s.podcast_provider, 'itunes')}. `
    + 'Set by the server admin.';
}

// "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", then the date. Minutes
// at the finest: the panel rebuilds only when its text changes, and it is polled every 2 s.
export function relTime(ts, now = Date.now() / 1000) {
  if (!(ts > 0)) return '';
  const s = Math.max(0, now - ts);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 7) return `${d} days ago`;
  return new Date(ts * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

// The time a row shows: when it finished, else when it started.
export function jobTime(job, now) {
  return relTime(job && (job.finished_at || job.started_at), now);
}

// The meta line under a job's title: "YouTube · FLAC · 5 min ago".
export function jobMeta(job, now) {
  return [methodLabel(job.method), formatLabel(job.format), jobTime(job, now)].filter(Boolean).join(' · ');
}

// Where a finished row leads, or null. A mix → Library › Mixes; a podcast → Library ›
// Podcasts; a playlist → Library (its Navidrome playlist is there); a track or an album →
// a search for its title, whose rows say "In Library" and play it. Never a play by title
// from here: the search is the one place that resolves a name to the right recording.
export function jobOpenTarget(job) {
  if (!job || job.status !== 'done' || job.handed_off) return null;
  const type = job.type || 'track';
  if (type === 'mix') return { kind: 'library', tab: 'mixes' };
  if (type === 'show' || type === 'episode') return { kind: 'library', tab: 'podcasts' };
  if (type === 'playlist') return { kind: 'library', tab: 'downloaded' };
  if (type !== 'track' && type !== 'album') return null;
  const q = String(job.title || '').replace(/\s+-\s+/g, ' ').trim();
  return q ? { kind: 'search', type, q } : null;
}

// The words of the row's button for a target.
export function jobOpenLabel(target) {
  if (!target) return '';
  return target.kind === 'search' ? 'Find' : 'Show in Library';
}
