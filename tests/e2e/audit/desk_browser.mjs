// DJ desk track browser and Smart Queue reaching outside the queue, in a real browser.
//
//   node tests/e2e/audit/desk_browser.mjs [--tree[=/path]] [phone tablet desktop]
//
// --tree serves the working tree's FRONTEND in front of production's backend. One
// endpoint production does not have yet, GET /api/desk/library, is faked with real BPM
// cache entries in the server's answer shape (the endpoint itself: tests/test_desk_library.py);
// with MS_REAL_LIBRARY=1 it is not faked. Creates zz-desk-* playlists and deletes them.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, makeReport, URL as BASE, USER, PASS, VIEWPORTS, SHOT_DIR } from './helpers.mjs';
import fs from 'node:fs';

const HERE_TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const treeArg = process.argv.find((a) => a.startsWith('--tree'));
const TREE = treeArg ? (treeArg.includes('=') ? treeArg.slice(7) : (process.env.MS_TREE || HERE_TREE)) : null;
const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const R = makeReport('desk_browser');
const check = (vp, id, ok, detail = '') => R.check(id, vp, !!ok, typeof detail === 'string' ? detail : JSON.stringify(detail));
fs.mkdirSync(SHOT_DIR, { recursive: true });

/** Press a row's button; on a phone all but one action are behind the row's ⋯. */
async function rowAct(r, act) {
  const b = r.locator(`[data-act="${act}"]`);
  if (!(await b.isVisible())) await r.locator('[data-act="more"]').click();
  await b.click();
}

let tok = '';
async function api(p, body, method) {
  const h = { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json' };
  if (tok) h.Authorization = 'Bearer ' + tok;
  const r = await fetch(BASE + p, { method: method || (body ? 'POST' : 'GET'), headers: h, body: body ? JSON.stringify(body) : undefined });
  return r.json().catch(() => ({}));
}
tok = (await api('/api/auth/login', { username: USER, password: PASS })).token;

const cache = Object.values(await api('/api/bpm/cache'))
  .filter((t) => t && t.name && t.artist && t.bpm && t.confidence >= 0.5 && !/[&<>"']/.test(t.name + t.artist));
const local = [], artists = new Set();
for (const t of cache) {
  if (local.length >= 9) break;
  if (artists.has(t.artist)) continue;
  const s = await api(`/api/player/resolve-source?${new URLSearchParams({ name: t.name, artist: t.artist })}`);
  if (s.source !== 'local') continue;
  artists.add(t.artist);
  local.push(t);
}
if (local.length < 9) throw new Error(`only ${local.length} local tracks`);
const row = (t) => ({ name: t.name, artist: t.artist, type: 'track' });
const PLAYING = local.slice(0, 3).map(row), OTHER = local.slice(3, 5).map(row), LIBRARY = local;
const FIELDS = ['name', 'artist', 'bpm', 'tempo_feel', 'camelot', 'energy', 'feature_version', 'confidence', 'key_confidence'];

const made = [];
async function playlist(name, tracks) {
  const pl = await api('/api/library/playlist', { name });
  const id = pl.id || pl.playlist?.id;
  if (!id) throw new Error('could not create ' + name + ' ' + JSON.stringify(pl));
  made.push(id);
  await api(`/api/library/playlist/${id}/add-and-download-batch`, { tracks, download: false });
  return { id, name };
}
const rowsOf = async (id) => ((await api(`/api/library/playlist/${id}`)).tracks || []).map((t) => t.name);

/** A desk row that really joins a playlist must survive the next drag: both ways in. */
async function playlistFlows(vp, page, base) {
  const extra = row(local[5]);
  const settle = () => page.waitForTimeout(2500);
  const setQueue = (mode) => page.evaluate(([tracks, mode]) => {
    const { store, queue } = window.__m;
    store.playlistMode = mode; store.playerQueue = tracks.map((t) => ({ ...t })); store.playerIndex = 0;
    queue.resetShuffleOrder();
  }, [PLAYING, mode]);
  const addDeskRow = () => page.evaluate((t) => { window.__m.eng.deskInsert({ ...t }); }, extra);
  const saveRestoreDrag = async () => {
    await page.evaluate(() => {
      const { store, queue } = window.__m;
      store.playerQueue = JSON.parse(JSON.stringify(store.playerQueue));
      queue.moveInPlayOrder(1, store.playerQueue.length - 1);
    });
    await settle();
  };

  // a) "add to playlist" for the playing named playlist
  const a = await playlist(`zz-desk-add-${vp}-${Date.now()}`, PLAYING);
  await setQueue(a);
  await addDeskRow();
  const placed = await page.evaluate(async ([id, t]) => {
    const { store, queue } = window.__m;
    const item = store.playerQueue.find((r) => r.name === t.name);
    const place = await queue.snapshotPlayingPlaylist(id);
    const { apiJson } = await import(`/static/js/api.js?v=${[...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1]}`);
    await apiJson(`/api/library/playlist/${id}/add-by-name`, { method: 'POST', body: { name: item.name, artist: item.artist, album: '' } });
    return place ? place(item) : null;
  }, [a.id, extra]);
  const added = await rowsOf(a.id);
  await saveRestoreDrag();
  const dragged = await rowsOf(a.id);
  check(vp, 'desk row added to the playlist survives a drag', placed === true && added.includes(extra.name) && dragged.includes(extra.name) && dragged.length === added.length, { placed, added, dragged });

  // b) Up Next with a desk row, "Save as playlist" (rename), then a drag
  for (const [kind, mode] of [['rename', await upNext(vp)], ['copy', a]]) {
    await setQueue(mode);
    if (kind === 'rename') await page.evaluate(() => window.__m.queue.mirrorQueueToTemp());
    await addDeskRow();
    await settle();
    const name = `zz-desk-save-${kind}-${vp}-${Date.now()}`;
    await page.evaluate(() => window.__m.queue.openQueuePanel());
    await page.evaluate(() => document.querySelector('#queuePanelSave').click());
    const input = page.locator('input[placeholder="Playlist name"]');
    await input.waitFor({ timeout: 10000 });
    await input.fill(name);
    await input.press('Enter');
    await page.waitForFunction((n) => window.__m.store.playlistMode?.name === n, name, { timeout: 60000 });
    const saved = await page.evaluate(() => window.__m.store.playlistMode);
    made.push(saved.id);
    await settle();
    const held = await rowsOf(saved.id);
    await saveRestoreDrag();
    const after = await rowsOf(saved.id);
    check(vp, `save as playlist (${kind}): the desk row survives a drag`, held.includes(extra.name) && after.includes(extra.name) && after.length === held.length, { held, after });
    await page.evaluate(() => { window.__m.queue.closeQueuePanel(); });
    await page.waitForTimeout(500);
  }
}

/** A desk row is not in the playlist: neither engine may offer to remove it from there. */
async function deskRowRemoval(vp, s, page) {
  const sent = [];
  await s.context.route('**/remove-by-name', (r) => { sent.push(r.request().postData()); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  for (const engine of ['dj', 'classic']) {
    await page.evaluate((e) => localStorage.setItem('ms_player_engine', e), engine);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(2500);
    const menu = await page.evaluate(async (t) => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      const { store } = await imp('store'); await (await imp('player_active')).getPlayerModule();
      const q = await imp('queue');
      store.playlistMode = { id: 'none', name: 'Some playlist' };
      store.playerQueue = [{ ...t, desk: true }]; store.playerIndex = 0;
      q.openQueuePanel();
      await new Promise((r) => setTimeout(r, 700));
      [...document.querySelectorAll('.queue-item[data-qi="0"]')].find((r) => r.offsetParent !== null || r.closest('#queuePanel')).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
      await new Promise((r) => setTimeout(r, 700));
      const text = document.body.innerText;
      const out = { opened: text.includes('Remove from queue'), offered: text.includes('Remove from playlist') };
      document.querySelector('#playerRemoveFromPlaylist').click();
      await new Promise((r) => setTimeout(r, 1000));
      return out;
    }, PLAYING[0]);
    check(vp, `${engine}: desk row menu has no "Remove from playlist"`, menu.opened && !menu.offered, menu);
    check(vp, `${engine}: the player button sends nothing for a desk row`, sent.length === 0, sent);
    sent.length = 0;
  }
}

async function upNext(vp) {
  const p = await playlist(`zz-desk-upnext-${vp}-${Date.now()}`, []);
  return { id: p.id, name: 'Up Next' };
}

async function run(vp, mine, other) {
  const s = await open({ viewport: vp, device: 'deskbrowser', login: true, worktree: TREE });
  const { page } = s;
  try {
    if (!process.env.MS_REAL_LIBRARY) {
      await s.context.route('**/api/desk/library', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ feature_version: 5, fields: FIELDS, rows: LIBRARY.map((t) => FIELDS.map((f) => t[f] ?? null)) }) }));
    }
    await s.context.route('**/api/player/recommendations**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"recommendations":[],"tracks":[]}' }));
    await page.evaluate(() => {
      for (const [k, v] of Object.entries({ ms_player_engine: 'dj', ms_dj_smart_queue: 'off', ms_cue_mode: 'split', ms_desk_outside: '0', ms_desk_pool: 'queue' })) localStorage.setItem(k, v);
      localStorage.removeItem('ms_desk_filters');
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(2500);
    if (s.viewport.hasTouch) await page.touchscreen.tap(s.viewport.width / 2, 10); else await page.mouse.click(s.viewport.width / 2, 10);
    await page.evaluate(async ([tracks, mine]) => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      const { store } = await imp('store');
      const eng = await (await imp('player_active')).getPlayerModule();
      window.__m = { store, eng, bpm: await imp('bpm'), queue: await imp('queue'), desk: await imp('djdesk') };
      store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
      store.playlistMode = mine; store.playerQueue = tracks.map((t) => ({ ...t })); store.playerIndex = 0;
      window.__m.queue.resetShuffleOrder();
      await Promise.all(tracks.map((t) => window.__m.bpm.fetchTrackBpm(t.name, t.artist).catch(() => null)));
      eng.loadAndPlay();
    }, [PLAYING, mine]);
    const playingNow = () => page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.5), null, { timeout: 60000 });
    await playingNow();
    await page.evaluate(() => window.__m.desk.openDesk());
    await page.waitForSelector('#ddBrowser .dd-row', { timeout: 15000 });
    const before = await rowsOf(mine.id);

    const tabTo = async (t) => { await page.click(`#ddTabs [data-tab="${t}"]`); };
    const box = (t) => (t === 'queue' ? '#ddQueue' : t === 'suggest' ? '#ddSuggest' : '#ddOther');
    const loaded = () => page.evaluate(() => { const i = window.__m.eng.deskInfo(); return i.loan && i.items[i.loan] ? i.items[i.loan].name : null; });
    /** Press Load on the first row of the tab that is not the live track; the deck must get it. */
    const loadFirst = async (t) => {
      const r = page.locator(`${box(t)} .dd-row:not(.is-now):has([data-act="load"])`).first();
      await r.waitFor({ timeout: 15000 });
      const name = (await r.locator('.dd-row-name').textContent()).trim();
      await rowAct(r, 'load');
      await page.waitForFunction((n) => { const i = window.__m.eng.deskInfo(); return i.loan && i.items[i.loan]?.name === n; }, name, { timeout: 30000 }).catch(() => {});
      check(vp, `${t}: lists and loads`, (await loaded()) === name, { name, got: await loaded() });
    };

    await loadFirst('queue');
    await tabTo('suggest'); await loadFirst('suggest');
    await tabTo('playlists');
    await page.selectOption('#ddPlaylist', String(other.id));
    await page.waitForFunction((n) => document.querySelector('#ddOther .dd-row-name')?.textContent === n, OTHER[0].name, { timeout: 15000 });
    await loadFirst('playlists');
    await tabTo('library'); await loadFirst('library');
    await page.fill('#ddLibFilter', LIBRARY[7].name);
    await page.waitForTimeout(400);
    check(vp, 'library: filter narrows', (await page.locator('#ddOther .dd-row').count()) >= 1 && (await page.locator('#ddOther .dd-row').count()) < LIBRARY.length - 1);
    await page.fill('#ddLibFilter', '');
    await tabTo('search');
    await page.fill('#ddSearchQ', LIBRARY[6].name);
    await page.waitForSelector('#ddOther .dd-row', { timeout: 15000 });
    await loadFirst('search');
    await tabTo('played'); await page.waitForTimeout(500);
    check(vp, 'played: the live track is listed', (await page.locator('#ddOther .dd-row-name').allTextContents()).includes(PLAYING[0].name));

    // Filters change the suggestion list.
    await tabTo('suggest');
    await page.selectOption('#ddPool', 'library');
    await page.waitForFunction(() => document.querySelectorAll('#ddSuggest .dd-row').length > 2, null, { timeout: 15000 });
    const all = await page.locator('#ddSuggest .dd-row').count();
    await page.selectOption('#ddFTempo', '3'); await page.selectOption('#ddFKey', 'compat');
    await page.waitForTimeout(1200);
    const few = await page.locator('#ddSuggest .dd-row').count();
    check(vp, 'filters change the list', few < all, { all, few });
    await page.selectOption('#ddFTempo', '0'); await page.selectOption('#ddFKey', 'any');
    await page.waitForTimeout(1200);

    // Pre-listen straight from a row: one tap, the free deck plays it in the headphones.
    const sug = page.locator('#ddSuggest .dd-row:not(.is-now)').nth(1);
    const sugName = (await sug.locator('.dd-row-name').textContent()).trim();
    await sug.locator('[data-act="cue"]').click();
    await page.waitForFunction((n) => { const i = window.__m.eng.deskInfo(), g = window.__m.eng.deskGraph(); return i.loan && i.items[i.loan]?.name === n && !g.els[i.loan].paused; }, sugName, { timeout: 30000 }).catch(() => {});
    check(vp, 'pre-listen from a row', (await loaded()) === sugName, { sugName });
    const queueLen = await page.evaluate(() => window.__m.store.playerQueue.length);
    check(vp, 'loading / pre-listening does not change the queue', queueLen === PLAYING.length, String(queueLen));

    // Layout: nothing sticks out sideways and a row's buttons are reachable.
    const fit = await page.evaluate(() => {
      const d = document.querySelector('#djDesk'), bad = [];
      for (const b of document.querySelectorAll('#ddTabs button, #ddSuggest .dd-row:first-child [data-act]')) {
        if (!b.offsetParent) continue;       // behind the row's ⋯ (phone), or the ⋯ itself (wider)
        b.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (r.right > innerWidth + 1 || !(hit === b || b.contains(hit))) bad.push(b.dataset.tab || b.dataset.act);
      }
      return { bad, overflow: d.scrollWidth - d.clientWidth };
    });
    check(vp, 'layout: tabs and row buttons reachable, no sideways scroll', !fit.bad.length && fit.overflow <= 1, fit);
    await page.screenshot({ path: path.join(SHOT_DIR, `desk_browser-${vp}.png`) });

    // A track of another playlist: add, set next, mix it — the playing playlist stays as it was.
    await tabTo('playlists');
    await page.waitForSelector('#ddOther .dd-row', { timeout: 15000 });
    await rowAct(page.locator('#ddOther .dd-row').nth(1), 'add');
    await rowAct(page.locator('#ddOther .dd-row').nth(0), 'next');
    await page.waitForTimeout(1500);
    const q = await page.evaluate(() => ({ names: window.__m.store.playerQueue.map((t) => t.name), next: window.__m.eng.deskInfo().deskNext ?? window.__m.eng.deskInfo().next }));
    check(vp, 'another playlist: Add puts it into the queue', q.names.includes(OTHER[1].name), q);
    check(vp, 'another playlist: Next makes it what plays next', q.names[q.next] === OTHER[0].name, q);
    // Mix now takes what the free deck holds — load the track there first.
    await rowAct(page.locator('#ddOther .dd-row').nth(0), 'load');
    await page.waitForFunction((n) => { const i = window.__m.eng.deskInfo(); return i.loan && i.items[i.loan]?.name === n; }, OTHER[0].name, { timeout: 30000 });
    await page.click('#ddMixNow');
    await page.waitForFunction((n) => window.__m.store.playerQueue[window.__m.store.playerIndex]?.name === n, OTHER[0].name, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4000);
    const live = await page.evaluate(() => window.__m.store.playerQueue[window.__m.store.playerIndex]?.name);
    check(vp, 'another playlist: its track plays through the desk', live === OTHER[0].name, String(live));
    const after = await rowsOf(mine.id);
    check(vp, 'the playing playlist is unchanged on the server', JSON.stringify(after) === JSON.stringify(before), { before, after });

    // Keyboard: the arrow keys walk the tabs.
    await page.focus('#ddTabs [data-tab="playlists"]');
    await page.keyboard.press('ArrowRight');
    const focused = await page.evaluate(() => [document.activeElement?.dataset?.tab, document.querySelector('#ddTabs [aria-selected="true"]')?.dataset.tab]);
    check(vp, 'keyboard: ArrowRight moves to the next tab', focused[0] === 'library' && focused[1] === 'library', focused);

    // Show more on a long queue.
    await tabTo('queue');
    await page.evaluate((t) => {
      const { store } = window.__m, cur = store.playerQueue[store.playerIndex];
      store.playlistMode = null;
      store.playerQueue = [cur, ...Array.from({ length: 260 }, () => ({ ...t }))]; store.playerIndex = 0;
    }, PLAYING[1]);
    await page.waitForFunction(() => document.querySelectorAll('#ddQueue .dd-row').length >= 200, null, { timeout: 15000 });
    await page.click('#ddQueue [data-more]');
    await page.waitForTimeout(1000);
    const long = await page.locator('#ddQueue .dd-row').count();
    check(vp, 'show more adds rows on a long queue', long === 250, String(long));

    await playlistFlows(vp, page, before);

    // Reach outside: a one-track queue goes on with a matched track.
    await page.evaluate(async (t) => {
      const { store, eng } = window.__m;
      localStorage.setItem('ms_dj_smart_queue', 'bpm_key');
      localStorage.setItem('ms_desk_outside', '1');
      localStorage.setItem('ms_desk_pool', 'library');
      sessionStorage.removeItem('ms_desk_history');
      store.playlistMode = null; store.playerQueue = [{ ...t }]; store.playerIndex = 0;
      eng.loadAndPlay();
    }, row(local[8]));
    await page.waitForFunction(() => window.__m.store.playerQueue.length > 1, null, { timeout: 60000 }).catch(() => {});
    const out = await page.evaluate(() => ({ q: window.__m.store.playerQueue.map((t) => [t.name, !!t.smartAdded]), next: window.__m.eng.deskInfo().next }));
    check(vp, 'reach outside: a marked row is added and is what plays next', out.q.length === 2 && out.q[1][1] && out.next === 1, out);
    await page.waitForTimeout(3000);
    await page.evaluate(() => { const i = window.__m.eng.deskInfo(), el = window.__m.eng.deskGraph().els[i.active]; if (Number.isFinite(el.duration)) el.currentTime = el.duration - 25; });
    await page.waitForFunction(() => window.__m.store.playerIndex === 1, null, { timeout: 60000 }).catch(() => {});
    check(vp, 'reach outside: playback continues with it', await page.evaluate(() => window.__m.store.playerIndex === 1));
    if (vp === 'desktop') await deskRowRemoval(vp, s, page);
    check(vp, 'no page errors', !s.errors.length, s.errors.slice(0, 3));
  } catch (e) {
    check(vp, 'scenario ran', false, String(e.message).split('\n')[0]);
  } finally {
    await page.evaluate(() => { try { document.querySelectorAll('audio').forEach((a) => a.pause()); } catch {} }).catch(() => {});
    await s.browser.close();
  }
}

try {
  for (const vp of (want.length ? want : Object.keys(VIEWPORTS))) {
    const mine = await playlist(`zz-desk-mine-${vp}-${Date.now()}`, PLAYING);
    const other = await playlist(`zz-desk-other-${vp}-${Date.now()}`, OTHER);
    await run(vp, mine, other);
  }
} finally {
  for (const id of made) await api(`/api/library/playlist/${id}`, undefined, 'DELETE');
}
R.done?.();
