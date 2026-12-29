// UX review 2026-12-29, wave 3 icons: VISUAL-5, 6, 9, 10, 14 (SEARCH-7, 12, LIBRARY-10).
//
//   node tests/e2e/audit/uxr3_icons.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test. Search answers are faked and every write is answered here, so
// nothing is followed, queued, downloaded or saved. The Manager reads the account's lists.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage, SHOT_DIR } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const track = (i) => ({ type: 'track', id: `t${i}`, name: `UXR song ${i}`, artist: 'UXR Artist', artist_id: 'ar1', album: 'UXR Album', album_id: 'al1', provider: 'deezer', duration_ms: 200000 });
const artist = (i) => ({ type: 'artist', id: `uxr3-ar${i}`, name: `UXR artist ${i}`, artist: `UXR artist ${i}`, provider: 'deezer' });

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr3-icons-${vp}`, worktree });
  const { page } = s;
  page.setDefaultTimeout(8000);
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = (n) => page.screenshot({ path: `${SHOT_DIR}/uxr3-icons-${n}-${vp}.png` });
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${name}: finished`, false, String(e.message || e).split('\n')[0]); } };
  const ico = (sel) => page.evaluate((q) => { const e = document.querySelector(q); return e && { ico: e.querySelector('svg')?.dataset.ico, title: e.title, aria: e.getAttribute('aria-label'), text: e.textContent.trim() }; }, sel);
  const menu = async (sel) => {
    await page.evaluate((q) => document.querySelector(q).click(), sel);
    await page.waitForSelector('.ctx-menu .ctx-menu-item'); await wait(250);
    const items = await page.evaluate(() => [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].map((b) => {
      const v = b.querySelector('.ctx-menu-icon svg'), r = v?.getBoundingClientRect(), q = b.getBoundingClientRect();
      return { l: b.querySelector('.ctx-menu-label').textContent, i: v?.dataset.ico, glyph: b.querySelector('.ctx-menu-icon').textContent.trim(), mid: r ? Math.abs((r.top + r.bottom - q.top - q.bottom) / 2) : 99 };
    }));
    return items;
  };
  const closeMenu = async () => { await page.keyboard.press('Escape'); await wait(200); };
  const clean = (items) => items.length > 0 && items.every((m) => m.i && !m.glyph && m.mid <= 2);
  const by = (items) => Object.fromEntries(items.map((m) => [m.l, m.i]));
  try {
    await page.route('**/api/**', async (r) => {
      const req = r.request(); const u = new URL(req.url()); const p = u.pathname;
      if (p === '/api/library/check') return json(r, { results: JSON.parse(req.postData() || '{"items":[]}').items.map(() => false) });
      if (req.method() !== 'GET') return json(r, {});
      if (p === '/api/search') return json(r, { results: u.searchParams.get('type') === 'artist' ? many(6, artist) : many(12, track) });
      if (p === '/api/search/all') return json(r, { top: null, tracks: many(5, track), artists: many(4, artist), albums: [], playlists: [], errors: {} });
      if (/^\/api\/artist\/.*\/albums$/.test(p)) return json(r, { name: 'UXR artist 0', albums: [] });
      if (/^\/api\/artist\/.*\/top$/.test(p)) return json(r, { tracks: many(6, track) });
      return r.continue();
    });
    await goPage(page, 'search');
    const type = async (t) => { await page.evaluate((x) => document.querySelector(`.type-btn[data-type="${x}"]`).click(), t); await wait(1000); };
    await page.fill('#searchInput', 'uxr query'); await page.keyboard.press('Enter'); await wait(900);

    await step('songs', async () => {
      await type('track'); await page.waitForSelector('#searchResults .song-row');
      const pressed = await page.evaluate(() => [...document.querySelectorAll('.type-btn[data-type][aria-pressed="true"]')].map((b) => b.dataset.type).join());
      check('VISUAL-14 the active search type is announced', pressed === 'track', pressed);
      const add = await ico('#searchResults .song-row .card-addpl-btn');
      check('VISUAL-6 the row button is the playlist icon with a name', add?.ico === 'playlistAdd' && add.aria === 'Add to playlist' && add.title === 'Add to playlist', JSON.stringify(add));
      const items = await menu('#searchResults .song-row .kebab-btn'); const m = by(items);
      check('VISUAL-9 every item of the track menu has a line icon in the middle of its line', clean(items), JSON.stringify(items.filter((x) => !x.i || x.glyph || x.mid > 2)));
      check('VISUAL-6 queue and playlist have their own icons', m['Add to queue'] === 'queueAdd' && m['Add to playlist…'] === 'playlistAdd', JSON.stringify(m));
      check('VISUAL-10 Go to artist / Go to album', m['Go to artist'] === 'artist' && m['Go to album'] === 'album');
      await shot('track-menu'); await closeMenu();
      await page.evaluate(() => { const row = document.querySelector('#searchResults .song-row'); return import(document.querySelector('script[type="module"][src*="app.js"]').src.replace('app.js', 'downloads.js')).then((d) => d.openModal(JSON.parse(row.dataset.item))); });
      await wait(500);
      const q = await ico('#modalAddQueue'), p = await page.evaluate(() => document.querySelector('#modalPlay').textContent.trim());
      check('VISUAL-10 the dialog uses the words of the menu', q.text === 'Add to queue' && q.ico === 'queueAdd' && /Play now$/.test(p), JSON.stringify([q, p]));
      const wide = await page.evaluate(() => { const b = document.querySelector('.modal-quick-row'); return b.scrollWidth - b.clientWidth; });
      // A row that wraps does not overflow, so the lines are counted as well.
      const lines = await page.evaluate(() => new Set([...document.querySelectorAll('.modal-quick-row > *')].filter((e) => e.offsetParent)
        .map((e) => { const r = e.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2); })).size);
      check('the quick row fits', wide <= 0 && lines <= (vp === 'phone' ? 2 : 1), `${wide} px over, ${lines} lines`);
      await shot('dialog'); await page.click('#modalClose'); await wait(400);
    });

    await step('artists', async () => {
      await type('artist'); await page.waitForSelector('#searchResults .card-fav-btn');
      const sel = '#searchResults .card-fav-btn';
      const a = await ico(sel);
      check('VISUAL-5 an artist card offers a person, not a heart', a.ico === 'follow' && a.aria === 'Follow this artist', JSON.stringify(a));
      await page.evaluate((x) => document.querySelector(x).click(), sel); await wait(400);
      const b = await ico(sel);
      check('VISUAL-5 … and turns into Following', b.ico === 'following' && b.title === 'Unfollow' && b.aria === 'Unfollow this artist', JSON.stringify(b));
      await shot('artist-cards');
      const m = await menu('#searchResults .card .kebab-btn');
      check('VISUAL-5 its menu says Unfollow without a heart', clean(m) && by(m).Unfollow === 'unfollow', JSON.stringify(by(m)));
      await closeMenu();
      await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#followArtist'); await wait(900);
      const f = await ico('#followArtist');
      check('VISUAL-5 the artist page says Following', f.text === 'Following' && f.ico === 'following', JSON.stringify(f));
      await shot('artist-page');
    });

    await step('manager', async () => {
      await goPage(page, 'library'); await page.evaluate(() => document.querySelector('#libraryTabs [data-lib-tab="manager"]').click());
      await page.waitForSelector('#plmPanes .plm-row .plm-more', { timeout: 20000 });
      const k = await ico('#plmPanes .plm-row .plm-more'), e = await ico('#plmPanes .plm-export');
      check('VISUAL-9 the manager has the same ⋮ and a share icon', k.ico === 'more' && e.ico === 'share', JSON.stringify([k, e]));
      const items = await menu('#plmPanes .plm-row .plm-more');
      check('VISUAL-9 the manager row menu uses the set', clean(items), JSON.stringify(by(items)));
      await shot('manager'); await closeMenu();
    });
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) await run(vp);
const bad = results.filter((x) => !x).length;
console.log(`\n${results.length - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
