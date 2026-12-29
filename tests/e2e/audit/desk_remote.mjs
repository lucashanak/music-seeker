// The DJ desk controlled from another device, in real Chromium browsers: a HOST (desktop,
// DJ engine, the music) and controllers (phone / tablet / desktop) of the same user.
// What is proved is measured on the host: its crossfade gains, its decks, its queue;
// latency from the controller's input event to the host's gain target, same wall clock.
//
// HERMETIC, as cue_remote.mjs: the TREE's backend on scratch data with a generated
// claude_test and three tones; no Navidrome, no production, no receiver, no YouTube.
//
//   flock /home/lucas/music-seeker/notes/impl/.prejimka.lock node tests/e2e/audit/desk_remote.mjs
//   MS_PORT (default 18181), MS_SHOTS (screenshot directory)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pw from '/home/lucas/music-seeker/node_modules/playwright/index.js';

const { chromium, devices } = pw;
const TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.MS_PORT || 18181);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = 'claude_test', PASS = 'TestPass2026!';
const SHOTS = process.env.MS_SHOTS || path.join(os.tmpdir(), 'ms-desk-remote-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`);
};
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(150);
  }
};

// ── the tree's backend on scratch data ──
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-desk-remote-'));
const APP = path.join(DIR, 'app');
for (const d of ['app', 'data', 'tmp', `music/${USER}/Tones`]) fs.mkdirSync(path.join(DIR, d), { recursive: true });
execFileSync('sh', ['-c', `tar -C "${TREE}" --exclude=.git --exclude=data --exclude=__pycache__ --exclude=node_modules --exclude=notes --exclude=screenshots -cf - . | tar -C "${APP}" -xf -`]);
const STAMP = String(Date.now());
for (const f of ['static/index.html', ...fs.readdirSync(path.join(APP, 'static/js')).filter((f) => f.endsWith('.js')).map((f) => `static/js/${f}`)]) {
  const p = path.join(APP, f);
  let s = fs.readFileSync(p, 'utf8');
  s = f.endsWith('.html') ? s.replaceAll('__CACHE_BUST__', STAMP) : s.replaceAll(".js'", `.js?v=${STAMP}'`);
  fs.writeFileSync(p, s);
}
// REAL MP3s: the analysis writes tags into the file, and WAV data under an .mp3 name stops
// decoding in Chromium once an ID3 header sits in front of it. No ffmpeg needed.
execFileSync('python3', ['-c', `
import sys, numpy as np, soundfile as sf
rate = 22050
t = np.arange(240 * rate) / rate
for name, hz in (('Tone Low', 440), ('Tone High', 1500), ('Tone Mid', 880)):
    sf.write(f'{sys.argv[1]}/{name}.mp3', (0.27 * np.sin(2 * np.pi * hz * t)).astype('float32'), rate, format='MP3')
`, path.join(DIR, `music/${USER}/Tones`)]);
const env = {
  ...process.env, DATA_DIR: path.join(DIR, 'data'), MUSIC_DIR: path.join(DIR, 'music'), TMPDIR: path.join(DIR, 'tmp'),
  NAVIDROME_URL: 'http://127.0.0.1:9', NAVIDROME_USER: '', NAVIDROME_PASSWORD: '', SLSKD_URL: 'http://127.0.0.1:9',
  LIDARR_URL: 'http://127.0.0.1:9', YTDLP_NO_UPDATE: '1', DESK_ICE_SERVERS: '',
};
execFileSync('python3', ['-c', `from app.services import auth; assert auth.create_user(${JSON.stringify(USER)}, ${JSON.stringify(PASS)})`], { cwd: APP, env });
const serverLog = path.join(DIR, 'server.log');
const out = fs.openSync(serverLog, 'a');
const server = spawn('python3', ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(PORT)], { cwd: APP, env, stdio: ['ignore', out, out] });
const browsers = [];
async function cleanup() {
  for (const b of browsers) await b.close().catch(() => {});
  server.kill();
  await sleep(500);
  fs.rmSync(DIR, { recursive: true, force: true });
}

// ── pages ──
function observe(settings) {
  if (!location.protocol.startsWith('http')) return;   // about:blank has no storage
  for (const [k, v] of Object.entries(settings)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
  const ids = new WeakMap(); let n = 0;
  const id = (x) => { if (!ids.has(x)) ids.set(x, ++n); return ids.get(x); };
  const edges = new Set();
  window.__edges = edges; window.__nodeId = id; window.__pcs = [];
  const P = AudioNode.prototype, oc = P.connect, od = P.disconnect;
  P.connect = function (dst, ...r) { const o = oc.call(this, dst, ...r); if (dst instanceof AudioNode) edges.add(id(this) + '>' + id(dst)); return o; };
  P.disconnect = function (...a) {
    const o = od.apply(this, a);
    if (a[0] instanceof AudioNode) edges.delete(id(this) + '>' + id(a[0]));
    else if (!a.length || typeof a[0] === 'number') for (const k of [...edges]) if (k.startsWith(id(this) + '>')) edges.delete(k);
    return o;
  };
  window.__targets = [];
  const st = AudioParam.prototype.setTargetAtTime;
  AudioParam.prototype.setTargetAtTime = function (v, ...r) { window.__targets.push({ v, t: performance.timeOrigin + performance.now() }); return st.call(this, v, ...r); };
  const Real = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...a) { const pc = new Real(...a); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Real.prototype;
}

async function session(deviceId, settings, context = {}) {
  const browser = await chromium.launch({ args: ['--autoplay-policy=user-gesture-required'] });
  browsers.push(browser);
  const ctx = await browser.newContext(context);
  await ctx.route('**/api/player/recommendations**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"recommendations":[],"tracks":[]}' }));
  await ctx.route('**/api/radio**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"tracks":[]}' }));
  const page = await ctx.newPage();
  const errors = [], signals = [], clientLog = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('request', (q) => {
    if (q.url().endsWith('/api/remote/signal')) signals.push(q.postDataJSON());
    if (q.url().endsWith('/api/player/client-log')) { const b = q.postDataJSON(); if (b && b.k === 'cuertc') clientLog.push(b); }
  });
  await page.addInitScript(observe, { ms_device_id: deviceId, ...settings });
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForSelector('#loginUser', { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.fill('#loginUser', USER);
  await page.fill('#loginPass', PASS);
  await page.click('button:has-text("Sign In")');
  await page.waitForFunction(() => { const l = document.querySelector('#loginScreen'); return l && getComputedStyle(l).display === 'none'; }, null, { timeout: 30000 });
  await page.evaluate(async () => {
    const v = [...document.scripts].map((s) => s.src).find((s) => /app\.js\?v=/.test(s)).split('?v=')[1];
    const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
    window.__m = { store: (await imp('store')).store, eng: await (await imp('player_active')).getPlayerModule(), cue: await imp('cuebus'), desk: await imp('djdesk') };
  });
  const desk = [];
  page.on('request', (q) => { if (q.url().endsWith('/api/remote/desk')) desk.push({ ...q.postDataJSON(), at: Date.now() }); });
  return { browser, ctx, page, errors, signals, clientLog, desk };
}

/** Level of each tone in the receiver's <audio> stream, 0..255 (byte spectrum peak). */
const heard = (page) => page.evaluate(async () => {
  const el = document.querySelector('#cueListenAudio');
  if (!el || !el.srcObject || !el.srcObject.getAudioTracks().length) return null;
  if (!window.__rx || window.__rx.stream !== el.srcObject) {
    const ctx = window.__rx ? window.__rx.ctx : new AudioContext();
    await ctx.resume();
    const an = ctx.createAnalyser(); an.fftSize = 4096; an.smoothingTimeConstant = 0;
    an.minDecibels = -90; an.maxDecibels = -10;
    ctx.createMediaStreamSource(el.srcObject).connect(an);
    window.__rx = { stream: el.srcObject, ctx, an };
    await new Promise((r) => setTimeout(r, 400));
  }
  const { an, ctx } = window.__rx;
  // Median of the samples: a steady tone shows, a single click (a tone starting, a concealed
  // packet on a loaded host) does not read as one.
  const seen = { low: [], high: [] };
  for (let i = 0; i < 9; i++) {
    const d = new Uint8Array(an.frequencyBinCount); an.getByteFrequencyData(d);
    for (const [k, hz] of [['low', 440], ['high', 1500]]) {
      const b = Math.round(hz * an.fftSize / ctx.sampleRate);
      seen[k].push(Math.max(...d.slice(b - 2, b + 3)));
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const mid = (a) => a.sort((x, y) => x - y)[a.length >> 1];
  return { low: mid(seen.low), high: mid(seen.high), paused: el.paused };
});
const LOUD = 120, QUIET = 40;


const hostState = (p) => p.evaluate(() => {
  const { eng, store, cue } = window.__m;
  const i = eng.deskInfo(), g = eng.deskGraph();
  const names = { A: i.items.A?.name || null, B: i.items.B?.name || null };
  return {
    open: store.deskOpen, active: i.active, mixing: i.mixing, level: i.mixLevel, loan: i.loan, index: i.index, manual: i.manual,
    names, gain: { A: g.nodes.A.gain.gain.value, B: g.nodes.B.gain.gain.value },
    paused: { A: g.els.A.paused, B: g.els.B.paused }, vol: { A: g.els.A.volume, B: g.els.B.volume },
    queue: store.playerQueue.map((t) => t.name), pfl: cue.cueSettings().pfl,
  };
});
const view = (p) => p.evaluate(() => {
  const q = (s) => document.querySelector(s);
  return {
    open: !!q('#djDesk.open'), remote: !!q('#djDesk.dd-remote'), lost: !!q('#djDesk.dd-lost'),
    link: q('#ddLink')?.hidden ? '' : q('#ddLink')?.textContent,
    blocked: q('#ddBlocked')?.hidden ? '' : q('#ddBlockedTitle')?.textContent,
    a: q('#ddDeckA .dd-name')?.textContent, b: q('#ddDeckB .dd-name')?.textContent,
    fader: Number(q('#ddXfader')?.value), elapsed: q('#ddDeckA .dd-elapsed')?.textContent,
    manual: q('#ddMode [data-v="manual"]')?.getAttribute('aria-checked') === 'true',
  };
});
/** What the controller must leave untouched, and whether it made a sound. */
const own = (p) => p.evaluate(() => ({
  queue: JSON.stringify(window.__m.store.playerQueue), index: window.__m.store.playerIndex,
  stored: JSON.stringify(Object.keys(localStorage).filter((k) => k.startsWith('ms_desk') || k === 'ms_cue' || k.startsWith('ms_dj')).sort().map((k) => [k, localStorage.getItem(k)])),
  sounding: [...document.querySelectorAll('audio')].filter((a) => a.id !== 'cueListenAudio' && !a.paused).length,
}));
const layout = (p) => p.evaluate(() => {
  const main = document.querySelector('#ddMain'), W = innerWidth;
  const box = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
  const wide = [...document.querySelectorAll('#djDesk button, #djDesk input, #djDesk select')].filter((e) => e.offsetParent && e.getBoundingClientRect().right > W + 1).map((e) => e.id || e.textContent.trim().slice(0, 20));
  return { page: document.documentElement.scrollWidth <= W, main: main.scrollWidth <= main.clientWidth + 1, wide, fader: box('#ddXfader'), mix: box('#ddMixNow'), h: innerHeight };
});
/** One trivial request, timed: how long the server makes anything wait right now. */
const probe = async () => { const t = performance.now(); await fetch(BASE + '/api/version').then((r) => r.text()); return performance.now() - t; };
/** This device plays its own queue; what it was before the desk. */
async function playLocal(p) {
  await p.mouse.click(200, 10);
  await p.evaluate(async () => {
    const { store, eng } = window.__m;
    store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
    store.playerQueue = ['Tone Mid', 'Tone Low', 'Tone High'].map((name) => ({ name, artist: 'Tones', type: 'track' }));
    store.playerIndex = 0;
    await eng.loadAndPlay();
  });
  const playing = await until(async () => (await own(p)).sounding > 0);
  check('it is playing before it opens the desk', !!playing);
  return own(p);
}
/** Silent while controlling, whatever is pressed; its queue kept; nothing resumes on leaving. */
async function staysSilent(who, s, before) {
  check(`${who}: its player was paused on entry`, (await own(s.page)).sounding === 0, await own(s.page));
  await s.page.evaluate(() => {
    document.querySelector('#playerPlayPause').click();
    for (const a of ['play', 'next', 'prev', 'play']) window._androidMediaAction?.(a);
    window.__m.eng.resumePlayback?.();
    for (const a of document.querySelectorAll('audio')) if (a.id !== 'cueListenAudio' && a.src) a.play().catch(() => {});
  });
  await sleep(2500);
  const during = await own(s.page);
  check(`${who}: nothing starts it`, during.sounding === 0, during);
  check(`${who}: its queue is untouched`, during.queue === before.queue && during.index === before.index, [before, during]);
  await s.page.click('#ddClose');
  await sleep(2500);
  check(`${who}: leaving does not resume by itself`, (await own(s.page)).sounding === 0, await own(s.page));
}
const openFromDevices = async (p) => {
  await until(() => p.evaluate(() => window.__m.store.remoteDevices['e2e-desk-host']?.desk_host), 25000);
  await sleep(500);
  await p.evaluate(() => document.querySelector('#playerDevicesBtn').click());
  const sel = '[data-remote-action="desk"][data-remote-id="e2e-desk-host"]';
  await p.waitForSelector(sel, { state: 'attached', timeout: 20000 }).catch(async (e) => {
    console.log('# devices panel:', await p.evaluate(() => JSON.stringify({ html: document.querySelector('#remoteDevicesPanel')?.outerHTML?.slice(0, 1500), devices: window.__m.store.remoteDevices })));
    throw e;
  });
  await p.evaluate((s) => document.querySelector(s).click(), sel);
  return until(async () => { const v = await view(p); return v.remote && !v.blocked && !!v.a; });
};
/** Slider position (0..1000) for a mix amount `t` away from the live deck. */
const at = (from, t) => Math.round((from === 'A' ? t : 1 - t) * 1000);
const setFader = (p, value) => p.evaluate((v) => {
  const f = document.querySelector('#ddXfader');
  f.value = String(v);
  const t = performance.timeOrigin + performance.now();
  f.dispatchEvent(new Event('input', { bubbles: true }));
  return t;
}, value);
const endFader = (p) => p.evaluate(() => document.querySelector('#ddXfader').dispatchEvent(new Event('change', { bubbles: true })));
/** A real touch drag along the crossfader, from its live end to `t` of the way. */
async function touchDrag(s, from, t, steps = 20, lift = true) {
  await s.page.locator('#ddXfader').scrollIntoViewIfNeeded();
  const r = await s.page.locator('#ddXfader').boundingBox();
  const thumb = 44, x = (f) => r.x + thumb / 2 + f * (r.width - thumb), y = r.y + r.height / 2;
  const a = from === 'A' ? 0 : 1, b = from === 'A' ? t : 1 - t;
  const cdp = await s.ctx.newCDPSession(s.page);
  const touch = (type, px) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y }] });
  await touch('touchStart', x(a));
  for (let i = 1; i <= steps; i++) { await touch('touchMove', x(a + (b - a) * i / steps)); await sleep(30); }
  if (lift) await touch('touchEnd');
  return () => touch('touchEnd');
}
const stat = (ms) => {
  const s = [...ms].sort((a, b) => a - b);
  return { n: s.length, median: Math.round(s[s.length >> 1] * 10) / 10, p95: Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] * 10) / 10, max: Math.round(s.at(-1) * 10) / 10 };
};

try {
  if (!await until(() => fetch(BASE + '/api/version').then((r) => r.ok).catch(() => false), 60000)) {
    throw new Error('backend did not start:\n' + fs.readFileSync(serverLog, 'utf8').slice(-2000));
  }
  console.log(`# tree ${TREE} on ${BASE}, load ${os.loadavg().map((l) => l.toFixed(1)).join(' ')}`);
  const host = await session('e2e-desk-host', { ms_player_engine: 'dj', ms_dj_smart_queue: 'off' }, { viewport: { width: 1280, height: 900 } });
  const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: devices['Pixel 5'].userAgent };
  const phone = await session('e2e-desk-phone', { ms_player_engine: 'classic' }, PHONE);
  // The tracks have BPM before anything plays, as in a library that has been played before.
  await host.page.evaluate(async () => {
    const v = [...document.scripts].map((s) => s.src).find((s) => /app\.js\?v=/.test(s)).split('?v=')[1];
    const { apiJson } = await import(`/static/js/api.js?v=${v}`);
    for (const n of ['Tone Low', 'Tone High', 'Tone Mid']) await apiJson(`/api/bpm/track?name=${encodeURIComponent(n)}&artist=Tones`).catch(() => {});
  });
  await host.page.mouse.click(640, 10);
  await host.page.evaluate(() => {
    const { store, eng } = window.__m;
    store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
    store.playerQueue = ['Tone Low', 'Tone High', 'Tone Mid', 'Tone Low', 'Tone High'].map((name) => ({ name, artist: 'Tones', type: 'track' }));
    store.playerIndex = 0;
    return eng.loadAndPlay();
  });
  await sleep(2500);
  check('no desk message without a controller', host.desk.length === 0, host.desk.length);

  // ── attach: offered on the phone, the host's desk opens by itself ──
  const mine = await own(phone.page);
  check('the host is offered to the phone', !!await until(() => phone.page.evaluate(() => Object.values(window.__m.store.remoteDevices).some((d) => d.desk_host && d.playing)), 25000));
  await phone.page.evaluate(() => window.__m.desk.openDesk());
  const chooser = await view(phone.page);
  check('opening the desk on the idle phone offers the host', /^Control the desk on /.test(chooser.blocked), chooser);
  await phone.page.screenshot({ path: path.join(SHOTS, 'desk-remote-phone-offer.png') });
  await phone.page.tap('#ddControlBtn');
  check('the phone shows the host desk', !!await until(async () => { const v = await view(phone.page); return v.remote && !v.blocked && v.a === 'Tone Low'; }), await view(phone.page));
  const h0 = await hostState(host.page);
  check('the host desk was opened remotely and says by whom', h0.open && /Controlled by/.test(await host.page.textContent('#ddRemoteBadge')), h0.open);
  const t1 = await view(phone.page);
  await sleep(1500);
  const t2 = await view(phone.page);
  check('the position runs on the phone', t1.elapsed !== t2.elapsed, [t1.elapsed, t2.elapsed]);

  // ── load from the list ──
  await phone.page.locator('#ddQueue .dd-row[data-qi="1"] [data-act="more"]').tap();   // Load is behind ⋯ on a phone
  await phone.page.locator('#ddQueue .dd-row[data-qi="1"] [data-act="load"]').tap();
  const loaded = await until(async () => { const s = await hostState(host.page); return s.loan && s.names[s.loan] === 'Tone High' && !s.paused[s.loan] ? s : null; });
  check('Load on the phone puts the track on the host\'s free deck', !!loaded, await hostState(host.page));
  check('the lent deck is silent in the master', !!loaded && loaded.gain[loaded.loan] < 0.001, loaded?.gain);
  const from = loaded.active, to = loaded.loan;
  check('the phone shows it on that deck', !!await until(async () => (await view(phone.page))[to.toLowerCase()] === 'Tone High'));

  // ── crossfader drag from the phone, on the host's real gains ──
  await touchDrag(phone, from, 0.35);
  await sleep(800);
  const mid = await hostState(host.page);
  check('a touch drag on the phone starts and drives the mix', mid.mixing && mid.level > 0.2 && mid.level < 0.5, mid);
  check('equal-power gains on the host', Math.abs(mid.gain[to] - Math.sin(mid.level * Math.PI / 2)) < 0.03 && Math.abs(mid.gain[from] - Math.cos(mid.level * Math.PI / 2)) < 0.03, mid.gain);
  const vm = await view(phone.page);
  check('the phone fader rests where the host is', Math.abs(vm.fader - at(from, mid.level)) <= 2, [vm.fader, at(from, mid.level)]);
  await phone.page.screenshot({ path: path.join(SHOTS, 'desk-remote-phone-mix.png') });

  // ── latency: single moves, then a 60 Hz drag ──
  // Not while the server is still analysing the tones the host queued (its interpreter is
  // then held for hundreds of ms, and values that old are refused by design).
  let calm = 0;
  await until(async () => { calm = await probe() < 60 ? calm + 1 : 0; return calm >= 40; }, 120000);
  const stalls = [];
  const probing = setInterval(() => probe().then((ms) => stalls.push(ms)).catch(() => {}), 100);
  const single = [], drag = [];
  let refused = 0;
  phone.page.on('response', (r) => { if (r.url().endsWith('/api/remote/desk') && r.status() === 409) refused++; });
  for (let i = 0; i < 40; i++) {
    const amount = 0.2 + (i % 2 ? 0.3 : 0.05) + i * 0.002;
    await host.page.evaluate(() => { window.__targets.length = 0; });
    const sent = await setFader(phone.page, at(from, amount));
    await sleep(120);
    const want = Math.sin(at(from, amount) / 1000 * (from === 'A' ? 1 : -1) * Math.PI / 2 + (from === 'A' ? 0 : Math.PI / 2));
    const hit = await host.page.evaluate((w) => window.__targets.find((x) => Math.abs(x.v - w) < 1e-9), want);
    if (hit) single.push(hit.t - sent);
  }
  await endFader(phone.page);
  await sleep(300);
  for (let i = 0; i < 90; i++) {
    const v = at(from, 0.2 + (i % 45) * 0.01);
    await host.page.evaluate(() => { window.__targets.length = 0; });
    const sent = await setFader(phone.page, v);
    await sleep(16);
    const want = Math.sin((from === 'A' ? v / 1000 : 1 - v / 1000) * Math.PI / 2);
    await sleep(30);
    const hit = await host.page.evaluate((w) => window.__targets.find((x) => Math.abs(x.v - w) < 1e-9), want);
    if (hit) drag.push(hit.t - sent);
  }
  await setFader(phone.page, at(from, 0.4));
  await endFader(phone.page);
  clearInterval(probing);
  console.log(`# server while measuring: trivial request max ${Math.max(...stalls).toFixed(0)} ms, ${stalls.filter((m) => m > 100).length}/${stalls.length} over 100 ms`);
  console.log('# latency phone input → host gain, single moves (ms):', JSON.stringify(stat(single)));
  console.log('# latency phone input → host gain, during a drag (ms):', JSON.stringify(stat(drag)));
  console.log(`# applied within the sampling window: ${single.length}/40 single, ${drag.length}/90 dragging; refused as stale by the server: ${refused}`);
  check('fader latency: p95 under 150 ms', single.length >= 36 && stat(single).p95 < 150, stat(single));
  const perSec = (() => { const c = phone.desk.filter((m) => m.kind === 'ctl'); return c.reduce((m, x) => Math.max(m, c.filter((y) => y.at >= x.at && y.at < x.at + 1000).length), 0); })();
  check('fader messages are coalesced to about 25 a second', perSec > 0 && perSec <= 27, perSec);
  await sleep(400);

  // ── host → controller ──
  await setFader(host.page, at(from, 0.6));
  check('a move on the host shows on the phone', !!await until(async () => Math.abs((await view(phone.page)).fader - at(from, 0.6)) <= 2), (await view(phone.page)).fader);
  await host.page.click('#ddMode [data-v="manual"]');
  check('manual mode on the host shows on the phone', !!await until(async () => (await view(phone.page)).manual));
  await phone.page.locator('#ddMode [data-v="auto"]').tap();
  check('and the phone switches it back', !!await until(async () => !(await hostState(host.page)).manual));

  // ── a second controller (tablet), same time ──
  const tablet = await session('e2e-desk-tablet', { ms_player_engine: 'classic' }, { viewport: { width: 1024, height: 768 }, hasTouch: true });
  check('a tablet joins from the Devices panel', !!await openFromDevices(tablet.page), await view(tablet.page));
  await setFader(tablet.page, at(from, 0.3));
  await endFader(tablet.page);
  check('the last move wins and both others follow', !!await until(async () => {
    const h = await hostState(host.page), p = await view(phone.page);
    return Math.abs(h.level - 0.3) < 0.002 && Math.abs(p.fader - at(from, 0.3)) <= 2;
  }), [await hostState(host.page), await view(phone.page)]);
  for (const [name, s] of [['tablet', tablet], ['phone', phone]]) {
    const l = await layout(s.page);
    check(`${name}: nothing overflows sideways`, l.page && l.main && !l.wide.length, l);
    check(`${name}: crossfader and Mix now are on screen`, l.fader.bottom <= l.h && l.mix.bottom <= l.h && l.fader.y >= 0, l);
  }
  const pl = await layout(phone.page);
  check('phone: thumb sized', pl.fader.h >= 44 && pl.mix.h >= 48 && pl.fader.w >= 250, pl);
  const tl = await layout(tablet.page);
  check('touch tablet: thumb sized', tl.fader.h >= 44 && tl.mix.h >= 48 && tl.fader.w >= 400, tl);
  await tablet.page.screenshot({ path: path.join(SHOTS, 'desk-remote-tablet.png') });
  await tablet.page.click('#ddClose');

  // ── headphones on the same phone, at the same time ──
  await host.page.click('#ddCueSetupBtn');
  await host.page.click('.cuesetup-mode:has(input[value="remote"])');
  await until(() => host.page.evaluate(() => [...document.querySelectorAll('#cuesetupRemote option')].some((o) => o.value === 'e2e-desk-phone')));
  await host.page.selectOption('#cuesetupRemote', 'e2e-desk-phone');
  await host.page.click('.cuesetup-primary');
  const bar = () => phone.page.evaluate(() => document.querySelector('#cueListen')?.dataset.phase || null);
  check('the phone is offered the headphones over the remote desk', !!await until(async () => await bar() === 'ringing'), await bar());
  await phone.page.tap('#cueListen [data-r="listen"]');
  check('and listens', !!await until(async () => await bar() === 'live'), await bar());
  await phone.page.locator(`#ddDeck${to} [data-act="pfl"]`).tap();
  check('PFL from the phone reaches the host', !!await until(async () => (await hostState(host.page)).pfl[to] === true));
  const ear = await until(async () => { const h = await heard(phone.page); return h && h.high > 120 ? h : null; });
  check('the phone hears the cued deck while controlling', !!ear, ear || await heard(phone.page));
  await phone.page.screenshot({ path: path.join(SHOTS, 'desk-remote-phone-headphones.png') });

  // ── the connection is cut in mid-mix ──
  const before = await hostState(host.page);
  await phone.page.route('**/api/remote/**', (r) => r.abort());
  await phone.ctx.setOffline(true);
  await phone.page.evaluate(() => window.__m.store.remoteEventSource?.close());
  check('the phone says it is disconnected', !!await until(async () => (await view(phone.page)).lost, 8000), await view(phone.page));
  const inert = await phone.page.evaluate(() => getComputedStyle(document.querySelector('#ddXfader')).pointerEvents);
  check('its controls are inert', inert === 'none', inert);
  await phone.page.screenshot({ path: path.join(SHOTS, 'desk-remote-phone-disconnected.png') });
  const sentCut = phone.desk.filter((m) => m.kind === 'ctl' || m.kind === 'act').length;
  await setFader(phone.page, at(from, 0.9));
  await sleep(3000);
  const during = await hostState(host.page);
  check('the host keeps playing and the mix stays where it is', during.mixing && Math.abs(during.level - before.level) < 0.001 && !during.paused.A && !during.paused.B, [before.level, during]);
  await phone.ctx.setOffline(false);
  await phone.page.unroute('**/api/remote/**');
  await phone.page.evaluate(() => window.dispatchEvent(new Event('online')));
  check('it comes back with the host state', !!await until(async () => { const v = await view(phone.page); return !v.lost && /^Controlling/.test(v.link) && Math.abs(v.fader - at(from, before.level)) <= 2; }, 40000), await view(phone.page));
  await sleep(1000);
  const afterCut = await hostState(host.page);
  check('nothing jumped and nothing was replayed', Math.abs(afterCut.level - before.level) < 0.001 && phone.desk.filter((m) => m.kind === 'ctl' || m.kind === 'act').length === sentCut, [afterCut.level, before.level]);

  // ── the link goes with a finger on the fader: the NEXT drag must work ──
  await phone.page.evaluate(() => document.querySelector('#ddXfader').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await setFader(phone.page, at(from, before.level));
  await sleep(300);
  await phone.page.route('**/api/remote/**', (r) => r.abort());
  await phone.ctx.setOffline(true);
  await phone.page.evaluate(() => window.__m.store.remoteEventSource?.close());
  await until(async () => (await view(phone.page)).lost, 8000);
  await phone.page.evaluate(() => document.querySelector('#ddXfader').dispatchEvent(new PointerEvent('pointerup', { bubbles: true })));
  await phone.ctx.setOffline(false);
  await phone.page.unroute('**/api/remote/**');
  await phone.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(async () => { const v = await view(phone.page); return !v.lost && /^Controlling/.test(v.link); }, 40000);
  await setFader(phone.page, at(from, 0.55));
  await endFader(phone.page);
  check('the drag after a cut-off drag moves the host', !!await until(async () => Math.abs((await hostState(host.page)).level - 0.55) < 0.002, 5000), (await hostState(host.page)).level);
  check('a deck without art shows no broken image', await phone.page.evaluate(() => [...document.querySelectorAll('.dd-art:not([src])')].every((e) => getComputedStyle(e).visibility === 'hidden')));

  // ── Mix now ──
  await setFader(phone.page, at(from, 1));
  await endFader(phone.page);
  check('the phone finishes the hand mix', !!await until(async () => { const s = await hostState(host.page); return !s.mixing && s.index === 1 && s.active === to; }), await hostState(host.page));
  await sleep(1500);
  await phone.page.locator('#ddMixNow').tap();
  check('Mix now from the phone starts the host transition', !!await until(async () => (await hostState(host.page)).index === 2), await hostState(host.page));

  // ── the controller stayed silent and untouched ──
  const now = await own(phone.page);
  check('the phone made no sound of its own', now.sounding === 0, now.sounding);
  check('its queue and saved desk settings are untouched', now.queue === mine.queue && now.index === mine.index && now.stored === mine.stored, { mine, now });
  const master = await hostState(host.page);
  check('the host decks are at the master level', master.vol.A === master.vol.B, master.vol);

  // ── desktop as controller, while it is PLAYING its own queue (DJ engine) ──
  const desktop = await session('e2e-desk-desktop', { ms_player_engine: 'dj' }, { viewport: { width: 1280, height: 900 } });
  const dPlayed = await playLocal(desktop.page);
  check('a desktop controls it from the Devices panel', !!await openFromDevices(desktop.page), await view(desktop.page));
  const dl = await layout(desktop.page);
  check('desktop: nothing overflows sideways', dl.page && dl.main && !dl.wide.length, dl);
  await desktop.page.screenshot({ path: path.join(SHOTS, 'desk-remote-desktop.png') });
  await staysSilent('desktop (DJ engine)', desktop, dPlayed);

  // ── and a phone that was playing (classic engine) ──
  const busy = await session('e2e-desk-busyphone', { ms_player_engine: 'classic' }, PHONE);
  const bPlayed = await playLocal(busy.page);
  check('a playing phone takes over the desk from the Devices panel', !!await openFromDevices(busy.page), await view(busy.page));
  await staysSilent('phone (classic engine)', busy, bPlayed);

  // ── a command sent TO a device that is showing this desk: the desk closes, it is obeyed ──
  const senders = [];
  for (const [who, s, id] of [['desktop (DJ engine)', desktop, 'e2e-desk-desktop'], ['phone (classic engine)', busy, 'e2e-desk-busyphone']]) {
    const sender = await session(`${id}-sender`, { ms_player_engine: 'classic' }, { viewport: { width: 1024, height: 768 } });
    await playLocal(sender.page);
    check(`${who}: back on the desk, silent`, !!await openFromDevices(s.page) && !!await until(async () => (await own(s.page)).sounding === 0), await own(s.page));
    await sender.page.evaluate(() => { document.querySelector('#remoteDevicesPanel')?.classList.remove('open'); document.querySelector('#playerDevicesBtn').click(); });
    const btn = `[data-remote-action="transfer"][data-remote-id="${id}"]`;
    await sender.page.waitForSelector(btn, { state: 'attached', timeout: 20000 });
    await sender.page.evaluate((b) => document.querySelector(b).click(), btn);
    const got = await until(async () => { const o = await own(s.page); return o.sounding > 0 && !(await view(s.page)).open ? o : null; });
    check(`${who}: "Send to" closes the desk and the music plays there`, !!got, { own: await own(s.page), view: await view(s.page) });
    check(`${who}: what plays is what was sent`, await s.page.evaluate(() => document.querySelector('#playerTitle')?.textContent) === 'Tone Mid'
      && await s.page.evaluate(() => window.__m.store.playerQueue[0]?.name) === 'Tone Mid');

    check(`${who}: on the desk again`, !!await openFromDevices(s.page) && !!await until(async () => (await own(s.page)).sounding === 0), await own(s.page));
    await sender.page.evaluate(async (target) => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const { apiJson } = await import(`/static/js/api.js?v=${v}`);
      await apiJson('/api/remote/command', { method: 'POST', body: { target_device_id: target, action: 'play' } });
    }, id);
    check(`${who}: a remote Play closes the desk and plays`, !!await until(async () => (await own(s.page)).sounding > 0 && !(await view(s.page)).open), { own: await own(s.page), view: await view(s.page) });
    await s.page.evaluate(() => window.__m.eng.audio?.pause?.());
    senders.push(sender);
    await sender.browser.close(); // the next round needs a device that controls nothing
  }

  // ── closing on the host ends it visibly; no traffic afterwards ──
  await host.page.click('#ddClose');
  check('the phone is told the desk was closed', !!await until(async () => (await view(phone.page)).blocked === 'Desk control ended', 8000), await view(phone.page));
  await phone.page.click('#ddClose');
  const n = host.desk.length;
  await sleep(2500);
  check('no desk traffic once nobody is attached', host.desk.length === n, host.desk.length - n);
  check('no page errors', [host, phone, tablet, desktop, busy, ...senders].every((s) => !s.errors.length), [host, phone, tablet, desktop, busy, ...senders].map((s) => s.errors));
} catch (e) {
  failed++;
  console.log('FAIL (threw)', e.stack || e);
} finally {
  await cleanup();
}
console.log(`\n${passed} passed, ${failed} failed, load ${os.loadavg().map((l) => l.toFixed(1)).join(' ')}`);
process.exit(failed ? 1 : 0);
