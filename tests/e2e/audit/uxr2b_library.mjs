// UX review 2026-12-29, Library package (wave 2B): one check per finding.
//
//   flock /tmp/ms-browser.lock node tests/e2e/audit/uxr2b_library.mjs --tree [phone|tablet|desktop]
//
// Account claude_test, device e2e-uxr2b-library-<vp>. Playlists, likes, BPM, Spotify, the
// saved queue and every stream are faked by page.route: nothing is written or played.
import path from 'node:path';
import { fileURLToPath, URL as WebURL } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const A = 'zz-uxr2b-library-a', E = 'zz-uxr2b-library-empty';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : '  — ' + detail}`);
};

async function fake(page) {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, name: `UXR2 ${p} ${i}`, artist: 'UXR2 artist', album: 'UXR2', duration_ms: 200000, image: '', type: 'track' }));
  const st = { lists: { mA: mk('a', 6), mE: [] }, likes: mk('l', 4), listFails: false, noManager: false, writes: [] };
  const names = { mA: A, mE: E };
  // Energy falls with the index, so "Calm first" is the playlist upside down.
  const bpm = (t) => { const i = Number(/(\d+)$/.exec(t.name)[1]); return { name: t.name, artist: t.artist, bpm: 70 + i * 8, tempo_feel: null, confidence: 0.9, energy: 0.9 - i * 0.15, feature_version: 5 }; };
  const head = (id) => ({ id, name: names[id], songCount: st.lists[id].length, duration: 1200, image: '', own: true });
  const lib = (r) => {
    const q = r.request(), u = new WebURL(q.url()).pathname;
    if (q.method() !== 'GET') { st.writes.push(`${q.method()} ${u}`); return r.fulfill({ json: { status: 'ok', id: 'tmp' } }); }
    if (u.endsWith('/playlists')) return st.listFails ? r.fulfill({ status: 502, json: { detail: 'Bad Gateway' } }) : r.fulfill({ json: { playlists: Object.keys(names).map(head) } });
    const id = Object.keys(names).find((k) => u.endsWith('/' + k));
    return id ? r.fulfill({ json: { ...head(id), description: '', tracks: st.lists[id] } }) : r.fulfill({ status: 404, json: { detail: 'none' } });
  };
  await page.route('**/api/library/playlist*/**', lib);
  await page.route('**/api/library/playlist*', lib);
  await page.route('**/api/library/likes*', (r) => r.fulfill({ json: { tracks: st.likes, likes: st.likes } }));
  await page.route('**/api/bpm/playlist/**', (r) => r.fulfill({ json: { tracks: st.lists.mA.map(bpm) } }));
  await page.route('**/api/bpm/lookup-by-name', (r) => r.fulfill({ json: { tracks: (r.request().postDataJSON().tracks || []).filter((t) => /UXR2/.test(t.name)).map(bpm) } }));
  await page.route('**/api/bpm/track**', (r) => r.fulfill({ json: { owned: false } }));
  await page.route('**/api/spotify/**', (r) => r.fulfill({ status: 409, json: { detail: 'revoked' } }));
  await page.route('**/api/download*', (r) => r.fulfill({ status: 403, json: { detail: 'no downloads in this test' } }));
  await page.route('**/api/player/queue*', (r) => (r.request().method() === 'PUT' ? r.fulfill({ json: { status: 'ok' } }) : r.fulfill({ json: { queue: [], current_index: 0 } })));
  await page.route('**/api/player/stream*', (r) => r.fulfill({ status: 404, json: { detail: 'no audio in this test' } }));
  await page.route('**/js/plmanager.js*', (r) => (st.noManager ? r.abort() : r.fallback()));
  return st;
}

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr2b-library-${vp}`, worktree });
  const { page } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const js = (q) => page.evaluate((x) => document.querySelector(x)?.click(), q);
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.offsetParent !== null; }, q);
  const queue = () => page.evaluate(async () => {
    const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /js\/store\.js/.test(n));
    const { store } = await import(src);
    return { names: (store.playerQueue || []).map((t) => t.name), mode: store.playlistMode && store.playlistMode.id };
  });
  const until = async (ok) => { let q; for (let i = 0; i < 20; i++) { q = await queue(); if (ok(q)) break; await wait(250); } return q; };
  const openPl = async (n) => {
    if (!(await vis('#libraryList'))) { await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(500); }
    await page.evaluate((x) => [...document.querySelectorAll('#libraryGrid .coll-row')].find((r) => r.textContent.includes(x)).click(), n);
    await wait(1200);
  };
  const menu = async (q) => {
    await js(q); await wait(300);
    const t = await page.evaluate(() => [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    await page.keyboard.press('Escape'); await wait(250);
    return t;
  };

  try {
    const st = await fake(page);
    await page.evaluate(async () => {   // the likes were read at sign-in, before the fakes
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /js\/likes\.js/.test(n));
      await (await import(src)).loadLikes(true);
    });
    st.listFails = true;
    await goPage(page, 'library');

    // ── SHELL-9: the list failed ──
    await page.waitForSelector('#libraryGrid [data-act="retry"]', { timeout: 15000 }).catch(() => {});
    const err = await page.evaluate(() => document.querySelector('#libraryGrid')?.textContent.replace(/\s+/g, ' ').trim());
    st.listFails = false;
    await js('#libraryGrid [data-act="retry"]');
    await page.waitForSelector('#libraryGrid .coll-row', { timeout: 10000 }).catch(() => {});
    check('SHELL-9 a failed list says why, and Try again loads it', /Couldn't load your playlists/.test(err) && await vis('#libraryGrid .coll-row'), err);

    // ── LIBRARY-16: ▶ on the rows ──
    const row = await page.evaluate((e) => {
      const rows = [...document.querySelectorAll('#libraryGrid .coll-row')];
      const b = rows[0].querySelector('.coll-play-btn'), r = b && b.getBoundingClientRect();
      const empty = rows.find((x) => x.textContent.includes(e));
      return { w: r && r.width, h: r && r.height, op: b && getComputedStyle(b).opacity, label: b && b.getAttribute('aria-label'), empty: !!empty.querySelector('.coll-play-btn'), over: document.documentElement.scrollWidth - innerWidth };
    }, E);
    check('LIBRARY-16 ▶ is 40 px, named, always shown on touch, absent on an empty playlist', row.w === 40 && row.h === 40 && row.label === `Play ${A}` && !row.empty && (vp === 'desktop' ? row.op === '0' : row.op === '1') && row.over <= 0, JSON.stringify(row));
    await js('#libraryGrid .coll-row .coll-play-btn');
    let q = await until((x) => x.names.length === 6);
    check('LIBRARY-16 ▶ plays the playlist without opening it', q.names.length === 6 && q.mode === 'mA' && await vis('#libraryList'), JSON.stringify(q));
    await js('#likedSongsTile .coll-play-btn');
    q = await until((x) => x.names.length === 4);
    check('LIBRARY-16 ▶ on Liked Songs plays them', q.names.length === 4 && /UXR2 l/.test(q.names[0]) && q.mode !== 'mA' && await vis('#libraryList'), JSON.stringify(q));

    // ── LIBRARY-9: one menu ──
    const listMenu = await menu('#libraryGrid .coll-row .kebab-btn');
    await openPl(A);
    const heroMenu = await menu('#libHeroActions .kebab-btn');
    check('LIBRARY-9 the hero menu is the list menu without Play all / Add all', listMenu.length === 8 && JSON.stringify(heroMenu) === JSON.stringify(listMenu.slice(2)), JSON.stringify({ listMenu, heroMenu }));

    // ── LIBRARY-7: the order shown ──
    await js('#libraryDetail .es-btn[data-mode="asc"]'); await wait(300);
    const pos = await page.evaluate(() => [...document.querySelectorAll('#libraryTracks .card')].map((c) => ({ id: JSON.parse(c.dataset.item).id, order: Number(c.style.order), t: c.querySelector('.es-pos')?.textContent, b: c.querySelector('.card-play-btn')?.getAttribute('aria-label') })));
    check('LIBRARY-7 rows name their shown place; the DOM stays in playlist order', pos.every((p, i) => p.id === `a${i}` && p.order === 5 - i && p.t.startsWith(`${p.order + 1} of 6, calm first`) && p.b.includes(`${p.order + 1} of 6`)), JSON.stringify(pos.slice(0, 2)));

    // ── LIBRARY-6: the selection bar ──
    if (vp !== 'phone') {
      const pick = () => page.evaluate(() => { const c = [...document.querySelectorAll('#libraryTracks .lib-bulk-cb')]; for (const i of [0, 2]) if (!c[i].checked) c[i].click(); });
      await pick(); await wait(200);
      const fits = await page.evaluate(() => { const b = document.querySelector('#libBulkActions'); return b.scrollWidth <= b.clientWidth + 1; });
      await js('#libBulkQueue');
      q = await until((x) => x.names.length === 6);
      check('LIBRARY-6 Add to queue appends the selection as shown', fits && q.names.slice(4).join() === 'UXR2 a 2,UXR2 a 0', JSON.stringify(q));
      await js('#libBulkPlay');
      q = await until((x) => x.names.length === 2);
      check('LIBRARY-6 Play plays the selection as shown, not bound to the playlist', q.names.join() === 'UXR2 a 2,UXR2 a 0' && q.mode !== 'mA', JSON.stringify(q));
      await js('#libBulkClear'); await wait(200);
      check('LIBRARY-6 × clears the selection and hides the bar', !(await vis('#libBulkActions')) && !(await page.evaluate(() => document.querySelector('#libraryTracks .lib-bulk-cb:checked'))));
    }
    await js('#libraryDetail .es-btn[data-mode="playlist"]'); await wait(200);
    check('LIBRARY-7 playlist order takes the marks away', !(await page.evaluate(() => document.querySelector('#libraryTracks .es-pos'))));

    // ── LIBRARY-11: Liked Songs ──
    await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(500);
    await js('#likedSongsTile');
    await page.waitForSelector('#likedSongsTracks .bpm-badge', { state: 'attached', timeout: 10000 }).catch(() => {});
    const liked = await page.evaluate(() => ({
      badges: document.querySelectorAll('#likedSongsTracks .bpm-badge').length, energy: document.querySelectorAll('#likedSongsTracks .energy-badge').length,
      filter: !!document.querySelector('#likedSongsDetail .bpm-filter'), dir: getComputedStyle(document.querySelector('#likedSongsDetail .playlist-hero')).flexDirection,
      detail: document.querySelector('#likedDetailCount').textContent, tile: document.querySelector('#likedSongsCount').textContent,
    }));
    check('LIBRARY-11 Liked Songs has badges, energy, the tempo filter, a row hero and "tracks"', liked.badges === 4 && liked.energy === 4 && liked.filter && liked.dir === 'row' && /^4 tracks · /.test(liked.detail) && liked.tile === liked.detail, JSON.stringify(liked));
    await js('#likedSongsDetail .bpm-preset[data-max="75"]'); await wait(200);
    await js('#playLikedSongs');
    q = await until((x) => x.names.length === 1);
    check('LIBRARY-11 Play All plays the rows the tempo filter shows', q.names.join() === 'UXR2 l 0', JSON.stringify(q));

    // ── LIBRARY-8: an empty playlist ──
    await openPl(E);
    const empty = await page.evaluate(() => ({ dis: ['playLibPlaylist', 'queueLibPlaylist', 'shuffleLibPlaylist'].map((i) => document.getElementById(i).disabled), btn: [...document.querySelectorAll('#libraryTracks .empty-state button')].map((b) => b.textContent).join() }));
    await js('#libraryTracks [data-act="search"]'); await wait(700);
    const focus = await page.evaluate(() => document.activeElement && document.activeElement.id);
    check('LIBRARY-8 the hero is disabled and Search leads to the search field', empty.dis.every(Boolean) && empty.btn === 'Search,Import a playlist link' && focus === 'searchInput', JSON.stringify({ empty, focus }));
    await goPage(page, 'library'); await wait(500);
    if (!(await vis('#libraryList'))) { await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(400); }
    await openPl(A);
    check('LIBRARY-8 the next playlist can be played again', await page.evaluate(() => !document.getElementById('playLibPlaylist').disabled));

    // ── SHELL-8: a tab whose module does not arrive ──
    st.noManager = true;
    await js('#libraryTabs [data-lib-tab="manager"]'); await wait(1000);
    const tab = await page.evaluate(() => document.querySelector('#pagePlManager .lib-tab-error')?.textContent.replace(/\s+/g, ' ').trim());
    st.noManager = false;
    await js('#pagePlManager .lib-tab-error [data-act="retry"]');
    await page.waitForSelector('#pagePlManager .plm-pane', { timeout: 10000 }).catch(() => {});
    check('SHELL-8 a tab that failed to load says so, and Try again loads it', /couldn't load/.test(tab || '') && await vis('#pagePlManager .plm-pane') && !(await vis('#pagePlManager .lib-tab-error')), String(tab));

    // ── LIBRARY-5: Spotify's sub-tabs ──
    await page.evaluate(async () => {
      const src = (re) => performance.getEntriesByType('resource').map((e) => e.name).find((n) => re.test(n));
      const { store } = await import(src(/js\/store\.js/));
      store.spCache = {}; store.spotifyUser = true;
      document.querySelector('#pagePlaylists').style.display = '';
      (await import(src(/js\/spotify\.js/))).loadPlaylists();
    });
    await wait(1000);
    const sp = await page.evaluate(() => { const v = (e) => !!e && e.offsetParent !== null; return { empty: v(document.querySelector('#playlistsGrid .empty-state')), subs: v(document.querySelector('#pagePlaylists .sp-tabs--sub')) }; });
    check('LIBRARY-5 the sub-tabs hide with the Spotify empty state', sp.empty && !sp.subs, JSON.stringify(sp));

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
