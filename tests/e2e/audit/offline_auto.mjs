// Automatic offline of the installed app in a browser: what plays next comes by itself, what was
// listened to stays, marked music goes first. Needs a backend with ffmpeg and eight FLAC files
// "ZZ Auto/T<n>/Auto <n>.flac" (75 s, n = 1..8) in claude_test's folder of its MUSIC_DIR.
//   MS_URL=http://127.0.0.1:18194 node tests/e2e/audit/offline_auto.mjs [--engine=classic|dj]
// Writes only the queue of the test device. Account: claude_test.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ENGINE = (process.argv.find((a) => a.startsWith('--engine=')) || '=dj').split('=')[1];
const UP = new URL(process.env.MS_URL || 'http://127.0.0.1:18194');
const BIN = process.env.MS_LOCAL || join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/local-server/target/debug/ms-local');
const P = Number(process.env.MS_LOCAL_PORT || (ENGINE === 'dj' ? 47790 : 47810));
const SHOTS = process.env.MS_SHOTS || join(tmpdir(), 'ms-offline-shots'); mkdirSync(SHOTS, { recursive: true });
let ok = 0, bad = 0;
const check = (n, v, x = '') => { v ? ok++ : bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${n}${v ? '' : '  ' + JSON.stringify(x)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return v; await sleep(300); } };

let up = true; const socks = new Set();
const relay = net.createServer((c) => {
  if (!up) return c.destroy();
  const s = net.connect(Number(UP.port), UP.hostname);
  for (const x of [c, s]) { socks.add(x); x.on('error', () => {}); x.on('close', () => { socks.delete(x); c.destroy(); s.destroy(); }); }
  c.pipe(s); s.pipe(c);
});
await new Promise((r) => relay.listen(P + 9, '127.0.0.1', r));
const cable = (on) => { up = on; if (!on) for (const s of socks) s.destroy(); };
const dir = mkdtempSync(join(tmpdir(), 'ms-offa-'));
const app = spawn(BIN, [`http://127.0.0.1:${P + 9}`, dir, String(P)], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, MS_AUTO_OPUS: '1' } });
const enter = await new Promise((r) => app.stdout.once('data', (b) => r(String(b).trim())));
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
await page.addInitScript((e) => { if (!localStorage.getItem('ms_player_engine')) { localStorage.setItem('ms_player_engine', e); localStorage.setItem('ms_device_id', 'e2e-offauto-' + e); } }, ENGINE);
const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
const run = (f, a) => page.evaluate(f, a);
const st = () => run(() => fetch('/__local/status').then((r) => r.json()));
const post = (w, b) => run(([w, b]) => fetch('/__local/' + w, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.status), [w, b]);
const auto = async () => (await st()).pins.find((p) => p.kind === 'recent');
const files = async () => (await run(() => fetch('/__local/files').then((r) => r.json()))).tracks.map((t) => t[0]).sort();
const saved = () => run(() => fetch('/api/player/queue', { headers: { Authorization: 'Bearer ' + localStorage.getItem('ms_token'), 'X-Device-ID': localStorage.getItem('ms_device_id') } }).then((r) => r.json()).then((q) => [q.current_index, q.queue.map((t) => t.name), q.shuffle_order]));
const play = () => run(async () => {
  const base = document.querySelector('script[type=module][src*="app.js"]').src, imp = (n) => import(base.replace('app.js', n));
  const { store } = await imp('store.js'); const m = window.__eng = (await imp('player_active.js')).playerModuleNow();
  const a = m.getAudio ? m.getAudio() : m.audio; return { i: store.playerIndex, t: a.currentTime, d: a.duration, paused: a.paused, err: a.error && a.error.code };
});
const start = (ns) => run(async (ns) => {
  const base = document.querySelector('script[type=module][src*="app.js"]').src, imp = (n) => import(base.replace('app.js', n));
  (await imp('store.js')).store.playlistMode = null;
  await (await imp('upnext.js')).playTracks(ns.map((n) => ({ name: 'Auto ' + n, artist: 'ZZ Auto', type: 'track', duration_ms: 75000 })), 0, { allowed: true });
}, ns);
const stream = (quality, range = 'bytes=0-3') => run(async ([quality, range]) => {
  const base = document.querySelector('script[type=module][src*="app.js"]').src; const { streamToken } = await import(base.replace('app.js', 'api.js'));
  const r = await fetch(`/api/player/stream?name=Auto%204&artist=ZZ%20Auto&quality=${quality}&wait=1&token=${streamToken()}`, { headers: { Range: range } });
  return `${r.status} ${r.headers.get('content-type')} ${new TextDecoder().decode(await r.arrayBuffer())}`;
}, [quality, range]);

try {
  await page.goto(enter);
  await page.fill('#loginUser', 'claude_test'); await page.fill('#loginPass', 'TestPass2026!'); await page.keyboard.press('Enter');
  await page.waitForSelector('#appContainer', { state: 'visible' });
  await until(async () => (await st()).user, 10000);
  check('on by default, up to 5 GB', (await st()).settings.auto_gb === 5, (await st()).settings);

  await start([1, 2, 3, 4]);
  const all = await until(async () => { const f = await files(); return [1, 2, 3, 4].every((n) => f.includes('Auto ' + n)) && f; }, 60000);
  check('the queue comes to the device by itself', all, [await files(), await st()]);
  check('as Opus files', readdirSync(join(dir, 'files')).filter((f) => f.endsWith('.opus')).length >= 4, readdirSync(join(dir, 'files')));
  check('a standard stream is the stored one', /^206 audio\/ogg OggS/.test(await stream('standard')), await stream('standard'));
  check('the DJ / classic deck plays', await until(async () => { const p = await play(); return p.t > 1 && !p.paused; }, 20000), await play());

  cable(false);
  await until(async () => !(await st()).online, 30000);
  await run(() => window.__eng.nextTrack({ reason: 'user' }));
  const two = await until(async () => { const p = await play(); return p.i === 1 && p.t > 2 && !p.paused && p; }, 30000);
  check('without a connection the next one plays from Opus', two && Math.abs(two.d - 75) < 0.5, await play());
  await run(() => { const a = window.__eng.getAudio ? window.__eng.getAudio() : window.__eng.audio; a.currentTime = 40; });
  check('a seek lands where it should', await until(async () => { const p = await play(); return p.t > 41 && p.t < 50 && !p.err; }, 10000), await play());
  await run(() => { const a = window.__eng.getAudio ? window.__eng.getAudio() : window.__eng.audio; a.currentTime = 50; });
  check('its end goes on to the third', await until(async () => { const p = await play(); return p.i === 2 && p.t > 1 && !p.paused; }, 60000), await play());
  cable(true);
  await until(async () => (await st()).online, 40000);

  // Heard for 30 s: it stays when the space is short, a track that was only queued goes.
  await sleep(34000);
  const heard = await play();
  check('still on the third', heard.i === 2, heard);
  await start([5, 6]);
  await until(async () => String((await saved())[1]) === 'Auto 5,Auto 6', 20000);      // not the queue of the run before
  check('a new queue comes as well', await until(async () => { const f = await files(); return f.includes('Auto 5') && f.includes('Auto 6'); }, 40000), await files());
  check('the old one stays while there is room', ['Auto 1', 'Auto 2', 'Auto 3', 'Auto 4'].every((n) => all.includes(n)) && (await files()).length >= 6, await files());
  check('a lossless request goes to the server while it is there', !/Ogg/.test(await stream('lossless')), await stream('lossless'));
  cable(false);
  await until(async () => !(await st()).online, 30000);
  const middle = await stream('lossless', 'bytes=4000-4003');
  check('…and cut off, its middle is not taken from the Opus file', /^503/.test(middle), middle);
  check('loaded anew it is', /OggS/.test(await stream('lossless')), await stream('lossless'));
  cable(true);
  await until(async () => (await st()).online, 40000);
  const one = (await auto()).bytes / (await auto()).ready;
  await post('settings', { auto_gb: (one * 4.5) / 1024 ** 3 });
  const few = await until(async () => { const f = await files(); return f.length <= 4 && f; }, 10000);
  check('a smaller limit keeps the queue and what was heard', few && ['Auto 3', 'Auto 5', 'Auto 6'].every((n) => few.includes(n)), [few || await files(), await auto(), await saved()]);
  await post('settings', { auto_gb: 5 });

  await run(() => document.querySelector('[data-page="library"]').click()); await sleep(800);
  await page.locator('#libTabOfflineBtn').click(); await sleep(600);
  check('Library > Offline shows it', /Automatic[\s\S]*Opus 160k/.test(await page.locator('#offPins').innerText()), await page.locator('#pageOffline').innerText());
  await page.screenshot({ path: join(SHOTS, `auto-${ENGINE}.png`), fullPage: true });
  const fits = await run(() => document.documentElement.scrollWidth <= innerWidth);
  check('nothing sticks out of the phone', fits);

  // Lossless plays from the server; the connection goes and the middle has to come from the device.
  await run(() => localStorage.setItem('ms_stream_quality', 'lossless'));
  await start([2, 3]);
  await until(async () => { const p = await play(); return p.t > 3 && !p.paused; }, 20000);
  cable(false); await until(async () => !(await st()).online, 30000);
  await run(() => { const a = window.__eng.getAudio ? window.__eng.getAudio() : window.__eng.audio; Object.defineProperty(a, 'error', { configurable: true, get: () => ({ code: 2, message: 'cut' }) }); a.dispatchEvent(new Event('error')); delete a.error; });
  const on = await until(async () => { const p = await play(); return p.t > 5 && !p.paused && p; }, 15000);
  check('a cut server stream goes on from the stored file', on && on.i === 0 && on.t < 30, await play());
  cable(true); await until(async () => (await st()).online, 40000);
  await run(() => localStorage.setItem('ms_stream_quality', 'standard'));

  // Marked by hand: comes in its own quality, and is not the automatic part's business any more.
  await post('pin', { kind: 'track', id: 'zz auto\u0001auto 5', name: 'Auto 5', quality: 'mp3', tracks: [{ name: 'Auto 5', artist: 'ZZ Auto', type: 'track' }] });
  await until(async () => { const p = (await st()).pins.find((x) => x.kind === 'track'); return p && p.ready === 1 && !p.converting; }, 30000);
  await page.locator('.off-pin[data-kind="recent"] .off-pin-x').click();
  await page.locator('.dlg button', { hasText: 'Clear' }).click();
  check('marked in the small quality it is Opus too', /ogg/.test(await run(() => fetch('/__local/status').then((r) => r.json()).then((x) => x.small === 'opus' ? 'ogg' : ''))) && /Opus 160k/.test(await page.locator('.off-pin[data-kind="track"] .off-pin-meta').innerText()), await page.locator('#offPins').innerText());
  check('Clear leaves only what was marked', await until(async () => String(await files()) === 'Auto 5', 8000), await files());
  await page.locator('#offAuto').selectOption('0');
  await sleep(7000);
  check('Off keeps it empty', String(await files()) === 'Auto 5' && !(await auto()), await st());
  check('no page errors', !errors.length, errors);
} catch (e) { bad++; console.log('FAIL', String(e).slice(0, 500)); await page.screenshot({ path: join(SHOTS, `auto-${ENGINE}-error.png`) }).catch(() => {}); }
finally { await browser.close(); app.kill(); relay.close(); rmSync(dir, { recursive: true, force: true }); }
console.log(`auto/${ENGINE}: ${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
