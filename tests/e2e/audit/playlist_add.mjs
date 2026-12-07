// Přejímka 2026-12-07: skladba přidaná do PRÁVĚ HRANÉHO playlistu se v něm hned
// ukáže — jako jeho poslední řádek nad oddělovačem „Autoplay“ (tam, kam ji dal
// Navidrome), ne pod ním (A–C). Skladba, která už v playlistu je, se nepřidá
// podruhé a toast to řekne (D jedna skladba, E dávka).
//
//   node tests/e2e/audit/playlist_add.mjs            # proti produkci
//   node tests/e2e/audit/playlist_add.mjs --tree     # stránka ze stromu (backend z produkce)
//   MS_ENGINES=dj node tests/e2e/audit/playlist_add.mjs
//
// Účet claude_test, zařízení e2e-pladd. Fixturu zz-audit-fixture jen čte; pro
// každý scénář založí playlist zz-pladd-* ze dvou jejích skladeb a na konci ho
// smaže, stejně jako frontu zařízení. Přidávané skladby jsou z fixtury, tedy
// v knihovně — nic se nestahuje.
import { open } from './helpers.mjs';

const args = new Set(process.argv.slice(2));
const worktree = args.has('--tree') ? process.cwd() : null;
const engines = (process.env.MS_ENGINES || 'classic,dj').split(',');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
  return !!ok;
};

const mod = (page, name) => page.evaluate(async (name) => {
  const src = document.querySelector('script[src*="/static/js/app.js"]')?.src || '';
  const v = (src.match(/\?v=([^&]+)/) || [])[1];
  window.__m = window.__m || {};
  window.__m[name] = await import(`/static/js/${name}.js${v ? `?v=${v}` : ''}`);
  return true;
}, name);

const api = (page, path, method = 'GET', body) => page.evaluate(async ({ path, method, body }) => {
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('ms_token'),
               'X-Device-ID': localStorage.getItem('ms_device_id') || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let b = null; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}, { path, method, body });

async function makePlaylist(page, tracks) {
  const name = `zz-pladd-${Date.now()}`;
  const r = await api(page, '/api/library/playlist', 'POST', { name });
  const id = r.body && r.body.id;
  await api(page, `/api/library/playlist/${id}/add-and-download-batch`, 'POST',
    { tracks: tracks.map(t => ({ name: t.name, artist: t.artist, album: t.album || '' })), download: false });
  const pl = await api(page, `/api/library/playlist/${id}`);
  return { id, name, tracks: pl.body.tracks };
}

// The queue as the panel draws it: names in drawn order, '|' where the divider is.
const drawn = (page) => page.evaluate(() => {
  const out = [];
  for (const el of document.querySelectorAll('#queueList > *')) {
    if (el.classList.contains('qi-autoplay-sep')) out.push('|');
    else if (el.classList.contains('queue-item')) out.push(el.querySelector('.qi-title')?.textContent || '?');
  }
  return out.join(', ');
});

async function setup(page, pl, auto, playIdx) {
  await page.evaluate(async ({ pl, auto, playIdx }) => {
    const { store } = await import(document.querySelector('script[src*="/static/js/app.js"]').src.replace('app.js', 'store.js'));
    const q = window.__m.queue, u = window.__m.upnext;
    store.playlistMode = { id: pl.id, name: pl.name };
    await u.playTracks(pl.tracks.map(t => ({ ...t, type: 'track' })), playIdx);
    q.appendAutoplayRows(auto.map(t => ({ ...t, id: 'prov-' + t.id, type: 'track' })));
    q.renderQueue();
  }, { pl, auto, playIdx });
  await page.waitForTimeout(800);
  // Silence, keep the state: nothing here needs sound.
  await page.evaluate(() => document.querySelectorAll('audio').forEach(a => { try { a.pause(); } catch {} }));
}

const setIndex = (page, i) => page.evaluate(async (i) => {
  const { store } = await import(document.querySelector('script[src*="/static/js/app.js"]').src.replace('app.js', 'store.js'));
  store.playerIndex = i;
  window.__m.queue.renderQueue();
}, i);

const pickSingle = async (page, name) => {
  await page.waitForSelector('.pl-pick-btn', { timeout: 8000 });
  await page.locator('.pl-pick-btn', { hasText: name }).first().click();
};
const pickMulti = async (page, name) => {
  await page.waitForSelector('.pl-pick-btn', { timeout: 8000 });
  await page.locator('.pl-pick-btn', { hasText: name }).first().locator('input[type=checkbox]').check();
  await page.click('.pl-pick-add');
};

const toast = (page) => page.evaluate(() => document.querySelector('#toastMsg')?.textContent || '');

const serverNames = async (page, id) => ((await api(page, `/api/library/playlist/${id}`)).body.tracks || []).map(t => t.name).join(', ');

for (const engine of engines) {
  const s = await open({ viewport: 'desktop', device: 'pladd', worktree });
  const { page, browser, errors } = s;
  const made = [];
  try {
    await page.evaluate((e) => localStorage.setItem('ms_player_engine', e), engine);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
    await page.waitForTimeout(1500);
    for (const m of ['queue', 'upnext', 'contextmenu', 'player_active']) await mod(page, m);
    const eng = await page.evaluate(() => window.__m.player_active.getPlayerEngine());
    check(`[${engine}] engine is the one asked for`, eng === engine, eng);

    const lists = (await api(page, '/api/library/playlists')).body.playlists || [];
    const fx = lists.find(p => p.name === 'zz-audit-fixture');
    const F = (await api(page, `/api/library/playlist/${fx.id}`)).body.tracks;
    const n = F.map(t => t.name);

    // A — the autoplay track that is PLAYING, added with the player's own button.
    let pl = await makePlaylist(page, F.slice(0, 2)); made.push(pl.id);
    await setup(page, pl, [F[2], F[3]], 0);
    await setIndex(page, 3);
    check(`[${engine}] A before: the pick sits under the divider`, (await drawn(page)) === `${n[0]}, ${n[1]}, |, ${n[2]}, ${n[3]}`, await drawn(page));
    await page.click('#playerAddToPlaylist');
    await pickSingle(page, pl.name);
    await page.waitForTimeout(1500);
    const a = await drawn(page);
    check(`[${engine}] A: it shows in the playlist part at once`, a === `${n[0]}, ${n[1]}, ${n[3]}, |, ${n[2]}, ${n[3]}`, a);
    const cur = await page.evaluate(() => document.querySelector('#queueList .queue-item.now-playing .qi-title')?.textContent);
    const curRow = await page.evaluate(() => [...document.querySelectorAll('#queueList > *')].findIndex(e => e.classList.contains('now-playing')));
    check(`[${engine}] A: the playing row is still the autoplay one (nothing replays)`, cur === n[3] && curRow === 5, `${cur} at ${curRow}`);
    check(`[${engine}] A: the server playlist agrees`, (await serverNames(page, pl.id)) === `${n[0]}, ${n[1]}, ${n[3]}`, await serverNames(page, pl.id));

    // B — an autoplay track STILL TO COME, added from its row's menu, while the playlist plays.
    pl = await makePlaylist(page, F.slice(0, 2)); made.push(pl.id);
    await setup(page, pl, [F[2], F[3]], 0);
    const bp = page.evaluate(async () => {
      const { store } = await import(document.querySelector('script[src*="/static/js/app.js"]').src.replace('app.js', 'store.js'));
      return window.__m.contextmenu._addToNavidromePlaylist(store.playerQueue[3]);
    });
    await pickMulti(page, pl.name);
    await bp;
    await page.waitForTimeout(1200);
    const b = await drawn(page);
    check(`[${engine}] B: it moves up into the playlist, once`, b === `${n[0]}, ${n[1]}, ${n[3]}, |, ${n[2]}`, b);
    check(`[${engine}] B: the server playlist agrees`, (await serverNames(page, pl.id)) === `${n[0]}, ${n[1]}, ${n[3]}`, await serverNames(page, pl.id));

    // C — the queue only CLAIMS to be the playlist (another device added to it): left alone.
    pl = await makePlaylist(page, F.slice(0, 2)); made.push(pl.id);
    await setup(page, pl, [F[2], F[3]], 0);
    await api(page, `/api/library/playlist/${pl.id}/add-and-download-batch`, 'POST', { tracks: [{ name: F[2].name, artist: F[2].artist, album: F[2].album || '' }], download: false });
    await setIndex(page, 3);
    const before = await drawn(page);
    await page.click('#playerAddToPlaylist');
    await pickSingle(page, pl.name);
    await page.waitForTimeout(1500);
    check(`[${engine}] C: a queue that is not the playlist any more is not rewritten`, (await drawn(page)) === before, await drawn(page));

    // D — a track the playlist ALREADY holds (the playlist row playing now), added again
    // with the player's button: nothing is added, the toast says so, the queue keeps its rows.
    pl = await makePlaylist(page, F.slice(0, 2)); made.push(pl.id);
    await setup(page, pl, [F[2], F[3]], 1);
    const dBefore = await drawn(page);
    await page.click('#playerAddToPlaylist');
    await pickSingle(page, pl.name);
    await page.waitForTimeout(1500);
    check(`[${engine}] D: a track already in the playlist is not added again`, (await serverNames(page, pl.id)) === `${n[0]}, ${n[1]}`, await serverNames(page, pl.id));
    check(`[${engine}] D: the toast says it is already there`, (await toast(page)) === `Already in ${pl.name}`, await toast(page));
    check(`[${engine}] D: the queue gets no extra row`, (await drawn(page)) === dBefore, await drawn(page));

    // E — several tracks (album / selection path), one of them already in the playlist.
    pl = await makePlaylist(page, F.slice(0, 2)); made.push(pl.id);
    const ep = page.evaluate((tr) => window.__m.contextmenu.addTracksToNavidromePlaylist(tr),
      [F[0], F[2]].map(t => ({ name: t.name, artist: t.artist, album: t.album || '' })));
    await pickMulti(page, pl.name);
    await ep;
    await page.waitForTimeout(800);
    check(`[${engine}] E: only the new track is added`, (await serverNames(page, pl.id)) === `${n[0]}, ${n[1]}, ${n[2]}`, await serverNames(page, pl.id));
    check(`[${engine}] E: the toast counts the one already there`, (await toast(page)) === `Added 1 track to ${pl.name} (1 already there)`, await toast(page));

    check(`[${engine}] no page errors`, errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) {
    check(`[${engine}] scenario ran`, false, String(e && e.message || e).slice(0, 200));
  } finally {
    for (const id of made) await api(page, `/api/library/playlist/${id}`, 'DELETE').catch(() => {});
    await api(page, '/api/player/queue', 'DELETE').catch(() => {});
    await browser.close();
  }
}

const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
