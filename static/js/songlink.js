// songlink.js — what a single pasted song link in the search box is. Pure (node-tested).

const TRACK_RES = [
  { source: 'spotify', re: /^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-z0-9]+)/i },
  { source: 'spotify', re: /^spotify:track:([a-z0-9]+)$/i },
  { source: 'deezer', re: /^(?:https?:\/\/)?(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/i },
];
const YOUTUBE_RE = /^(?:https?:\/\/)?(?:(?:www\.|m\.|music\.)?youtube\.com\/\S+|youtu\.be\/\S+)$/i;

/** { source: 'spotify'|'deezer', id } or { source: 'youtube' } when `text` is that ONE link
 *  and nothing else, else null. Links pasted as lines arrive glued together (a one-line
 *  field drops the newlines), so a second link anywhere makes it a list. */
export function parseSongLink(text) {
  const s = String(text || '').trim();
  if (!s || /\s/.test(s)) return null;
  if ((s.match(/https?:\/\/|spotify:track:/gi) || []).length > 1) return null;
  for (const { source, re } of TRACK_RES) {
    const m = s.match(re);
    if (m) return { source, id: m[1] };
  }
  return YOUTUBE_RE.test(s) ? { source: 'youtube' } : null;
}
