// UX review 2026-12-29, Search package: one check (or a few) per fixed finding.
//
//   node tests/e2e/audit/uxr_search.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/uxr_search.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// SEARCH-1 Lidarr only for album/artist + truthful hint + confirm; SEARCH-2 Download All asks;
// SEARCH-3 artist-page album card: neutral button, no download on one tap; SEARCH-6 Discover
// filter empty state; SEARCH-9 Cut a clip disabled for a known-not-owned track; SEARCH-13 album →
// artist; SEARCH-14 unreadable mix link → "Search Mixes for it"; SEARCH-17 the menu's Download
// opens the modal ON the download; LIBRARY-10 no dead "Already in library" item; Lidarr's name.
//
// Account claude_test, device e2e-uxr-search-<vp>. Every API answer the checks depend on is
// faked here and every write (POST /api/download included) is answered here: nothing is
// downloaded, sent to Lidarr, played or saved. The server halves (the Lidarr refusal, the mix
// error text) are pytest: tests/test_uxr_search.py.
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
const track = (i) => ({ type: 'track', id: `t${i}`, name: `UXR song ${i}`, artist: 'UXR Artist', album: 'UXR', duration_ms: 200000, url: `https://www.deezer.com/track/9${i}` });
const album = (i) => ({ type: 'album', id: `al${i}`, name: `UXR album ${i}`, artist: 'UXR Artist', artist_id: 'ar1', year: '2001', record_type: i % 2 ? 'single' : 'album', url: `https://www.deezer.com/album/9${i}`, provider: 'deezer' });
const artist = { type: 'artist', id: 'ar1', name: 'UXR Artist', artist: 'UXR Artist', provider: 'deezer' };
const OWNED = ['al0', 't0'];

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr-search-${vp}`, worktree });
  const { page } = s;
  page.setDefaultTimeout(8000);
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${name}: finished`, false, String(e.message || e).split('\n')[0]); } };
  const st = { downloads: [], mixSearches: [], alerts: 0 };
  const visible = (sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null; }, sel);
  const confirmUp = () => page.evaluate(() => !!document.querySelector('.modal-overlay.open .confirm-ok'));
  const confirmText = () => page.evaluate(() => (document.querySelector('.modal-overlay.open .confirm-ok')?.closest('.modal-overlay')?.textContent || '').replace(/\s+/g, ' ').trim());
  const confirmAnswer = (ok) => page.evaluate((y) => document.querySelector(`.modal-overlay.open .${y ? 'confirm-ok' : 'confirm-cancel'}`).click(), ok);
  const closeModal = async () => { await page.evaluate(() => window.__t.downloads.closeModal()); await wait(300); };
  page.on('dialog', (d) => { st.alerts++; d.dismiss().catch(() => {}); });
  try {
    await page.route('**/api/**', async (r) => {
      const req = r.request(); const u = new URL(req.url()); const p = u.pathname;
      if (p === '/api/library/check') {
        const { items } = JSON.parse(req.postData() || '{"items":[]}');
        return json(r, { results: items.map((it) => OWNED.includes(it.id)) });
      }
      if (p === '/api/download') { st.downloads.push(JSON.parse(req.postData() || '{}')); return json(r, { id: `uxr-${st.downloads.length}`, status: 'queued' }); }
      if (p === '/api/jobs') return json(r, { jobs: [] });
      if (p === '/api/mix/info') return json(r, { detail: "This mix wasn't found on Mixcloud — it may be private or removed." }, 400);
      if (p === '/api/mixes/search') { st.mixSearches.push(u.searchParams.get('q')); return json(r, { results: [], errors: {} }); }
      if (req.method() !== 'GET') return json(r, {});
      if (p.startsWith('/api/player/stream') || p === '/api/player/resolve-source') return json(r, { detail: 'not here' }, 404);
      if (p === '/api/search') {
        const t = u.searchParams.get('type');
        return json(r, { results: t === 'artist' ? [artist] : t === 'album' ? many(6, album) : many(6, track) });
      }
      if (p === '/api/search/all') return json(r, { top: artist, tracks: many(6, track), artists: [], albums: many(6, album), playlists: [], errors: {} });
      if (/^\/api\/artist\/.*\/albums$/.test(p)) return json(r, { name: 'UXR Artist', albums: many(6, album) });
      if (/^\/api\/artist\/.*\/top$/.test(p)) return json(r, { tracks: many(3, track) });
      if (/^\/api\/album\/.*\/tracks$/.test(p)) return json(r, { tracks: many(4, track) });
      if (p.startsWith('/api/discover/tag/')) {
        const pg = Number(u.searchParams.get('page') || 1);
        return json(r, { results: many(20, (i) => ({ ...track(pg * 100 + i), name: `Zouk ${pg}-${i}` })), has_more: pg < 3 });
      }
      return r.continue();
    });
    await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
      const q = new URL(src).search;
      const mods = await Promise.all(['store', 'spotify', 'contextmenu', 'downloads', 'discover', 'router'].map((n) => import(`/static/js/${n}.js${q}`)));
      const [store, spotify, menu, downloads, discover, router] = mods;
      window.__t = { store: store.store, spotify, menu, downloads, discover, router };
      // The Lidarr checks need the method allowed; client-side only, nothing is saved.
      store.store.currentUser = { ...(store.store.currentUser || {}), allowed_methods: ['yt-dlp', 'slskd', 'lidarr'], allowed_formats: ['mp3', 'flac'] };
      try { localStorage.removeItem('ms_search_claude_test'); } catch {}
    });
    await goPage(page, 'search').catch(() => {});

    // ── SEARCH-1: Lidarr ──
    await step('SEARCH-1', async () => {
      await page.evaluate(() => window.__t.downloads.openModal({ type: 'track', id: 't5', name: 'UXR song 5', artist: 'UXR Artist', url: 'https://www.deezer.com/track/95' })); await wait(400);
      const lidTrack = await visible('#methodGroup [data-value="lidarr"]');
      check('SEARCH-1 Lidarr is not offered for a single track', !lidTrack);
      await closeModal();
      await page.evaluate(() => window.__t.downloads.openModal({ type: 'album', id: 'al3', name: 'UXR album 3', artist: 'UXR Artist', url: 'https://www.deezer.com/album/93' })); await wait(400);
      check('SEARCH-1 Lidarr is offered for an album', await visible('#methodGroup [data-value="lidarr"]'));
      await page.click('#methodGroup [data-value="lidarr"]'); await wait(150);
      const hint = await page.evaluate(() => document.querySelector('#modalMethodHint').textContent);
      check('SEARCH-1 the album hint says the whole artist is added', /whole artist/.test(hint) && /every missing album/.test(hint) && !/downloads this/.test(hint), hint);
      const before = st.downloads.length;
      await page.click('#modalDownload'); await wait(400);
      check('SEARCH-1 Download with Lidarr on an album asks first', await confirmUp(), await confirmText());
      await confirmAnswer(false); await wait(400);
      check('SEARCH-1 cancelling sends nothing', st.downloads.length === before, `${st.downloads.length - before} POST`);
      await closeModal();
      const label = await page.evaluate(() => document.querySelector('#newMethLidarr')?.parentElement?.textContent.trim());
      check('SEARCH-1 admin user form calls it Lidarr, not Torrent', label === 'Lidarr', String(label));
    });

    // ── search results: SEARCH-17, SEARCH-9, LIBRARY-10 ──
    await step('row menu', async () => {
      await page.evaluate(() => window.__t.router.searchFor('uxr', 'track'));
      await page.waitForSelector('#searchResults [data-item] .kebab-btn'); await wait(1200);  // library check
      const acts = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#searchResults [data-item]')];
        const pick = (id) => rows.map((r) => JSON.parse(r.dataset.item)).find((it) => it.id === id);
        const labels = (it) => window.__t.menu.buildActionsFor(it, 'track', { inLibrary: !!it.inLibrary }).filter((a) => a.label).map((a) => ({ l: a.label, d: !!a.disabled }));
        return { owned: labels(pick('t0')), not: labels(pick('t1')), notFlag: pick('t1').inLibrary };
      });
      const cutNot = acts.not.find((a) => /^Cut a clip/.test(a.l));
      const cutOwned = acts.owned.find((a) => /^Cut a clip/.test(a.l));
      check('SEARCH-9 a checked not-owned track has Cut a clip disabled with a reason', acts.notFlag === false && cutNot && cutNot.d && /download it first/.test(cutNot.l), JSON.stringify(cutNot));
      check('SEARCH-9 an owned track keeps Cut a clip', cutOwned && !cutOwned.d, JSON.stringify(cutOwned));
      check('LIBRARY-10 an owned track\'s menu has no dead "Already in library" / Download', !acts.owned.some((a) => /Already in library|^Download$/.test(a.l)), acts.owned.map((a) => a.l).join(', '));
      // The real ⋯ path, on the not-owned row.
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('#searchResults [data-item]')].find((r) => JSON.parse(r.dataset.item).id === 't1');
        row.querySelector('.kebab-btn').click();
      });
      await page.waitForSelector('.ctx-menu .ctx-menu-item'); await wait(200);
      await page.evaluate(() => [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].find((b) => b.textContent.trim().endsWith('Download')).click());
      await wait(700);
      const m = await page.evaluate(() => {
        const dl = document.querySelector('#modalDownload');
        return { open: document.querySelector('#downloadModal').classList.contains('open'), active: document.activeElement?.id,
          intent: document.querySelector('#downloadModal').classList.contains('modal-intent-download'),
          dlBg: getComputedStyle(dl).backgroundColor, playBg: getComputedStyle(document.querySelector('#modalPlay')).backgroundColor };
      });
      check('SEARCH-17 ⋯ → Download focuses the Download button', m.open && m.active === 'modalDownload', JSON.stringify(m));
      check('SEARCH-17 Download is the filled button, Play the outlined one', m.intent && m.dlBg !== 'rgba(0, 0, 0, 0)' && m.playBg === 'rgba(0, 0, 0, 0)', `${m.dlBg} / ${m.playBg}`);
      await closeModal();
      await page.evaluate(() => window.__t.downloads.openModal({ type: 'track', id: 't2', name: 'UXR song 2', artist: 'UXR Artist', url: 'https://www.deezer.com/track/92' })); await wait(600);
      const plain = await page.evaluate(() => ({ active: document.activeElement?.id, intent: document.querySelector('#downloadModal').classList.contains('modal-intent-download') }));
      check('SEARCH-17 a plain open still leads with Play', plain.active === 'modalPlay' && !plain.intent, JSON.stringify(plain));
      await closeModal();
    });

    // ── artist page: SEARCH-3, SEARCH-2, SEARCH-13 ──
    await step('artist page', async () => {
      await page.evaluate(() => window.__t.spotify.loadArtistDetail('ar1', 'search', { provider: 'deezer', name: 'UXR Artist' }));
      await page.waitForSelector('#artistAlbums .card .card-dl-btn'); await wait(1200);
      const b = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('#artistAlbums .card')].find((c) => c.dataset.albumIdx === '2').querySelector('.card-dl-btn');
        const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        const probe = document.createElement('i'); probe.style.color = accent; document.body.appendChild(probe);
        const accentRgb = getComputedStyle(probe).color; probe.remove();
        return { bg: getComputedStyle(btn).backgroundColor, accentRgb };
      });
      check('SEARCH-3 the album card download button is not the Play green', b.bg !== b.accentRgb, JSON.stringify(b));
      const before = st.downloads.length;
      await page.evaluate(() => [...document.querySelectorAll('#artistAlbums .card')].find((c) => c.dataset.albumIdx === '2').querySelector('.card-dl-btn').click());
      await wait(1500);
      const m = await page.evaluate(() => ({ open: document.querySelector('#downloadModal').classList.contains('open'), active: document.activeElement?.id, title: document.querySelector('#modalTitle').textContent }));
      check('SEARCH-3 one tap opens the modal and downloads nothing', m.open && st.downloads.length === before, `${JSON.stringify(m)} ${st.downloads.length - before} POST`);
      check('SEARCH-3 the modal opens on its download', m.active === 'modalDownload', m.active);
      await closeModal();

      await page.click('#downloadArtist'); await wait(500);
      const text = await confirmText();
      check('SEARCH-2 Download All asks with the count and the method', (await confirmUp()) && /Download 5 releases\?/.test(text) && /yt-dlp|Soulseek|Lidarr/.test(text) && /already in your library/.test(text), text);
      await confirmAnswer(false); await wait(500);
      check('SEARCH-2 cancel sends nothing', st.downloads.length === before, `${st.downloads.length - before} POST`);
      await page.click('#downloadArtist'); await wait(400);
      await confirmAnswer(true);
      await page.waitForFunction((n) => document.querySelector('#downloadArtist').textContent === 'Download all albums', before); await wait(400);
      const sent = st.downloads.slice(before);
      check('SEARCH-2 OK queues the not-owned releases only, no alert()', sent.length === 5 && !sent.some((d) => /album 0$/.test(d.title)) && st.alerts === 0, `${sent.length} POST, alerts ${st.alerts}`);
      if (await page.evaluate(() => window.__t.store.panelOpen)) { await page.evaluate(() => document.querySelector('#panelClose').click()); await wait(300); }

      // SEARCH-13: album page → its artist
      await page.evaluate(() => [...document.querySelectorAll('#artistAlbums .card')].find((c) => c.dataset.albumIdx === '2').click());
      await page.waitForSelector('#albumDetailArtist .album-artist-link'); await wait(300);
      await page.click('#albumDetailArtist .album-artist-link'); await wait(600);
      check('SEARCH-13 from an album opened on its artist page, the artist name goes back there', (await visible('#artistDetail')) && !(await visible('#albumDetail')));
      await page.evaluate(() => window.__t.router.searchFor('uxr', 'album'));
      await page.waitForSelector('#searchResults .card[data-item]'); await wait(400);
      await page.evaluate(() => document.querySelector('#searchResults .card[data-item]').click());
      await page.waitForSelector('#albumDetailArtist .album-artist-link'); await wait(300);
      await page.focus('#albumDetailArtist .album-artist-link'); await page.keyboard.press('Enter'); await wait(800);
      const onArtist = await page.evaluate(() => ({ artist: document.querySelector('#artistDetail').offsetParent !== null, name: document.querySelector('#artistDetailName').textContent }));
      check('SEARCH-13 the album page\'s artist opens the artist (keyboard too)', onArtist.artist && onArtist.name === 'UXR Artist', JSON.stringify(onArtist));
      await page.goBack(); await wait(700);
      check('SEARCH-13 Back returns to the album', (await visible('#albumDetail')) && !(await visible('#artistDetail')));
    });

    // ── SEARCH-14: an unreadable mix link ──
    await step('SEARCH-14', async () => {
      await page.evaluate(() => window.__t.router.searchFor('', 'all'));
      await page.fill('#searchInput', 'https://www.mixcloud.com/NTSRadio/four-tet-16th-january-2017/');
      await page.waitForSelector('#importBanner [data-mix-act="search"]', { timeout: 6000 });
      const t = await page.evaluate(() => document.querySelector('#importBanner').textContent.replace(/\s+/g, ' ').trim());
      check('SEARCH-14 the banner says it plainly and offers a Mixes search', /wasn't found on Mixcloud/.test(t) && !/\[mixcloud\]/.test(t), t);
      await page.click('#importBanner [data-mix-act="search"]'); await wait(1200);
      const after = await page.evaluate(() => ({ q: document.querySelector('#searchInput').value, type: window.__t.store.searchType }));
      check('SEARCH-14 the button searches Mixes for the slug', after.type === 'mix' && after.q === 'four tet 16th january 2017' && st.mixSearches.includes('four tet 16th january 2017'), JSON.stringify(after) + ' ' + JSON.stringify(st.mixSearches));
      await page.evaluate(() => window.__t.router.searchFor('', 'all'));
    });

    // ── SEARCH-6: Discover filter ──
    await step('SEARCH-6', async () => {
      await goPage(page, 'discover'); await wait(500);
      await page.evaluate(() => window.__t.discover.loadTagResults('zouk', 'track'));
      await page.waitForSelector('#tagResults .card[data-item]'); await wait(800);
      const aria = await page.evaluate(() => document.querySelector('#tagFilter').getAttribute('aria-label'));
      check('SEARCH-6 the filter has a name', !!aria, String(aria));
      await page.evaluate(() => { const f = document.querySelector('#tagFilter'); if (!f.offsetParent) document.querySelector('[aria-controls][aria-expanded="false"][id^=tag]')?.click(); }); await wait(300);   // folded on a phone
      await page.fill('#tagFilter', 'kizomba'); await wait(300);
      const e = await page.evaluate(() => {
        const box = document.querySelector('#tagFilterEmpty');
        return { shown: box.offsetParent !== null, text: box.textContent.replace(/\s+/g, ' ').trim(), btns: [...box.querySelectorAll('button')].map((b) => b.textContent.trim()) };
      });
      check('SEARCH-6 an empty filter says what was checked', e.shown && /No loaded results match “kizomba” \(20 checked\)/.test(e.text), e.text);
      check('SEARCH-6 it offers Load more and Clear filter', e.btns.includes('Load more') && e.btns.includes('Clear filter'), e.btns.join(', '));
      await page.evaluate(() => [...document.querySelectorAll('#tagFilterEmpty button')].find((b) => b.textContent.trim() === 'Load more').click());
      await page.waitForFunction(() => document.querySelectorAll('#tagResults .card[data-item]').length >= 40); await wait(500);
      const n = await page.evaluate(() => document.querySelector('#tagFilterEmpty').textContent);
      check('SEARCH-6 Load more fetches the next page and re-counts', /\(40 checked\)/.test(n), n.replace(/\s+/g, ' ').trim());
      await page.evaluate(() => [...document.querySelectorAll('#tagFilterEmpty button')].find((b) => b.textContent.trim() === 'Clear filter').click()); await wait(300);
      const c = await page.evaluate(() => ({ v: document.querySelector('#tagFilter').value, hidden: document.querySelector('#tagFilterEmpty').offsetParent === null,
        shown: [...document.querySelectorAll('#tagResults .card[data-item]')].filter((x) => x.style.display !== 'none').length }));
      check('SEARCH-6 Clear filter brings the rows back', c.v === '' && c.hidden && c.shown >= 40, JSON.stringify(c));
    });

    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
    await page.evaluate(() => { try { localStorage.removeItem('ms_search_claude_test'); } catch {} }).catch(() => {});
    await s.browser.close();
  }
}

for (const vp of viewports) {
  const t = Date.now();
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e && e.message).split('\n')[0]); }
  console.log(`   ${((Date.now() - t) / 1000).toFixed(0)} s`);
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
