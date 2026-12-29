// searchlinks.js — the artist / album names under a title, and the counts on Discover's
// chips. Pure (no DOM), so node can test it.

function _attr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// One name as a link. It opens that page when the provider gave its id, else searches
// the name (linkTarget). tabindex + role make it a keyboard stop of its own; Enter /
// Space are handled once, in router.js. Empty attributes are left out.
export function subLinkHtml(type, q, attrs = {}) {
  const extra = Object.entries(attrs).filter(([, v]) => v)
    .map(([k, v]) => ` data-${k}="${_attr(v)}"`).join('');
  return `<span class="clickable" tabindex="0" role="button" data-search-type="${_attr(type)}" data-search-q="${_attr(q)}"${extra}>${_attr(q)}</span>`;
}

// What a followed link (or "Go to artist" / "Go to album") opens, from a link's dataset
// or a track: the page by id, or a search for the name.
export function linkTarget(type, d = {}) {
  const name = d.name || '';
  if (type === 'artist') {
    if (d.id) return { open: 'artist', id: String(d.id), provider: d.provider || undefined, name };
    return name ? { open: 'search', type: 'artist', q: name } : null;
  }
  if (type === 'album') {
    if (d.id) {
      const album = { type: 'album', id: String(d.id), name, artist: d.artist || '', artist_id: d.artist_id || '', image: d.image || '' };
      if (d.provider) album.provider = d.provider;
      return { open: 'album', album };
    }
    return name ? { open: 'search', type: 'album', q: name } : null;
  }
  return name ? { open: 'search', type, q: name } : null;
}

// "4,535" on a chip said nothing about what it counted. Short form on the chip, the
// whole sentence for a screen reader and on hover.
export function tagCountLabel(n, what = 'tracks') {
  const v = Math.max(0, Math.round(Number(n) || 0));
  const fmt = (x, unit) => `${x.toFixed(x >= 10 ? 0 : 1).replace(/\.0$/, '')}${unit}`;
  const short = v >= 1e6 ? fmt(v / 1e6, 'M') : v >= 1e3 ? fmt(v / 1e3, 'k') : String(v);
  const one = what.replace(/s$/, '');
  return { short, long: `${v.toLocaleString('en-US')} ${v === 1 ? one : what}` };
}
