// UX review 2026-12-29, Search package wave 2 — the pure parts.
// SEARCH-4: a name with the provider's id opens that page; without one it searches.
// SEARCH-11: the names are keyboard stops (tabindex + role=button).
// SEARCH-15: the counts on Discover's chips say what they count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { subLinkHtml, linkTarget, tagCountLabel } from '../../static/js/searchlinks.js';

test('a name under a title is a keyboard stop with its ids', () => {
  const h = subLinkHtml('album', 'R&B "Hits"', { 'album-id': '302127', 'artist-id': 27, provider: 'deezer', image: '' });
  assert.match(h, /^<span class="clickable" tabindex="0" role="button" data-search-type="album"/);
  assert.match(h, /data-search-q="R&amp;B &quot;Hits&quot;"/);
  assert.match(h, /data-album-id="302127"/);
  assert.match(h, /data-artist-id="27"/);
  assert.match(h, /data-provider="deezer"/);
  assert.doesNotMatch(h, /data-image/, 'an empty attribute is left out');
  assert.match(h, />R&amp;B &quot;Hits&quot;<\/span>$/);
});

test('an artist with an id opens the page, with its provider', () => {
  assert.deepEqual(linkTarget('artist', { name: 'Daft Punk', id: 27, provider: 'deezer' }),
    { open: 'artist', id: '27', provider: 'deezer', name: 'Daft Punk' });
});

test('an album with an id opens the album, carrying what paints the hero', () => {
  const t = linkTarget('album', { name: 'Random Access Memories', id: '6575789', artist: 'Daft Punk', artist_id: '27', provider: 'deezer', image: 'x.jpg' });
  assert.equal(t.open, 'album');
  assert.deepEqual(t.album, { type: 'album', id: '6575789', name: 'Random Access Memories', artist: 'Daft Punk', artist_id: '27', image: 'x.jpg', provider: 'deezer' });
  assert.ok(!('provider' in linkTarget('album', { name: 'A', id: '1' }).album), 'no provider is not an empty provider');
});

test('without an id it is a search for the name; nothing to show is nothing', () => {
  assert.deepEqual(linkTarget('artist', { name: 'Kizz Daniel' }), { open: 'search', type: 'artist', q: 'Kizz Daniel' });
  assert.deepEqual(linkTarget('album', { name: 'Discovery', id: '' }), { open: 'search', type: 'album', q: 'Discovery' });
  assert.equal(linkTarget('artist', {}), null);
  assert.equal(linkTarget('album', { id: '' }), null);
});

test('chip counts are short on the chip and a sentence for the reader', () => {
  assert.deepEqual(tagCountLabel(4535), { short: '4.5k', long: '4,535 tracks' });
  assert.deepEqual(tagCountLabel(12000), { short: '12k', long: '12,000 tracks' });
  assert.deepEqual(tagCountLabel(1000), { short: '1k', long: '1,000 tracks' });
  assert.deepEqual(tagCountLabel(87), { short: '87', long: '87 tracks' });
  assert.deepEqual(tagCountLabel(1, 'liked songs'), { short: '1', long: '1 liked song' });
  assert.deepEqual(tagCountLabel(2500000), { short: '2.5M', long: '2,500,000 tracks' });
  assert.deepEqual(tagCountLabel(undefined), { short: '0', long: '0 tracks' });
});

// Wiring that has no unit harness: guard that the pieces stay connected.
const js = (f) => fs.readFileSync(new URL(`../../static/js/${f}`, import.meta.url), 'utf8');

test('the menu and the names share one decision and the search gets its own entry', () => {
  const cm = js('contextmenu.js');
  assert.match(cm, /onClick: \(\) => showArtist\(\{ name: it\.artist, id: it\.artist_id/);
  assert.match(cm, /onClick: \(\) => showAlbum\(\{/);
  assert.match(cm, /search\.pushSearchEntry\(q, searchType, origin\)/);
  const r = js('router.js');
  assert.match(r, /addEventListener\('keydown', handleClickableKey, true\)/);
  assert.match(r, /state\.page === 'search' && state\.search && store\.currentPage === 'search'/);
  assert.match(js('downloads.js'), /<span class="clickable" tabindex="0" role="button" data-search-type="album"/);
});

test('Discover tracks are song rows, albums and artists stay cards', () => {
  const d = js('discover.js');
  assert.match(d, /if \(store\.discoverTagType === 'track'\) \{ _showTrackRows\(rows, first\); return; \}/);
  assert.match(d, /renderSongRows\(rows, sink, \{ context: _tagRowQueue \}\)/);
});

test('the phone hero keeps its buttons on one row over the artist hero\'s inline wrap', () => {
  const css = fs.readFileSync(new URL('../../static/css/pages.css', import.meta.url), 'utf8');
  assert.match(css, /#artistDetail \.playlist-hero-actions,[^{]*\{\s*flex-wrap: nowrap !important; overflow-x: auto/);
});
