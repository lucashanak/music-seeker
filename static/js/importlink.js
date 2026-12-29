// importlink.js — which pasted links name a playlist, an album or tracks. Pure (node-tested).

// Only playlist/album shapes count as a "collection link" — a bare track link
// must not fire an import banner (it belongs to the paste path instead).
const COLLECTION_RES = [
  // spotify:playlist:<id> / spotify:album:<id>
  { re: /spotify:(playlist|album):([A-Za-z0-9]+)/i, source: 'spotify' },
  // open.spotify.com/[intl-xx/]playlist|album/<id>
  { re: /open\.spotify\.com\/(?:intl-[A-Za-z-]+\/)?(playlist|album)\/([A-Za-z0-9]+)/i, source: 'spotify' },
  // [www.]deezer.com/[en/]playlist|album/<id>
  { re: /deezer\.com\/(?:[a-z]{2}\/)?(playlist|album)\/(\d+)/i, source: 'deezer' },
];

// The short address Spotify's Share button may give; only the server can tell what it names.
const SHORT_RE = /(?:^|[\s/])(spotify(?:\.app)?\.link\/[A-Za-z0-9_-]+)/i;

// Returns { source, kind, id } for a playlist/album link found in `text`, else null.
export function parseCollectionLink(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const { re, source } of COLLECTION_RES) {
    const m = s.match(re);
    if (m) return { source, kind: m[1].toLowerCase(), id: m[2] };
  }
  const short = s.match(SHORT_RE);
  return short ? { source: 'spotify', kind: 'playlist', id: short[1] } : null;
}
