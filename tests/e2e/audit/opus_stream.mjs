// A FLAC of the library reaches a Chromium page as Opus 160k: prefetch, ranges, seek, both engines.
// Backend and music as in offline_auto.mjs: MS_URL=http://127.0.0.1:18194 node tests/e2e/audit/opus_stream.mjs
import { chromium } from 'playwright';
const URL0 = process.env.MS_URL || 'http://127.0.0.1:18194';
let ok = 0, bad = 0; const check = (n, v, x = '') => { v ? ok++ : bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${n}${v ? '' : '  ' + JSON.stringify(x)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(250); } };
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
await Promise.all(['dj', 'classic'].map(async (engine) => {
  const p = await (await b.newContext()).newPage();
  await p.addInitScript((e) => { localStorage.setItem('ms_player_engine', e); localStorage.setItem('ms_device_id', 'e2e-opus-' + e); }, engine);
  const got = []; p.on('response', (r) => { if (/player\/stream\?/.test(r.url())) got.push([/Auto\+\d|Auto%20\d/.exec(r.url())?.[0].slice(-1), r.status(), r.headers()['content-type'], /wait=1/.test(r.url())]); });
  await p.goto(URL0); await p.fill('#loginUser', 'claude_test'); await p.fill('#loginPass', 'TestPass2026!'); await p.keyboard.press('Enter');
  await p.waitForSelector('#appContainer', { state: 'visible' }); await sleep(1500);
  const play = () => p.evaluate(async () => { const base = document.querySelector('script[type=module][src*="app.js"]').src, imp = (n) => import(base.replace('app.js', n)); const { store } = await imp('store.js'); const m = (await imp('player_active.js')).playerModuleNow(); const a = window.__a = m.getAudio ? m.getAudio() : m.audio; return { i: store.playerIndex, t: a.currentTime, d: a.duration, paused: a.paused }; });
  await p.evaluate(async () => { const base = document.querySelector('script[type=module][src*="app.js"]').src, imp = (n) => import(base.replace('app.js', n)); (await imp('store.js')).store.playlistMode = null; await (await imp('upnext.js')).playTracks([6, 7, 8].map((n) => ({ name: 'Auto ' + n, artist: 'ZZ Auto', type: 'track', duration_ms: 75000 })), 0, { allowed: true }); });
  check(`${engine}: plays`, await until(async () => { const s = await play(); return s.t > 1 && !s.paused; }), await play());
  check(`${engine}: the prefetched next one is Opus`, await until(() => got.some((g) => g[3] && g[2] === 'audio/ogg')), got);
  await p.evaluate(() => { window.__a.currentTime = 50; });
  const second = await until(async () => { const s = await play(); return s.i === 1 && s.t > 2 && !s.paused && s; }, 50000);
  check(`${engine}: goes on to it, full length`, second && Math.abs(second.d - 75) < 0.5, await play());
  await p.evaluate(() => { window.__a.currentTime = 30; });
  check(`${engine}: a seek in it lands`, await until(async () => { const s = await play(); return s.t > 31 && s.t < 38; }, 8000), await play());
  check(`${engine}: no failed stream`, !got.some((g) => g[1] >= 400), got);
}));
await b.close(); console.log(`${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
