// UX review 2026-12-29, wave 3 / data: a Lidarr default and single tracks, Lidarr asks for an
// artist, Download All waits for the library check, typing over a page opened from Discover,
// and a reload that opens the playlist / album again (SHELL-2).
//
//   node tests/e2e/audit/uxr3_data.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device e2e-uxr3-data-<vp>. Reads only: every write is answered here
// (no download starts). The playlist opened is zz-audit-fixture. The server half (Soulseek
// fallback, mix error texts) is pytest: tests/test_uxr_search.py.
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
const J = JSON.stringify;
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const track = (i) => ({ type: 'track', id: `t${i}`, name: `UXR3 song ${i}`, artist: 'UXR3 Artist', artist_id: 'ar1', album: 'UXR3 Album', album_id: 'al1', provider: 'deezer', duration_ms: 200000 });
const album = (i) => ({ type: 'album', id: `al${i}`, name: `UXR3 album ${i}`, artist: 'UXR3 Artist', artist_id: 'ar1', record_type: 'album', provider: 'deezer' });

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr3-data-${vp}`, worktree });
  const { page } = s;
  page.setDefaultTimeout(8000);
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: J(body) });
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${name}: finished`, false, String(e.message || e).split('\n')[0]); } };
  const mod = (name, fn, arg) => page.evaluate(([n, f, a]) => import(document.querySelector('script[src*="/js/app.js"]').src.replace('app.js', n)).then((m) => (0, eval)(`(${f})`)(m, a)), [name, String(fn), arg]);
  const state = () => page.evaluate(() => {
    const on = (q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null; };
    return { album: on('#albumDetail'), artist: on('#artistDetail'), results: on('#searchResults'), search: on('#pageSearch'), cloud: on('#tagCloudView'), pl: on('#libraryDetail'), list: on('#libraryList'),
      plName: document.querySelector('#libDetailName').textContent, rows: document.querySelectorAll('#libraryTracks .card').length, albumName: document.querySelector('#albumDetailName').textContent, len: history.length };
  });
  const back = async () => { await page.goBack(); await wait(1000); };
  const downloads = [];
  let checkDelay = 0;
  try {
    await page.route('**/api/**', async (r) => {
      const req = r.request(); const u = new URL(req.url()); const p = u.pathname;
      if (p === '/api/library/check') {
        if (checkDelay) await new Promise((d) => setTimeout(d, checkDelay));
        return json(r, { results: JSON.parse(req.postData() || '{"items":[]}').items.map((it) => it.id === 'al0' || it.id === 'al1') });
      }
      if (p === '/api/download') { downloads.push(JSON.parse(req.postData())); return json(r, { id: 'x' }); }
      if (p === '/api/jobs') return json(r, { jobs: [] });
      if (req.method() !== 'GET') return json(r, {});
      if (p.startsWith('/api/player/stream') || p === '/api/player/resolve-source') return json(r, { detail: 'not here' }, 404);
      if (p === '/api/search') return json(r, { results: many(20, track) });
      if (p === '/api/search/all') return json(r, { top: null, tracks: many(5, track), artists: [], albums: [], playlists: [], errors: {} });
      if (/^\/api\/artist\/.*\/albums$/.test(p)) return json(r, { name: 'UXR3 Artist', albums: many(6, album) });
      if (/^\/api\/artist\/.*\/top$/.test(p)) return json(r, { tracks: many(8, track) });
      if (/^\/api\/album\/.*\/tracks$/.test(p)) return json(r, { tracks: many(8, track) });
      if (p === '/api/discover/foryou') return json(r, { tracks: [], based_on: [], releases: [{ ...album(9), name: 'Fresh', release_date: '2026-12-01' }] });
      return r.continue();
    });

    await step('Lidarr default', async () => {
      await mod('store.js', (m) => { m.store.appSettings = { ...m.store.appSettings, default_method: 'lidarr' }; m.store.playerQueue = [{ type: 'track', name: 'UXR3 song', artist: 'UXR3 Artist', inLibrary: false }]; m.store.playerIndex = 0; });
      for (const id of ['#playerDownloadBtn', '#fpDownload']) {
        downloads.length = 0;
        await page.evaluate((q) => document.querySelector(q).click(), id); await wait(400);
        check(`${id} sends a single track to YouTube, not Lidarr`, downloads.length === 1 && downloads[0].method === 'yt-dlp' && downloads[0].type === 'track', J(downloads));
      }
      const cut = await mod('contextmenu.js', (m) => m.buildActionsFor({ type: 'track', name: 'UXR3 song', artist: 'A', inLibrary: false }, 'queue-track', { queueIndex: 0 }).filter((a) => /^Cut a clip/.test(a.label || '')).map((a) => [a.label, !!a.disabled]));
      check('a queue row leaves "Cut a clip" to the server', cut.length === 1 && cut[0][0] === 'Cut a clip…' && !cut[0][1], J(cut));
      check('Settings says what Lidarr takes', await page.evaluate(() => /whole artists and albums/.test(document.querySelector('#settingMethod option[value="lidarr"]').textContent)));
      downloads.length = 0;
      await mod('downloads.js', (m) => m.openModal({ type: 'artist', id: 'ar1', name: 'UXR3 Artist', artist: 'UXR3 Artist', url: 'https://www.deezer.com/artist/1' }, { intent: 'download' })); await wait(500);
      await page.click('#modalDownload'); await wait(500);
      const asked = await page.evaluate(() => [...document.querySelectorAll('.modal-overlay:not(#downloadModal)')].map((e) => e.textContent).join(' '));
      check('Lidarr for an artist asks first', /Add UXR3 Artist to Lidarr\?/.test(asked) && !downloads.length, asked.slice(0, 120));
      await page.screenshot({ path: `${process.env.MS_SHOTS || '/tmp'}/uxr3-data-lidarr-${vp}.png` });
      await back();
      check('cancelling sends nothing', !downloads.length);
      await back();
      await mod('store.js', (m) => { m.store.appSettings = { ...m.store.appSettings, default_method: 'yt-dlp' }; m.store.playerQueue = []; m.store.playerIndex = -1; });
    });

    await step('Download All', async () => {
      await goPage(page, 'search').catch(() => {});
      checkDelay = 1200;
      await mod('spotify.js', (m) => { m.loadArtistDetail('ar1', 'search', { name: 'UXR3 Artist', provider: 'deezer' }); });
      await page.waitForSelector('#artistAlbums .card[data-album-idx]');
      await page.evaluate(() => document.querySelector('#downloadArtist').click()); await wait(1900);
      const asked = await page.evaluate(() => [...document.querySelectorAll('.modal-overlay:not(#downloadModal)')].map((e) => e.textContent).join(' '));
      check('Download All counts the owned releases even when tapped at once', /Download 4 releases\?/.test(asked) && /2 releases are already/.test(asked), asked.slice(0, 160));
      checkDelay = 0;
      await back(); await back();
    });

    await step('typing over a page from Discover', async () => {
      await goPage(page, 'discover'); await page.waitForSelector('#discoverForYou .coll-info');
      await page.click('#discoverForYou .coll-info'); await wait(1000);
      check('the release opens its album', (await state()).album);
      await page.evaluate(() => { const i = document.querySelector('#searchInput'); i.value = 'uxr'; i.dispatchEvent(new Event('input', { bubbles: true })); }); await wait(1500);
      let x = await state();
      check('typing shows the results', x.results && !x.album, J(x));
      await back(); x = await state();
      check('one Back returns to Discover', x.cloud && !x.search, J(x));
    });

    await step('reload on an album', async () => {
      await page.click('#discoverForYou .coll-info'); await wait(1000);
      const len = (await state()).len;
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#albumDetail', { state: 'visible', timeout: 20000 }); await wait(1000);
      let x = await state();
      check('SHELL-2 a reload opens the album again, no entry added', x.album && x.albumName === 'Fresh' && x.len === len, J({ ...x, before: len }));
      await page.mouse.click(5, 5);   // Chromium's Back skips entries of a page nobody touched
      await back(); x = await state();
      check('SHELL-2 Back then returns to Discover', x.cloud && !x.search, J(x));
    });

    await step('reload on a playlist', async () => {
      await goPage(page, 'library');
      const row = page.locator('#libraryGrid .coll-row, #libraryGrid .card').filter({ hasText: 'zz-audit-fixture' }).first();
      await row.waitFor(); await row.locator('.coll-info, .card-title').first().click();
      await page.waitForSelector('#libraryTracks .card'); await wait(500);
      const a = await state();
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#libraryTracks .card', { state: 'visible', timeout: 25000 }); await wait(800);
      let x = await state();
      check('SHELL-2 a reload opens the playlist again', x.pl && !x.list && x.plName === 'zz-audit-fixture' && x.rows === a.rows && x.len === a.len, J(x));
      await page.mouse.click(5, 5);
      await back(); x = await state();
      check('SHELL-2 Back then shows the playlists', x.list && !x.pl, J(x));
      await back(); x = await state();
      check('SHELL-2 and the next one the page before', x.cloud && !x.list, J(x));
    });

    if (vp !== 'desktop') await step('SEARCH-10', async () => {
      await goPage(page, 'search');
      await mod('spotify.js', (m) => { m.loadArtistDetail('ar1', 'search', { name: 'UXR3 Artist', provider: 'deezer' }); });
      await page.waitForSelector('#artistAlbums .card-dl-btn'); await wait(600);
      const hit = await page.evaluate(() => {
        const btn = document.querySelector('#artistAlbums .card-dl-btn'); btn.scrollIntoView({ block: 'center' });
        const b = btn.getBoundingClientRect();
        const add = document.querySelector('#artistTop .card-addpl-btn');
        const at = (el, x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
        const card = at(btn, b.right + 3, b.top + b.height / 2);
        add.scrollIntoView({ block: 'center' });
        const c = add.getBoundingClientRect();
        return { card, w: b.width, row: at(add, c.left + c.width / 2, c.top - 3), rw: c.width };
      });
      check('SEARCH-10 3 px beside a card or row button still hits it', hit.card && hit.row, J(hit));
      await back();
    });
    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
    await page.evaluate(() => { try { localStorage.removeItem('ms_search_claude_test'); localStorage.removeItem('ms_route'); } catch {} }).catch(() => {});
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e && e.message).split('\n')[0]); }
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
