// Offline mode of the installed app in a browser: the page from desktop/local-server, the
// connection cut by a relay. Setup as in offline_server.mjs.
//   MS_URL=http://127.0.0.1:18194 node tests/e2e/audit/offline.mjs [--engine=classic|dj] [--vp=desktop|phone]
// Reads zz-audit-fixture; writes only the queue of the test device. Account: claude_test.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `=${d}`).split('=')[1];
const ENGINE = arg('engine', 'dj'), VP = arg('vp', 'desktop');
const UP = new URL(process.env.MS_URL || 'http://127.0.0.1:18194');
const BIN = process.env.MS_LOCAL || join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/local-server/target/debug/ms-local');
const P = Number(process.env.MS_LOCAL_PORT || (ENGINE === 'dj' ? 47750 : 47770) + (VP === 'phone' ? 100 : 0));
const SHOTS = process.env.MS_SHOTS || join(tmpdir(), 'ms-offline-shots'); mkdirSync(SHOTS, { recursive: true });
let ok = 0, bad = 0;
const check = (n, v, x = '') => { v ? ok++ : bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${n}${v ? '' : '  ' + JSON.stringify(x)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return v; await sleep(250); } };

let up = true; const socks = new Set();
const relay = net.createServer((c) => {
  if (!up) return c.destroy();
  const s = net.connect(Number(UP.port), UP.hostname);
  for (const x of [c, s]) { socks.add(x); x.on('error', () => {}); x.on('close', () => { socks.delete(x); c.destroy(); s.destroy(); }); }
  c.pipe(s); s.pipe(c);
});
await new Promise((r) => relay.listen(P + 9, '127.0.0.1', r));
const cable = (on) => { up = on; if (!on) for (const s of socks) s.destroy(); };
const dir = mkdtempSync(join(tmpdir(), 'ms-offb-'));
const app = spawn(BIN, [`http://127.0.0.1:${P + 9}`, dir, String(P)], { stdio: ['ignore', 'pipe', 'inherit'] });
const enter = await new Promise((r) => app.stdout.once('data', (b) => r(String(b).trim())));

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: VP === 'phone' ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
await ctx.addInitScript((e) => { if (!localStorage.getItem('ms_player_engine')) { localStorage.setItem('ms_player_engine', e); localStorage.setItem('ms_device_id', 'e2e-offline-' + e); } }, ENGINE);
let page = await ctx.newPage();
const errors = [], asked = [];
const watch = (p) => { p.on('pageerror', (e) => errors.push(String(e))); p.on('console', (m) => { if (/offline status/.test(m.text())) errors.push(m.text()); }); };
watch(page);
const shot = (n) => page.screenshot({ path: join(SHOTS, `${ENGINE}-${VP}-${n}.png`) });
const st = () => page.evaluate(() => fetch('/__local/status').then((r) => r.json()));
const play = () => page.evaluate(async () => { const m = await (await import(document.querySelector('script[type=module][src*="app.js"]').src.replace('app.js', 'store.js'))); const s = m.store; const eng = window.__eng || (window.__eng = await import(document.querySelector('script[type=module][src*="app.js"]').src.replace('app.js', 'player_active.js')).then((x) => x.getPlayerModule()));
  const a = eng.getAudio ? eng.getAudio() : eng.audio; return { i: s.playerIndex, n: s.playerQueue.length, name: (s.playerQueue[s.playerIndex] || {}).name, t: a.currentTime, paused: a.paused, err: a.error && a.error.code, src: a.src.slice(0, 60) }; });
const run = (f, a) => page.evaluate(f, a);
const goLibrary = async () => { await page.locator('[data-page="library"]:visible').first().click(); await sleep(800); };
const row = (name) => page.locator('#libraryGrid .coll-row', { hasText: name }).first();

try {
  await page.goto(enter);
  await page.fill('#loginUser', 'claude_test'); await page.fill('#loginPass', 'TestPass2026!');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#appContainer', { state: 'visible' });
  check('signed in through the local server', await run(() => !!window.__msLocal));
  // Only what is marked: the automatic part has its own check, offline_auto.mjs.
  await run(() => fetch('/__local/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"auto_gb":0}' }));
  await goLibrary();
  await row('zz-audit-fixture').waitFor({ timeout: 20000 });
  await row('zz-audit-fixture').click({ button: 'right' });
  await page.getByText('Make available offline', { exact: true }).click();
  const done = await until(async () => { const s = await st(); const p = s.pins[0]; return p && p.total && p.ready === p.total ? p : null; }, 120000);
  check('the playlist is on the device', !!done, await st());
  check('its row says so', await until(() => row('zz-audit-fixture').locator('.off-badge.is-ready').count()), await run(() => ({ row: document.querySelector('#libraryGrid .coll-row').outerHTML.slice(0, 90), rows: document.querySelectorAll('#libraryGrid .coll-row').length })));
  await shot('1-library');

  // A queue of stored tracks with one in the middle that is not here.
  await run(async () => {
    const base = document.querySelector('script[type=module][src*="app.js"]').src;
    const imp = (n) => import(base.replace('app.js', n));
    const { apiJson } = await imp('api.js');
    const pl = (await apiJson('/api/library/playlists')).playlists.find((p) => p.name === 'zz-audit-fixture');
    const t = (await apiJson(`/api/library/playlist/${pl.id}`)).tracks;
    const away = { name: 'Away Track', artist: 'Nobody Here', type: 'track', duration_ms: 200000 };
    const { store } = await imp('store.js'); store.playlistMode = null;
    window.__want = [t[0], away, t[1], t[2]];
  });
  cable(false);
  await run(() => fetch('/api/library/likes').catch(() => {}));
  check('the page says it is offline', await until(() => page.locator('#offlineBar:visible').count(), 20000));
  await run(async () => {
    const base = document.querySelector('script[type=module][src*="app.js"]').src;
    const m = await import(base.replace('app.js', 'upnext.js')); await m.playTracks(window.__want, 0, { allowed: true });
  });
  const p1 = await until(async () => { const p = await play(); return p.t > 1.5 && p; }, 25000);
  check('a stored track plays offline', p1 && p1.i === 0, await play());
  await run(async () => { const m = window.__eng; m.nextTrack({ reason: 'user' }); });
  const p2 = await until(async () => { const p = await play(); return p.i === 2 && p.t > 1 && !p.paused && p; }, 30000);
  check('Next goes over the track that is not here', !!p2, await play());
  // The end of a track by itself.
  await run(() => { const a = window.__eng.getAudio ? window.__eng.getAudio() : window.__eng.audio; a.currentTime = a.duration - (localStorage.getItem('ms_player_engine') === 'dj' ? 25 : 4); });
  const p3 = await until(async () => { const p = await play(); return p.i === 3 && p.t > 1 && !p.paused && p; }, 60000);
  check('a track that ends goes on to the next stored one', !!p3, await play());

  await page.keyboard.press('q').catch(() => {});
  await goLibrary();
  await row('zz-audit-fixture').click();
  await page.waitForSelector('#libraryTracks .card');
  check('the playlist opens offline, every row in full', await until(() => run(() => { const r = [...document.querySelectorAll('#libraryTracks .card')]; return r.length > 3 && r.every((x) => x.classList.contains('is-stored') && !x.classList.contains('not-here')); }), 5000), await run(() => [...document.querySelectorAll('#libraryTracks .card')].map((x) => [x.className, (x.dataset.item || '').slice(0, 120)])));
  await shot('2-playlist-offline');
  const tempo = await until(() => page.locator('#libraryTracks .bpm-badge').count(), 8000);
  console.log(`     (${tempo} rows with tempo)`);

  check('the place in the queue is saved', await until(() => run(() => fetch('/api/player/queue', { headers: { Authorization: 'Bearer ' + localStorage.getItem('ms_token'), 'X-Device-ID': localStorage.getItem('ms_device_id') || '' } }).then((r) => r.json()).then((q) => q.current_index === 3)), 20000));

  // Cold start without a connection.
  await page.close(); page = await ctx.newPage(); watch(page);
  const trail = []; page.on('response', (r) => { if (r.status() >= 400) trail.push(r.status() + ' ' + new URL(r.url()).pathname); }); page.on('framenavigated', (f) => trail.push('NAV ' + f.url())); page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') trail.push(m.text().slice(0, 160)); });
  await page.goto(`http://127.0.0.1:${P}/`);
  setTimeout(() => { if (process.env.DEBUG_OFF) console.log('trail', trail.slice(0, 40)); }, 15000);
  await page.waitForSelector('#appContainer', { state: 'visible', timeout: 20000 }).catch(async () => { throw new Error('no start: ' + JSON.stringify(await run(() => fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('ms_token') } }).then(async (r) => [r.status, await r.text()]))) + ' ' + (await page.innerText('body')).slice(0, 200)); });
  check('a cold start offline is signed in', true);
  check('and says it is offline', await until(() => page.locator('#offlineBar:visible').count(), 10000));
  const q = await until(async () => { const p = await play(); return p.n === 4 && p; }, 15000);
  check('with the same queue', q && q.i === 3, await play());
  await run(async () => { const m = window.__eng; m.togglePlay ? m.togglePlay() : document.querySelector('#playerPlayPause').click(); });
  check('and Play plays', await until(async () => { const p = await play(); return !p.paused && p.t > 0.5; }, 15000), await play());
  await page.locator('#playerQueueBtn').click(); await sleep(600); await shot('3-queue');
  const grey = await until(() => page.evaluate(() => document.querySelectorAll('.queue-item.not-here').length), 6000);
  check('the queue greys what is not here', grey === 1, grey);
  await page.keyboard.press('Escape'); await sleep(500);
  await page.locator('[data-page="search"]:visible').first().click();
  await page.locator('#searchInput').fill('smells'); await page.keyboard.press('Enter');
  check('search finds what is on the device', await until(() => page.locator('#pageSearch .card:visible', { hasText: 'Smells Like' }).count(), 10000));
  await shot('3-search-offline');
  await goLibrary(); await page.locator('#libTabOfflineBtn').click();
  await sleep(500); await shot('4-settings');
  check('Library > Offline lists the playlist', /5 \/ 5|4 \/ 4/.test(await page.locator('.off-pin-meta').first().innerText()), await page.locator('#pageOffline').innerText());

  cable(true);
  check('back online the bar goes', await until(async () => !(await page.locator('#offlineBar:visible').count()), 30000));
  check('music kept playing', !(await play()).paused, await play());
  // A newer analysis from the server replaces the stored one.
  await page.route('**/api/bpm/lookup-by-name', async (r) => { const b = JSON.parse(r.request().postData()); asked.push(...b.tracks); await r.continue(); });
  await page.locator('#offFresh').click();
  check('the analysis of every stored track is asked for again', await until(() => asked.length >= 4, 8000), asked.length);
  check('…and it says so', await until(() => page.locator('#toastMsg', { hasText: 'up to date' }).count(), 8000));
  await page.locator('#offQuality').selectOption('original');
  await page.locator('.dlg button', { hasText: 'Change' }).click();
  check('a new default is offered to what is marked already', await until(async () => (await st()).pins[0].quality === 'original', 8000), (await st()).pins);
  await shot('5-quality');
  check('…and the row says so', await until(async () => /Original/.test(await page.locator('.off-pin-meta').first().innerText()), 8000));
  await page.locator('.off-pin-x').first().click();
  check('removed from the device', await until(async () => (await st()).bytes === 0, 10000), await st());
  check('no page errors', !errors.length, errors);
} catch (e) { bad++; console.log('FAIL', String(e).slice(0, 600)); await shot('error').catch(() => {}); }
finally { await browser.close(); app.kill(); relay.close(); rmSync(dir, { recursive: true, force: true }); }
if (errors.length) console.log('FAIL errors', errors.slice(0, 5));
console.log(`${ENGINE}/${VP}: ${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
