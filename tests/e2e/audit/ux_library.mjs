// Library: an open playlist (reloads, first screen on a phone, selection, tempo filter,
// hero buttons, missing covers), the ⋯ menu on a short screen, the tabs, Spotify's outage.
//
//   node tests/e2e/audit/ux_library.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_library.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device e2e-ux-library. Every playlist here lives in this script:
// all /api/library/playlist* calls (writes included) are answered by page.route, so
// nothing reaches the server. MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath, URL as WebURL } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const BIG = 'zz-ux-library-mock', OTHER = 'zz-ux-other';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 60 tracks; every fifth has no BPM, the others 62–101, so "Fast 110+" matches nothing.
async function fakePlaylists(page) {
  const tracks = Array.from({ length: 60 }, (_, i) => ({ id: `mk${i}`, name: `UX track ${i}`, artist: `UX artist ${i % 7}`, album: 'UX', duration_ms: 200000, image: '', type: 'track' }));
  const other = Array.from({ length: 10 }, (_, i) => ({ ...tracks[i], id: `ot${i}`, name: `Other track ${i}` }));
  const st = { name: BIG, description: '', tracks, bpmDelay: 0, scanDelay: 0 };
  const head = () => ({ id: 'mock1', name: st.name, songCount: st.tracks.length, duration: 12000, image: '', own: true });
  const handler = (r) => {
    const q = r.request(); const u = new WebURL(q.url()).pathname; const m = q.method();
    if (m === 'GET' && u.endsWith('/playlists')) return r.fulfill({ json: { playlists: [head(), { id: 'mock2', name: OTHER, songCount: 10, duration: 0, image: '', own: true }] } });
    if (m === 'GET' && u.endsWith('/mock2')) return r.fulfill({ json: { id: 'mock2', name: OTHER, tracks: other, own: true } });
    if (m === 'GET') return r.fulfill({ json: { ...head(), description: st.description, tracks: u.includes('mock1') ? st.tracks : [] } });
    let b = {}; try { b = q.postDataJSON() || {}; } catch {}
    if (u.endsWith('/remove-by-name')) st.tracks = st.tracks.filter((_, i) => i !== b.index);
    if (u.endsWith('/details')) { st.name = b.name; st.description = b.description || ''; }
    return r.fulfill({ json: { status: 'ok' } });
  };
  await page.route('**/api/library/playlist*/**', handler);
  await page.route('**/api/library/playlist*', handler);
  await page.route('**/api/library/track/**', (r) => r.fulfill({ status: 500, json: { detail: 'off' } }));
  await page.route('**/api/bpm/playlist/**', async (r) => {
    if (!r.request().url().includes('mock1')) return r.fulfill({ json: { tracks: other.map((t) => ({ name: t.name, artist: t.artist, bpm: 70, confidence: 0.9, energy: 0.5, feature_version: 5 })) } });
    await sleep(st.bpmDelay);
    return r.fulfill({ json: { tracks: tracks.filter((_, i) => i % 5).map((t, i) => ({ name: t.name, artist: t.artist, bpm: 62 + i % 40, confidence: 0.9, energy: (i % 10) / 10, feature_version: 5 })) } }).catch(() => {});
  });
  await page.route('**/api/bpm/track**', async (r) => { await sleep(st.scanDelay); return r.fulfill({ json: { owned: false } }).catch(() => {}); });
  // Two albums; the second one's BPM lookup is held back by st.lookupDelay.
  await page.route('**/api/album/**', (r) => { const id = /album\/(\w+)/.exec(r.request().url())[1]; return r.fulfill({ json: { tracks: other.map((t) => ({ ...t, id: id + t.id, name: `${id} ${t.name}` })) } }); });
  await page.route('**/api/bpm/lookup-by-name', async (r) => { const b = r.request().postDataJSON(); await sleep(st.lookupDelay || 0); return r.fulfill({ json: { tracks: b.tracks.map((t) => ({ ...t, bpm: 80, confidence: 0.9, energy: 0.5, feature_version: 5 })) } }).catch(() => {}); });
  await page.route('**/api/spotify/**', (r) => { st.spotify = (st.spotify || 0) + 1; return r.fulfill({ status: 500, json: { detail: 'x' } }); });
  await page.route('**/api/player/queue', (r) => (r.request().method() === 'PUT' ? r.fulfill({ json: { status: 'ok' } }) : r.continue()));
  return st;
}

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: 'ux-library', worktree });
  const { page } = s;
  const phone = vp === 'phone', touch = vp !== 'desktop';
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxlib-${vp}-${n}.png` }); };
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.offsetParent !== null; }, q);
  const js = (q) => page.evaluate((x) => document.querySelector(x)?.click(), q);
  const size = (q) => page.evaluate((x) => { const e = [...document.querySelectorAll(x)].find((n) => n.offsetParent !== null); if (!e) return null; const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }, q);
  const layer = () => page.evaluate(() => history.state && history.state.layer);
  const openList = async () => { if (!(await vis('#libraryList'))) { await js('#backToLibrary'); await wait(400); } };
  const openBig = async () => {
    await openList();
    await page.evaluate((n) => [...document.querySelectorAll('#libraryGrid .coll-row')].find((r) => r.textContent.includes(n)).click(), BIG);
    await page.waitForSelector('#libraryTracks .song-row .energy-badge', { state: 'attached', timeout: 15000 });
    await wait(200);
  };
  const tools = async () => { if (phone && await vis('#libToolsBtn') && !(await vis('#libraryDetail .bpm-filter'))) await js('#libToolsBtn'); };
  const preset = (min) => js(`#libraryDetail .bpm-preset[data-min="${min}"]:not([data-max="999"])`);
  const allTempo = () => js('#libraryDetail .bpm-preset[data-max="999"]');
  const shown = () => page.evaluate(() => [...document.querySelectorAll('#libraryTracks .song-row')].filter((r) => r.offsetParent).map((r) => r.querySelector('.song-title').textContent));

  try {
    const st = await fakePlaylists(page);
    await goPage(page, 'library');
    await page.waitForSelector('#libraryGrid .coll-row', { timeout: 20000 });
    await shot('list');

    // ── list: keyboard, names, sizes ──
    const cur = await page.evaluate(() => [...document.querySelectorAll('#libraryTabs [aria-current="page"]')].map((t) => t.dataset.libTab).join());
    check('the active tab says so', cur === 'downloaded', cur);
    const tile = await page.evaluate(() => { const i = document.querySelector('#likedSongsTile .coll-info'); i.focus(); return document.activeElement === i && i.getAttribute('role'); });
    if (tile) await page.keyboard.press('Enter');
    await wait(500);
    check('Liked Songs opens from the keyboard', tile === 'button' && await vis('#likedSongsDetail'), String(tile));
    if (!(await vis('#likedSongsDetail'))) { await js('#likedSongsTile'); await wait(500); }
    await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(500);
    check('the active tab leads from Liked Songs to the list', await vis('#libraryList') && (await layer()) !== 'likedSongs');
    if (!(await vis('#libraryList'))) { await js('#backToLibraryFromLiked'); await wait(500); }
    const label = await page.evaluate(() => document.querySelector('#libraryGrid .kebab-btn').getAttribute('aria-label'));
    check('the ⋯ names its playlist', label === `More actions for ${BIG}`, String(label));
    if (touch) {
      const a = await size('#importPlaylistBtn'), k = await size('#libraryGrid .kebab-btn');
      check('list buttons are 40 px to a finger', a.h >= 40 && k.h >= 40 && k.w >= 40, JSON.stringify({ a, k }));
    }

    // ── the hero and the first screen ──
    await page.evaluate(() => document.body.classList.add('player-active'));
    if (phone) {
      const full = page.viewportSize();
      await openList(); await page.setViewportSize({ width: 360, height: 740 }); await wait(200);
      const h = await page.evaluate(() => {
        const t = document.querySelector('#libraryList .page-title'), b = document.querySelector('#newLibPlaylist');
        const r = document.createRange(); r.selectNodeContents(t);
        return { lines: new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size, text: Math.round(r.getBoundingClientRect().right),
          first: Math.round(document.querySelector('#importPlaylistBtn').getBoundingClientRect().left), end: Math.round(b.getBoundingClientRect().right), page: document.documentElement.scrollWidth };
      });
      check('the page heading stays on one line beside its buttons at 360 px', h.lines === 1 && h.text < h.first && h.end <= 360 && h.page <= 361, JSON.stringify(h));
      await shot('list-360'); await page.setViewportSize(full);
    }
    await openBig(); await tools();
    const range = await page.evaluate(() => [...document.querySelectorAll('#libraryDetail .bpm-range-input')].map((i) => {
      const cs = getComputedStyle(i), g = document.createElement('canvas').getContext('2d'); g.font = `${cs.fontSize} ${cs.fontFamily}`;
      return { need: Math.ceil(g.measureText(i.placeholder).width), room: Math.floor(i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 15) };   // 15: the spin buttons
    }));
    check('Min and Max fit their tempo fields', range.length === 2 && range.every((r) => r.need <= r.room), JSON.stringify(range));
    await shot('range');
    if (phone && await vis('#libToolsBtn')) await js('#libToolsBtn');
    await shot('detail');
    if (phone) {
      const rows = () => page.evaluate(() => { const top = document.querySelector('.bottom-nav').getBoundingClientRect().top; return [...document.querySelectorAll('#libraryTracks .song-row')].filter((r) => { const b = r.getBoundingClientRect(); return b.top >= 0 && b.bottom <= top; }).length; });
      const n = await rows();
      check('several tracks fit on the first screen', n >= 4, `${n} rows at 390x844`);
      await page.setViewportSize({ width: 360, height: 640 }); await wait(300);
      const n2 = await rows();
      check('… and at least one on a small phone', n2 >= 1, `${n2} rows at 360x640`);
      await shot('detail-360');
    }
    const hero = await page.evaluate(() => {
      const bs = [...document.querySelectorAll('#libHeroActions .btn-download')].map((b) => b.getBoundingClientRect());
      return { h: bs.map((r) => Math.round(r.height)), rows: new Set(bs.map((r) => Math.round(r.top))).size, over: document.documentElement.scrollWidth - innerWidth,
        emoji: ['#shuffleLibPlaylist', '#shuffleLikedSongs', '#shufflePlaylist'].filter((q) => /\u{1F500}/u.test(document.querySelector(q).textContent)).length,
        name: document.querySelector('#shuffleLibPlaylist').getAttribute('aria-label') || document.querySelector('#shuffleLibPlaylist').textContent.trim() };
    });
    check('Shuffle has the line icon and a name', hero.emoji === 0 && hero.name === 'Shuffle', JSON.stringify(hero));
    if (phone) {
      check('the hero buttons keep one line and one height', hero.rows === 1 && Math.max(...hero.h) - Math.min(...hero.h) <= 2 && hero.over <= 0, JSON.stringify(hero));
      await page.setViewportSize({ width: 390, height: 844 });
      check('no Select all where single tracks cannot be ticked', !(await vis('#libBulkToggle')));
      const before = await vis('#libraryDetail .bpm-filter') || await vis('#libraryDetail .energy-sort');
      await js('#libToolsBtn'); await wait(200);
      check('Filter & order folds the two bars away and opens them', !before && await vis('#libraryDetail .bpm-filter') && await vis('#libraryDetail .energy-sort'));
      await shot('tools-open');
      await js('#libraryDetail .es-btn[data-mode="asc"]'); await js('#libToolsBtn'); await wait(200);
      const lit = await page.evaluate(() => { const b = document.querySelector('#libToolsBtn'); return !!b && b.classList.contains('active') && !document.querySelector('#libraryDetail').classList.contains('tools-open'); });
      check('a folded order leaves the button lit', lit);
      await js('#libraryDetail .es-btn[data-mode="playlist"]');
      check('… and playlist order puts it out', await page.evaluate(() => { const b = document.querySelector('#libToolsBtn'); return !!b && !b.classList.contains('active'); }));
    }
    const art = await page.evaluate(() => { const v = (q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null && /\u266b/.test(e.textContent); }; return { row: v('#libraryTracks .song-row .song-thumb'), hero: v('#libraryDetail .playlist-hero img + .playlist-hero-img') }; });
    check('a missing cover is a ♫ tile, in rows and in the hero', art.row && art.hero, JSON.stringify(art));

    // ── sizes ──
    await tools();
    if (touch) {
      const z = {};
      for (const q of ['.bpm-preset', '.bpm-range-input', '.es-btn[data-mode]', '.bpm-lowconf-label', '.song-row .kebab-btn', ...(phone ? [] : ['.lib-track-remove', '.card-drag-handle', '.lib-select-all'])]) z[q] = ((await size(`#libraryDetail ${q}`)) || {}).h;
      check('playlist controls are 40 px to a finger', Object.values(z).every((h) => h >= 40), JSON.stringify(z));
    }

    if (touch) {
      const play = await page.evaluate(() => {
        const row = document.querySelector('#libraryTracks .song-row'); row.scrollIntoView({ block: 'center' });
        const b = row.querySelector('.card-play-btn'), r = b.getBoundingClientRect(), o = row.getBoundingClientRect();
        return { off: Math.round(r.top + r.height / 2 - o.top - o.height / 2), edge: document.elementFromPoint(r.left + r.width / 2, r.top - 3) === b };
      });
      check('the play button sits in its row and takes a tap beside it', Math.abs(play.off) <= 1 && play.edge, JSON.stringify(play));
    }

    // ── tempo filter ──
    await preset(90); await wait(150);
    const mid = await shown(); const midTxt = await page.evaluate(() => document.querySelector('#bpmCoverage').textContent);
    const unknown = mid.filter((t) => Number(t.split(' ').pop()) % 5 === 0).length;
    check('a tempo filter hides tracks without BPM', mid.length > 0 && unknown === 0, `${mid.length} shown, ${unknown} without BPM`);
    check('… and says how many are left', midTxt === `Showing ${mid.length} of 60 · 12 without BPM hidden`, midTxt);
    await shot('filter');
    await preset(110); await wait(150);
    const none = await page.evaluate(() => [...document.querySelectorAll('#libraryDetail .empty-state')].filter((e) => e.offsetParent).map((e) => e.textContent.trim()).join());
    check('an empty result says so', none === 'No tracks in this tempo range' && (await shown()).length === 0, `"${none}", ${(await shown()).length} rows`);
    await shot('filter-empty');
    await js('#bpmPlayFiltered'); await wait(300);
    const toast = await page.evaluate(() => document.querySelector('#toastMsg')?.textContent || '');
    check('Play filtered offers to analyse the hidden tracks', /^12 tracks not analyzed/.test(toast) && /Analyze/.test(toast), toast);
    await allTempo(); await wait(150);
    check('All brings every row back', (await shown()).length === 60 && !(await vis('#libraryDetail .bpm-empty')));

    // ── selection ──
    if (!phone) {
      const picked = () => page.evaluate(() => ({ n: document.querySelector('#libBulkCount').textContent, hidden: [...document.querySelectorAll('#libraryTracks .lib-bulk-cb:checked')].filter((c) => !c.offsetParent).length }));
      await js('#libBulkToggle'); await preset(90); await wait(150);
      const left = await picked(), seen = (await shown()).length;
      check('a filter takes the rows it hides out of the selection', left.hidden === 0 && left.n === `${seen} selected`, JSON.stringify({ ...left, seen }));
      await page.evaluate(() => {
        [...document.querySelectorAll('#libraryTracks .lib-bulk-cb:checked')].forEach((c) => c.click());
        const rows = [...document.querySelectorAll('#libraryTracks .song-row')].filter((r) => r.offsetParent);
        for (const [r, shiftKey] of [[rows[0], false], [rows[rows.length - 1], true]]) r.querySelector('.song-title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: !shiftKey, shiftKey }));
      });
      const range = await picked();
      check('… and Shift+click does not bring them in', range.hidden === 0 && range.n === `${seen} selected`, JSON.stringify(range));
      await page.evaluate(() => [...document.querySelectorAll('#libraryTracks .lib-bulk-cb:checked')].forEach((c) => c.click()));
      await allTempo(); await wait(150);
      await page.evaluate(() => [...document.querySelectorAll('#libraryTracks .lib-bulk-cb')].slice(0, 2).forEach((c) => c.click()));
      await page.evaluate(() => document.querySelector('#libraryTracks .song-row .kebab-btn').click()); await wait(200);
      const sel = await page.evaluate(() => ({ title: document.querySelector('.ctx-menu-title')?.textContent, count: document.querySelector('#libBulkCount').textContent }));
      check('the ⋯ of a selected row opens the menu for the selection', sel.title === '2 tracks selected' && sel.count === '2 selected', JSON.stringify(sel));
      await shot('multi-menu');
      await page.keyboard.press('Escape');
      await page.evaluate(() => [...document.querySelectorAll('#libraryTracks .lib-bulk-cb:checked')].forEach((c) => c.click()));
    }

    // ── the ⋯ menu on a short screen ──
    const full = page.viewportSize();
    await page.setViewportSize(phone ? { width: 360, height: 640 } : { width: full.width, height: 420 }); await wait(300);
    await page.evaluate(() => { document.documentElement.scrollTop = 0; }); await wait(300);   // its scroll event would close the menu
    await js('#libraryTracks .song-row .kebab-btn'); await wait(400);
    const menu = await page.evaluate(() => {
      const m = document.querySelector('.ctx-menu'); const r = m.getBoundingClientRect();
      const out = { top: Math.round(r.top), bottom: Math.round(r.bottom), right: Math.round(r.right), vh: innerHeight, vw: innerWidth };
      const item = m.querySelector('.ctx-menu-item');
      item.dispatchEvent(new Event('touchmove', { bubbles: true }));
      out.stays = !!document.querySelector('.ctx-menu');
      return out;
    });
    check('the menu fits the screen', menu.top >= 0 && menu.bottom <= menu.vh && menu.right <= menu.vw, JSON.stringify(menu));
    check('moving a finger inside it does not close it', menu.stays);
    const last = await page.evaluate(async () => {
      const m = document.querySelector('.ctx-menu'); if (!m) return 'menu gone';
      m.scrollTop = 1e4; await new Promise((r) => setTimeout(r, 150));
      if (!document.querySelector('.ctx-menu')) return 'closed by its own scroll';
      const l = m.querySelector('.ctx-menu-item:last-child'); const r = l.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.bottom - 3)?.closest('.ctx-menu-item') === l ? 'ok' : 'out of reach';
    });
    check('its last item can be reached', last === 'ok', last);
    await shot('menu');
    await page.evaluate(() => { document.dispatchEvent(new Event('scroll')); });
    check('scrolling the page still closes it', !(await vis('.ctx-menu')) && await page.evaluate(() => !document.querySelector('.ctx-menu')));
    await page.setViewportSize(full); await wait(200);

    // ── late answers for a playlist already left ──
    const openOther = async () => {
      await js('#backToLibrary'); await wait(400);
      await page.evaluate((n) => [...document.querySelectorAll('#libraryGrid .coll-row')].find((r) => r.textContent.includes(n)).click(), OTHER);
      await wait(700);
    };
    const otherRows = async () => { const n = (await shown()).length; return { n, empty: await vis('#libraryDetail .bpm-empty'), name: await page.evaluate(() => document.querySelector('#libDetailName').textContent) }; };
    const whole = (o) => o.n === 10 && !o.empty && o.name === OTHER;
    await openBig(); st.scanDelay = 900;
    await preset(90); await js('#bpmScanBtn'); await wait(100);
    await openOther();
    const during = await otherRows();
    await page.waitForFunction(() => /^Analyzed/.test(document.querySelector('#toastMsg')?.textContent || ''), null, { timeout: 20000 });
    const ended = await otherRows();
    check('a scan that ends after its playlist was left hides nothing in the next one', whole(during) && whole(ended), JSON.stringify({ during, ended }));
    st.scanDelay = 0; await openList(); st.bpmDelay = 2500;
    await page.evaluate((n) => [...document.querySelectorAll('#libraryGrid .coll-row')].find((r) => r.textContent.includes(n)).click(), BIG); await wait(500);
    await preset(110); await openOther(); await wait(2500);
    const slow = await otherRows();
    check('… nor does a slow BPM answer', whole(slow), JSON.stringify(slow));
    st.bpmDelay = 0; await openList();

    // ── the next album starts without the last one's filter ──
    const album = (id) => page.evaluate(async (x) => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /js\/spotify\.js/.test(n));
      (await import(src)).loadAlbumDetail({ id: x, name: x, artist: 'zz' }, 'search');
    }, id);
    const albumState = () => page.evaluate(() => ({ rows: [...document.querySelectorAll('#albumTracks .song-row')].filter((r) => r.offsetParent).length, empty: !!document.querySelector('#albumDetail .bpm-empty'), bar: !!document.querySelector('#albumDetail .bpm-filter') }));
    await goPage(page, 'search'); await album('one'); await wait(1200);
    await js('#albumDetail .bpm-preset[data-min="110"]'); await wait(150);
    const first = await albumState();
    st.lookupDelay = 2000; await page.goBack(); await wait(400);
    await album('two'); await wait(1000);
    const next = await albumState(); await shot('album-next');
    await wait(1800);
    const settled = await albumState();
    check('the next album does not show the last one\'s "no tracks"', first.empty && first.rows === 0 && next.rows === 10 && !next.empty && !next.bar && settled.bar && settled.rows === 10, JSON.stringify({ first, next, settled }));
    await page.goBack(); await wait(400); await goPage(page, 'library'); await openList();
    await openBig();

    // ── writes keep the playlist open, with one history entry ──
    await js('#libraryTracks .song-row .lib-track-remove'); await wait(300);
    await js('.confirm-ok'); await wait(1500);
    const now = await page.evaluate(() => ({ n: document.querySelectorAll('#libraryTracks .song-row').length }));
    await page.goBack(); await wait(600);
    const after = { list: await vis('#libraryList'), layer: await layer(), rows: now.n };
    check('after a removal one Back leaves nothing behind', after.list && after.layer !== 'libraryDetail' && now.n === 59, JSON.stringify(after));
    for (let i = 0; i < 3 && (await layer()) === 'libraryDetail'; i++) { await page.goBack(); await wait(300); }
    await openBig();
    await js('#libHeroActions .kebab-btn'); await wait(200);
    await page.evaluate(() => [...document.querySelectorAll('.ctx-menu-item')].find((b) => /Edit details/.test(b.textContent)).click()); await wait(300);
    await page.evaluate(() => { const i = document.querySelector('.modal-overlay.open input'); i.value = 'zz-ux-renamed'; i.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.evaluate(() => [...document.querySelectorAll('.modal-overlay.open button')].find((b) => /Save/.test(b.textContent)).click()); await wait(1500);
    check('Edit details leaves the playlist open', await vis('#libraryDetail') && !(await vis('#libraryList')) && await page.evaluate(() => document.querySelector('#libDetailName').textContent) === 'zz-ux-renamed', st.name);
    if (!(await vis('#libraryDetail'))) await openBig().catch(() => {});
    await page.goBack(); await wait(1300);
    check('the list shows the new name', await page.evaluate(() => /zz-ux-renamed/.test(document.querySelector('#libraryGrid').textContent)));
    st.name = BIG;
    for (let i = 0; i < 4 && (await layer()) === 'libraryDetail'; i++) { await page.goBack(); await wait(300); }
    if (!(await vis('#pageLibrary'))) await goPage(page, 'library');

    // ── the tabs ──
    await page.evaluate(() => document.querySelector('#libraryGrid .coll-row').click()); await wait(700);
    await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(500);
    check('the active tab leads back to the list', await vis('#libraryList') && (await layer()) !== 'libraryDetail');
    if (!(await vis('#libraryList'))) { await js('#backToLibrary'); await wait(400); }
    await page.evaluate(() => document.querySelector('#libraryGrid .coll-row').click()); await wait(700);
    await js('#libraryTabs [data-lib-tab="podcasts"]'); await wait(600);
    check('another tab takes the playlist\'s history entry along', await vis('#pagePodcasts') && (await layer()) !== 'libraryDetail', String(await layer()));

    // ── Spotify does not answer ──
    // While the server reports an outage the tab is hidden on purpose; pin "available" so the tab's
    // own error state can be tested at any time.
    await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /js\/store\.js/.test(n));
      (await import(src)).store.spotifyStatus = { available: true };
    });
    await page.evaluate(() => { document.querySelector('#libraryTabs [data-lib-tab="spotify"]').style.display = ''; document.querySelector('#libraryTabs [data-lib-tab="spotify"]').click(); }); await wait(1200);
    const sp = await page.evaluate(() => { const g = document.querySelector('#playlistsGrid'); const e = g.querySelector('.empty-state'); return e && { wide: e.getBoundingClientRect().width / g.getBoundingClientRect().width, text: e.textContent.replace(/\s+/g, ' ').trim(), btn: [...e.querySelectorAll('button')].map((b) => b.textContent).join() }; });
    check('an unreachable Spotify explains itself across the page', !!sp && sp.wide > 0.95 && /not available/.test(sp.text) && sp.btn === 'Import playlist,Try again', JSON.stringify(sp));
    await shot('spotify');
    const asked = st.spotify;
    await js('#playlistsGrid [data-act="retry"]'); await wait(500);
    check('Try again asks again', st.spotify > asked, `${asked} -> ${st.spotify}`);
    await js('#playlistsGrid [data-act="import"]'); await wait(700);
    check('Import playlist opens the import', await page.evaluate(() => [...document.querySelectorAll('.modal-overlay.open')].some((m) => /import/i.test(m.textContent))));

    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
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
