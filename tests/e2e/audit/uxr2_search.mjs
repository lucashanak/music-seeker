// UX review 2026-12-29, Search package wave 2: SEARCH-4, 8, 11, 15, 16.
//
//   node tests/e2e/audit/uxr2_search.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device e2e-uxr2-search-<vp>. Every answer the checks depend on is
// faked here and every write is answered here: nothing is downloaded, played or saved. The
// server half (cache-only picks and chips) is pytest: tests/test_discover_mine.py.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const track = (i) => ({ type: 'track', id: `t${i}`, name: `UXR song ${i}`, artist: 'UXR Artist', artist_id: 'ar1', album: 'UXR Album', album_id: 'al1', provider: 'deezer', duration_ms: 200000 });
const mined = (i) => ({ type: 'track', name: `Zouk ${i}`, artist: `Mined ${i}`, album: 'M', image: '' });
const album = (i) => ({ type: 'album', id: `al${i}`, name: `UXR album ${i}`, artist: 'UXR Artist', artist_id: 'ar1', record_type: 'album', provider: 'deezer' });

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr2-search-${vp}`, worktree });
  const { page } = s;
  page.setDefaultTimeout(8000);
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${name}: finished`, false, String(e.message || e).split('\n')[0]); } };
  const state = () => page.evaluate(() => {
    const on = (q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null; };
    return { q: document.querySelector('#searchInput').value, type: document.querySelector('.type-btn[data-type].active')?.dataset.type,
      y: Math.round(scrollY), artist: on('#artistDetail'), album: on('#albumDetail'), results: on('#searchResults'), search: on('#pageSearch'),
      tag: on('#tagDetailView'), cloud: on('#tagCloudView'), artistName: document.querySelector('#artistDetailName').textContent, albumName: document.querySelector('#albumDetailName').textContent };
  });
  const back = async () => { await page.goBack(); await wait(900); };
  const albumsAsked = [];
  try {
    await page.route('**/api/**', async (r) => {
      const req = r.request(); const u = new URL(req.url()); const p = u.pathname;
      if (p === '/api/library/check') return json(r, { results: JSON.parse(req.postData() || '{"items":[]}').items.map(() => false) });
      if (p === '/api/jobs') return json(r, { jobs: [] });
      if (req.method() !== 'GET') return json(r, {});
      if (p.startsWith('/api/player/stream') || p === '/api/player/resolve-source') return json(r, { detail: 'not here' }, 404);
      if (p === '/api/search') return json(r, { results: many(20, track) });
      if (p === '/api/search/all') return json(r, { top: null, tracks: many(5, track), artists: [], albums: [], playlists: [], errors: {} });
      if (/^\/api\/artist\/.*\/albums$/.test(p)) return json(r, { name: 'UXR Artist', albums: many(6, album) });
      if (/^\/api\/artist\/.*\/top$/.test(p)) return json(r, { tracks: many(8, track) });
      if (/^\/api\/album\/.*\/tracks$/.test(p)) { albumsAsked.push(p + u.search); return json(r, { tracks: many(8, track) }); }
      if (p === '/api/discover/tags') return json(r, { tags: [{ name: 'pop', count: 4535 }] });
      if (p === '/api/discover/mine') return json(r, { tags: [{ name: 'zouk', tracks: 7 }, { name: 'kizomba', tracks: 3 }, { name: 'pop', tracks: 1 }] });
      if (p === '/api/discover/foryou') return json(r, { tracks: many(12, mined), based_on: ['zouk'], last_liked: { name: 'Liked', artist: 'L' }, releases: [{ ...album(9), name: 'Fresh', release_date: '2026-12-01' }] });
      if (p.startsWith('/api/discover/tag/')) return json(r, { results: many(20, (i) => ({ ...mined(i), ...(i === 0 ? { artist: 'UXR Artist', artist_id: 'ar1', provider: 'deezer' } : {}) })), has_more: false });
      return r.continue();
    });
    await goPage(page, 'search').catch(() => {});
    const find = async (q, type) => {
      await page.fill('#searchInput', q); await page.keyboard.press('Enter'); await wait(900);
      await page.click(`.type-btn[data-type="${type}"]`); await wait(900);
      await page.waitForSelector('#searchResults .song-row');
    };

    await step('SEARCH-4/11', async () => {
      await find('uxr query', 'track');
      const a11y = await page.evaluate(() => [...document.querySelectorAll('#searchResults .clickable')].every((e) => e.tabIndex === 0 && e.getAttribute('role') === 'button') && document.querySelectorAll('#searchResults .clickable').length);
      check('SEARCH-11 every artist / album name is a keyboard stop', a11y > 0, String(a11y));
      await page.evaluate(() => window.scrollTo(0, 300)); await wait(200);
      const y0 = (await state()).y;
      await page.evaluate(() => document.querySelectorAll('#searchResults .clickable[data-search-type="artist"]')[6].focus({ preventScroll: true }));
      await page.keyboard.press('Enter'); await wait(1000);
      let x = await state();
      check('SEARCH-11 Enter on a name opens the artist page itself (SEARCH-4)', x.artist && x.q === 'uxr query' && x.y === 0, JSON.stringify(x));
      if (vp === 'phone') {
        const m = await page.evaluate(() => {
          const r = (q) => document.querySelector(q).getBoundingClientRect();
          const rows = [...document.querySelectorAll('#artistTop .song-row')].filter((e) => e.getBoundingClientRect().bottom <= Math.min(...['#bottomNav', '#playerBar'].map((q) => document.querySelector(q)?.getBoundingClientRect()).filter((b) => b && b.height).map((b) => b.top)));
          const btns = [...document.querySelectorAll('#artistDetail .playlist-hero-actions button')].map((b) => Math.round((b.getBoundingClientRect().top + b.getBoundingClientRect().bottom) / 2 / 8));
          return { beside: r('#artistDetailName').left > r('#artistDetailImg').right - 1, tabs: document.querySelector('#pageSearch .type-toggle').offsetParent !== null, rows: rows.length, tops: new Set(btns).size, wide: document.documentElement.scrollWidth - innerWidth };
        });
        check('SEARCH-16 phone hero: title beside the picture, one row of buttons, no type tabs, 4+ songs on the first screen', m.beside && !m.tabs && m.tops === 1 && m.rows >= 4 && m.wide <= 0, JSON.stringify(m));
        await page.screenshot({ path: `${process.env.MS_SHOTS || '/tmp'}/uxr2-search-artist-${vp}.png` });
      }
      await back(); x = await state();
      check('SEARCH-4 Back returns to the results at their place', x.results && !x.artist && x.type === 'track' && Math.abs(x.y - y0) < 40, `${y0} -> ${x.y}`);
      // The menu's "Show album" (the phone row has no album name).
      await page.evaluate(() => document.querySelector('#searchResults .song-row .kebab-btn').click());
      await page.waitForSelector('.ctx-menu .ctx-menu-item'); await wait(200);
      await page.evaluate(() => [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].find((b) => /Go to album$/.test(b.textContent.trim())).click()); await wait(1000);
      x = await state();
      check('SEARCH-4 "Go to album" opens that album by id', x.album && x.albumName === 'UXR Album' && /album\/al1\/tracks.*provider=deezer/.test(albumsAsked[0] || ''), albumsAsked[0]);
      await back();
      // Without an id: a search with an entry of its own.
      await page.evaluate(() => { const e = document.querySelector('#searchResults .clickable[data-search-type="artist"]'); delete e.dataset.artistId; window.scrollTo(0, 260); });
      await wait(200);
      const y1 = (await state()).y;
      await page.evaluate(() => document.querySelector('#searchResults .clickable[data-search-type="artist"]').click()); await wait(1200);
      x = await state();
      check('SEARCH-4 a name without an id searches it', x.q === 'UXR Artist' && x.type === 'artist', JSON.stringify(x));
      await back(); await wait(900); x = await state();
      check('SEARCH-4 Back restores the previous query, type and scroll', x.q === 'uxr query' && x.type === 'track' && Math.abs(x.y - y1) < 40, JSON.stringify({ ...x, y1 }));
    });

    await step('SEARCH-15', async () => {
      await goPage(page, 'discover'); await page.waitForSelector('#discoverForYou .song-row');
      const d = await page.evaluate(() => ({
        head: [...document.querySelectorAll('#discoverForYou h3')].map((h) => h.textContent), rows: [...document.querySelectorAll('#discoverForYou .song-row')].filter((e) => e.offsetParent).length,
        radio: document.querySelector('.foryou-radio')?.textContent, label: document.querySelector('#tagPresetsLabel').textContent, chips: [...document.querySelectorAll('#tagPresets .tag-chip')].map((c) => c.getAttribute('aria-label')),
        cloud: document.querySelector('#tagCloud .tag-chip')?.getAttribute('aria-label'), wide: document.documentElement.scrollWidth - innerWidth }));
      check('SEARCH-15 personal rows, five songs folded', /^Recommended for you/.test(d.head[0]) && /artists you follow/.test(d.head[1]) && d.rows === 5 && /^More like Liked/.test(d.radio) && d.wide <= 0, JSON.stringify(d));
      check('SEARCH-15 chips from the likes, counts say what they count', d.label === 'From your likes' && d.chips[0] === 'zouk, 7 liked songs' && d.cloud === 'pop, 4,535 tracks', `${d.chips[0]} | ${d.cloud}`);
      await page.screenshot({ path: `${process.env.MS_SHOTS || '/tmp'}/uxr2-search-discover-${vp}.png` });
      await page.click('#discoverForYou .coll-info'); await wait(1000);
      let x = await state();
      check('SEARCH-15 a new release opens its album', x.album && x.albumName === 'Fresh', JSON.stringify(x));
      await back(); x = await state();
      check('SEARCH-15 Back returns to Discover', x.cloud && !x.search, JSON.stringify(x));
      // A name search from inside that album: the album was opened from Discover, not from results.
      await page.evaluate(() => { document.querySelector('#importBanner').innerHTML = 'old import'; document.querySelector('#importBanner').style.display = ''; });
      await page.click('#discoverForYou .coll-info'); await wait(1000);
      check('SEARCH-4 no import banner above an opened album', await page.evaluate(() => document.querySelector('#importBanner').offsetParent === null));
      await page.evaluate(() => import(document.querySelector('script[src*="/js/app.js"]').src.replace('app.js', 'contextmenu.js')).then((m) => { m.openArtistByName('Elsewhere'); }));
      await wait(1200); x = await state();
      check('SEARCH-4 a name search from that album shows the results without the old banner', x.results && !x.album && x.q === 'Elsewhere' && await page.evaluate(() => document.querySelector('#importBanner').offsetParent === null), JSON.stringify(x));
      await back(); x = await state();
      check('SEARCH-4 one Back from it returns to Discover', x.cloud && !x.search, JSON.stringify(x));
    });

    await step('SEARCH-8', async () => {
      await page.click('#tagPresets .tag-chip'); await page.waitForSelector('#tagResults .song-row'); await wait(500);
      const t = await page.evaluate(() => {
        const on = (q) => document.querySelector(q).offsetParent !== null;
        return { rows: document.querySelectorAll('#tagResults .song-list > .song-row').length, cards: document.querySelectorAll('#tagResults .card:not(.song-row)').length,
          top: Math.round(document.querySelector('#tagResults .song-row').getBoundingClientRect().top), btn: on('#tagFiltersBtn'), nov: on('#tagNovelty'), filter: on('#tagFilter') };
      });
      check('SEARCH-8 tag tracks are compact rows', t.rows === 20 && t.cards === 0, JSON.stringify(t));
      if (vp === 'phone') {
        check('SEARCH-8 phone filters are folded and the rows start high', t.btn && !t.nov && !t.filter && t.top < 230, `top ${t.top}`);
        await page.click('#tagFiltersBtn'); await wait(200);
        const o = await page.evaluate(() => ({ nov: document.querySelector('#tagNovelty').offsetParent !== null, ex: document.querySelector('#tagFiltersBtn').getAttribute('aria-expanded') }));
        check('SEARCH-8 Filters unfolds them', o.nov && o.ex === 'true', JSON.stringify(o));
        await page.screenshot({ path: `${process.env.MS_SHOTS || '/tmp'}/uxr2-search-tag-${vp}.png` });
      } else check('SEARCH-8 wide screens keep the filters in view', !t.btn && t.nov && t.filter, JSON.stringify(t));
      const link = (i) => page.evaluate((n) => document.querySelectorAll('#tagResults .clickable[data-search-type="artist"]')[n].click(), i);
      await link(0); await wait(1000);
      let x = await state();
      check('SEARCH-4 an artist opened from a genre page', x.artist, JSON.stringify(x));
      await back(); x = await state();
      check('SEARCH-4 Back returns to the genre list', x.tag && !x.cloud && !x.search, JSON.stringify(x));
      await link(1); await wait(1200); x = await state();
      check('SEARCH-4 a mined name searches', x.search && x.q === 'Mined 1', JSON.stringify(x));
      await back(); x = await state();
      check('SEARCH-4 Back returns to the genre list from the search too', x.tag && !x.cloud && !x.search, JSON.stringify(x));
      await back(); x = await state();
      check('SEARCH-4 the next Back closes the genre page', x.cloud && !x.tag, JSON.stringify(x));
    });
    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
    await page.evaluate(() => { try { localStorage.removeItem('ms_search_claude_test'); } catch {} }).catch(() => {});
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e && e.message).split('\n')[0]); }
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
