// Headphones on another device: two real Chromium browsers, two devices of claude_test.
// The SENDER (desktop, DJ engine) has the desk open; the RECEIVER (phone viewport,
// classic engine) taps Listen. What is proved is measured, not read from element state:
//   - on the receiver, an AnalyserNode on the <audio>'s own MediaStream: the level at
//     each test tone's frequency (deck A plays 440 Hz, deck B holds 1500 Hz);
//   - on the sender, the engine's master analyser (cuebus._debugTaps) and the audio
//     graph's edges (AudioNode.connect/disconnect observed, originals called).
//
// HERMETIC: it starts its own copy of the TREE's backend (uvicorn on 127.0.0.1) with a
// scratch DATA_DIR holding a freshly made claude_test and a scratch MUSIC_DIR holding
// two generated tones. No Navidrome, no production host, no receiver, no YouTube.
// Everything scratch is deleted at the end. MS_PORT picks the port (default 18094).
//
//   flock /home/lucas/music-seeker/notes/impl/.prejimka.lock node tests/e2e/audit/cue_remote.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pw from '/home/lucas/music-seeker/node_modules/playwright/index.js';

const { chromium, devices } = pw;
const TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.MS_PORT || 18094);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = 'claude_test', PASS = 'TestPass2026!';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`);
};

// ── the tree's backend on scratch data ──
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-cue-remote-'));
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
// PCM WAV under an .mp3 name: the player only globs flac/mp3/opus/m4a, serves an .mp3 as it
// is, and Chromium probes the content. No ffmpeg needed on the test host.
function tone(hz, seconds = 240, rate = 22050) {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + i * 2);
  return b;
}
for (const [name, hz] of [['Tone Low', 440], ['Tone High', 1500]]) {
  fs.writeFileSync(path.join(DIR, `music/${USER}/Tones/${name}.mp3`), tone(hz));
}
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
  return { browser, page, errors, signals, clientLog };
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

/** The sender's own master: tone levels and the edges into the destination. */
const master = (page) => page.evaluate(async () => {
  const g = window.__m.eng.deskGraph();
  if (!window.__mx) {
    const an = g.ctx.createAnalyser(); an.fftSize = 4096; an.smoothingTimeConstant = 0; an.minDecibels = -90; an.maxDecibels = -10;
    g.master.connect(an);
    window.__mx = an;
  }
  await new Promise((r) => setTimeout(r, 400));
  const an = window.__mx, max = { low: 0, high: 0 };
  for (let i = 0; i < 6; i++) {
    const d = new Uint8Array(an.frequencyBinCount); an.getByteFrequencyData(d);
    for (const [k, hz] of [['low', 440], ['high', 1500]]) {
      const b = Math.round(hz * an.fftSize / g.ctx.sampleRate);
      for (let j = b - 2; j <= b + 2; j++) max[k] = Math.max(max[k], d[j]);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const d = g.ctx.destination;
  const own = window.__nodeId(g.master) + '>' + window.__nodeId(d);
  return {
    ...max, toDest: window.__edges.has(own),
    // every other edge that ends in the speakers
    others: [...window.__edges].filter((e) => e !== own && e.endsWith('>' + window.__nodeId(d))),
    channels: `${d.channelCount}/${d.channelCountMode}/${d.channelInterpretation}`,
    volume: window.__m.store.playerVolume,
  };
});

const listenText = (page) => page.evaluate(() => {
  const b = document.querySelector('#cueListen');
  return b ? { phase: b.dataset.phase, text: b.querySelector('[data-r="text"]').textContent } : null;
});
const pcStates = (page) => page.evaluate(() => window.__pcs.map((p) => p.connectionState));
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(200);
  }
};
const toasted = (page, text) => until(() => page.evaluate((t) => document.body.innerText.includes(t), text), 12000);

try {
  if (!await until(() => fetch(BASE + '/api/version').then((r) => r.ok).catch(() => false), 60000)) {
    throw new Error('backend did not start:\n' + fs.readFileSync(serverLog, 'utf8').slice(-2000));
  }
  console.log(`# tree ${TREE} on ${BASE}, load ${os.loadavg().map((l) => l.toFixed(1)).join(' ')}`);
  const tx = await session('e2e-cue-desk', { ms_player_engine: 'dj', ms_dj_smart_queue: 'off' }, { viewport: { width: 1280, height: 900 } });
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: devices['Pixel 5'].userAgent };
  let rx = await session('e2e-cue-phone', { ms_player_engine: 'classic' }, phone);

  // ── the desk plays A, and the cue mode is chosen through the real dialog ──
  await tx.page.mouse.click(640, 10);
  await tx.page.evaluate(() => {
    const { store, eng, desk } = window.__m;
    store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
    store.playerQueue = [{ name: 'Tone Low', artist: 'Tones', type: 'track' }, { name: 'Tone High', artist: 'Tones', type: 'track' }];
    store.playerIndex = 0;
    eng.loadAndPlay();
    return desk.openDesk();
  });
  await tx.page.waitForTimeout(2000);
  const before = await master(tx.page);
  check('sender master plays the live tone', before.low > LOUD && before.high < QUIET && before.toDest, before);

  const pickRemote = async () => {
    await tx.page.click('#ddCueSetupBtn');
    await tx.page.click('.cuesetup-mode:has(input[value="remote"])');
    await until(() => tx.page.evaluate(() => [...document.querySelectorAll('#cuesetupRemote option')].some((o) => o.value === 'e2e-cue-phone')));
    await tx.page.selectOption('#cuesetupRemote', 'e2e-cue-phone');
    await tx.page.click('.cuesetup-primary');
  };
  await pickRemote();
  const ring = await until(() => listenText(rx.page));
  check('receiver shows the offer', !!ring && ring.phase === 'ringing' && /^Headphones for Device e2e-cu/.test(ring.text), ring);
  check('nothing plays and no connection exists before the tap',
    (await rx.page.evaluate(() => !document.querySelector('#cueListenAudio') && window.__pcs.length === 0))
    && (await tx.page.evaluate(() => window.__pcs.length)) === 0);
  const note = () => tx.page.textContent('#ddCueNote');
  check('desk note says to tap Listen', /tap Listen there/.test(await note()), await note());

  await rx.page.tap('#cueListen [data-r="listen"]');
  check('both ends connect', !!await until(async () => (await listenText(rx.page))?.phase === 'live' && (await pcStates(tx.page)).includes('connected')),
    { rx: await listenText(rx.page), tx: await pcStates(tx.page) });

  const silent = await heard(rx.page);
  check('cue off: the receiver hears silence', !!silent && !silent.paused && silent.low < QUIET && silent.high < QUIET, silent);

  // Load the second tone on the free deck: the desk turns its PFL on.
  await tx.page.click('#ddQueue .dd-row[data-qi="1"] [data-act="load"]');
  await tx.page.waitForTimeout(2500);
  const cued = await heard(rx.page);
  check('cued track arrives, the master does not (mix = cue)', cued.high > LOUD && cued.low < QUIET, cued);
  const during = await master(tx.page);
  check('sender master unchanged while sending', during.low > LOUD && during.high < QUIET && during.toDest
    && during.others.length === 0
    && during.channels === before.channels && during.volume === before.volume, { before, during });

  const setMix = (v) => tx.page.$eval('#ddCueMix', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, v);
  await setMix('100');
  await tx.page.waitForTimeout(800);
  const mst = await heard(rx.page);
  check('mix = master: the receiver hears the live tone instead', mst.low > LOUD && mst.high < QUIET, mst);
  await setMix('0');

  await tx.page.click('#ddDeckB [data-act="pfl"]');
  await tx.page.waitForTimeout(800);
  const off = await heard(rx.page);
  check('PFL off: silence again', off.low < QUIET && off.high < QUIET, off);
  await tx.page.click('#ddDeckB [data-act="pfl"]');

  const sdp = await tx.page.evaluate(() => window.__pcs.at(-1).remoteDescription.sdp);
  check('the sender encodes what the answer asks: stereo, 256k, 10 ms',
    /stereo=1/.test(sdp) && /maxaveragebitrate=256000/.test(sdp) && /usedtx=0/.test(sdp) && /a=ptime:10/.test(sdp));
  await sleep(3500);
  const stats = [...tx.clientLog, ...rx.clientLog].filter((l) => l.ev === 'stats');
  check('both ends log one stats line with pair types', stats.length >= 2 && stats.every((l) => l.local && l.remote), stats);
  const logged = JSON.stringify([...tx.clientLog, ...rx.clientLog]);
  check('no address in any client-log line', !/\d+\.\d+\.\d+\.\d+|\.local\b|candidate:/.test(logged));
  console.log('# recv stats:', JSON.stringify(stats.find((l) => l.role === 'recv')));
  console.log('# candidates:', JSON.stringify([...tx.clientLog, ...rx.clientLog].filter((l) => l.ev === 'candidates').map((l) => `${l.role} ${l.own}`)));

  // ── hang-up: desk closed ──
  const allClosed = async () => !(await listenText(rx.page)) && (await pcStates(tx.page)).every((s) => s === 'closed')
    && (await pcStates(rx.page)).every((s) => s === 'closed') && await rx.page.evaluate(() => !document.querySelector('#cueListenAudio'));
  await tx.page.click('#ddClose');
  check('closing the desk ends both sides', !!await until(allClosed), { tx: await pcStates(tx.page), rx: await pcStates(rx.page) });
  const after = await master(tx.page);
  check('sender master as before', after.low > LOUD && after.toDest && after.channels === before.channels, after);

  // ── desk closed: a preview does not ring the phone ──
  const preview = await tx.page.evaluate(async () => {
    const mini = await import('/static/js/cuemini.js?v=' + [...document.scripts].map((s) => s.src).find((s) => /app\.js\?v=/.test(s)).split('?v=')[1]);
    return { offered: mini.cueAvailable(), played: await window.__m.cue.previewItem(window.__m.store.playerQueue[1]) };
  });
  await sleep(1500);
  check('desk closed: no preview is offered or started, and the phone is not rung',
    !preview.offered && !preview.played && !(await listenText(rx.page)), preview);

  // ── reopen: a new offer, a new tap; then Stop on the receiver ──
  const open = () => tx.page.evaluate(() => window.__m.desk.openDesk());
  const listen = async () => {
    await until(async () => (await listenText(rx.page))?.phase === 'ringing');
    await rx.page.tap('#cueListen [data-r="listen"]');
    return until(async () => (await listenText(rx.page))?.phase === 'live');
  };
  await open();
  check('reopening the desk offers again', !!await listen());
  await rx.page.tap('#cueListen [data-r="stop"]');
  check('Stop on the receiver: the sender is told and drops the cue', !!await toasted(tx.page, 'stopped listening — cue is off')
    && !(await tx.page.evaluate(() => window.__m.cue.cueStatus().active)) && !!await until(allClosed));

  // ── Dismiss ──
  const pflB = () => tx.page.evaluate(() => window.__m.cue.cueSettings().pfl.B);
  await tx.page.click('#ddDeckB [data-act="pfl"]');        // the desk takes the cue again
  check('the press that calls the phone again keeps PFL on', await pflB() === true);
  await until(async () => (await listenText(rx.page))?.phase === 'ringing');
  await rx.page.tap('#cueListen [data-r="dismiss"]');
  check('Dismiss: the sender is told', !!await toasted(tx.page, 'declined — cue is off') && !(await listenText(rx.page)));

  await tx.page.click('#ddQueue .dd-row[data-qi="1"] [data-act="load"]');
  await sleep(2500);
  check('a load does not ring a phone that has declined', !(await listenText(rx.page))
    && !(await tx.page.evaluate(() => window.__m.cue.cueStatus().active)));

  // ── switching the cue mode ──
  await tx.page.click('#ddDeckB [data-act="pfl"]');
  check('a later PFL press offers again', !!await listen());
  check('and PFL is still on', await pflB() === true);
  await tx.page.click('#ddCueSetupBtn');
  await tx.page.click('.cuesetup-mode:has(input[value="split"])');
  await tx.page.click('.cuesetup-primary');
  check('switching to split cue ends the connection', !!await until(allClosed));
  const split = await master(tx.page);
  check('split took the master over (the fixture can tell)', !split.toDest, split);
  await pickRemote();
  check('and back to the other device', !!await listen());
  const back = await master(tx.page);
  check('the master is restored exactly after split', back.toDest && back.channels === before.channels, back);

  // ── the listening device is itself the remote CONTROLLER of the desk's computer ──
  await tx.page.click('#ddClose');
  await until(allClosed);
  const control = async () => {
    await rx.page.evaluate(() => document.querySelector('#playerDevicesBtn').click());
    const sel = '[data-remote-action="control"][data-remote-id="e2e-cue-desk"]';
    await rx.page.waitForSelector(sel, { state: 'attached', timeout: 15000 });
    await rx.page.evaluate((s) => document.querySelector(s).click(), sel);
    return until(() => rx.page.evaluate(() => window.__m.store.remoteTarget === 'e2e-cue-desk'));
  };
  const stopControl = () => rx.page.evaluate(() => document.querySelector('#remoteControllingBanner button').click());
  const controller = () => rx.page.evaluate(() => ({
    target: window.__m.store.remoteTarget,
    // every <audio> but the headphone one: the device's own playback stays shut
    others: [...document.querySelectorAll('audio')].filter((a) => a.id !== 'cueListenAudio').every((a) => a.paused),
  }));
  const cueB = async () => {
    await tx.page.click('#ddQueue .dd-row[data-qi="1"] [data-act="load"]');
    await tx.page.waitForTimeout(2500);
  };
  check('the phone takes control of the desk computer', !!await control());
  await open();
  check('a controller is offered the headphones and can listen', !!await listen());
  await cueB();
  const ctl = await heard(rx.page);
  const st = await controller();
  check('it hears the cue while controlling, and stays a silent controller', ctl.high > LOUD && !ctl.paused
    && st.target === 'e2e-cue-desk' && st.others, { ctl, st });
  await rx.page.screenshot({ path: path.join(process.env.MS_SHOTS || os.tmpdir(), 'cue-listen-controller.png') });
  const clear = await rx.page.evaluate(() => {
    const bar = document.querySelector('#cueListen').getBoundingClientRect();
    const main = document.querySelector('main').getBoundingClientRect();
    return { barBottom: Math.round(bar.bottom), mainTop: Math.round(main.top), height: Math.round(bar.height) };
  });
  check('the bar does not cover the page below it', clear.mainTop >= clear.barBottom - 1, clear);
  // A remote command still goes through, and ends neither the control nor the headphones.
  const cmd = await rx.page.evaluate(async () => {
    const api = await import('/static/js/api.js?v=' + [...document.scripts].map((s) => s.src).find((s) => /app\.js\?v=/.test(s)).split('?v=')[1]);
    await api.apiJson('/api/remote/command', { method: 'POST', body: { target_device_id: 'e2e-cue-desk', action: 'volume', value: 0.6 } });
    return true;
  });
  check('a command from the controller reaches the desk', cmd && !!await until(() => tx.page.evaluate(() => Math.abs(window.__m.store.playerVolume - 0.6) < 0.01))
    && (await listenText(rx.page))?.phase === 'live' && (await controller()).target === 'e2e-cue-desk');
  await stopControl();
  await sleep(1000);
  check('leaving control keeps the headphones', (await listenText(rx.page))?.phase === 'live' && (await heard(rx.page)).high > LOUD);
  await control();
  await sleep(1500);
  const again = await heard(rx.page);
  check('taking control while listening keeps them too', again.high > LOUD && !again.paused && (await listenText(rx.page))?.phase === 'live', again);
  await stopControl();

  // ── controlling another device from the sender ──
  await tx.page.click('#ddClose');
  await until(allClosed);
  await open();
  await listen();
  await tx.page.evaluate(() => { window.__m.store.remoteTarget = 'e2e-cue-phone'; });
  check('remote control starting closes the feed', !!await until(async () => (await pcStates(tx.page)).every((s) => s === 'closed') && !(await listenText(rx.page)), 8000));
  await tx.page.evaluate(() => { window.__m.store.remoteTarget = null; });
  await tx.page.click('#ddClose');

  // ── the receiver's page goes away ──
  await open();
  await listen();
  await rx.page.goto('about:blank');
  check('receiver page closed: the sender gives the cue back', !!await until(async () => !(await tx.page.evaluate(() => window.__m.cue.cueStatus().active)), 30000)
    && (await pcStates(tx.page)).every((s) => s === 'closed'));
  await tx.page.click('#ddClose');
  await rx.browser.close();

  // ── the listening device signs out ──
  rx = await session('e2e-cue-phone', { ms_player_engine: 'classic' }, phone);
  await sleep(4000);
  await open();
  check('the desk calls the returned phone', !!await listen());
  const t0 = Date.now();
  await rx.page.evaluate(() => document.querySelector('#logoutBtn').click());
  const told = await toasted(tx.page, 'stopped listening — cue is off');
  check('signing out tells the desk at once', !!told && Date.now() - t0 < 6000, `${Date.now() - t0} ms`);
  await tx.page.click('#ddClose');
  await rx.browser.close();

  // ── a receiver that cannot play is not offered ──
  const none = await session('e2e-cue-norx', { ms_player_engine: 'classic' }, phone);
  await none.page.evaluate(() => { window.RTCPeerConnection = undefined; });
  await sleep(4000);
  await open();
  await tx.page.click('#ddCueSetupBtn');
  await tx.page.click('.cuesetup-mode:has(input[value="remote"])');
  await sleep(1500);
  const list = () => tx.page.$$eval('#cuesetupRemote option', (o) => o.filter((x) => x.value).map((x) => [x.value, x.textContent]));
  await until(async () => (await list()).some(([, t]) => t.endsWith('(offline)')), 45000);
  const opts = await list();
  check('a page without WebRTC is not in the list', !opts.some(([v]) => v === 'e2e-cue-norx'), opts);
  check('the saved device stays listed while it is away',
    opts.some(([v, t]) => v === 'e2e-cue-phone' && t.endsWith('(offline)')), opts);
  await tx.page.click('.cuesetup-primary');
  check('and the settings can be saved', !!await until(async () => !(await tx.page.$('.cuesetup'))));

  const errs = [...tx.errors, ...rx.errors, ...none.errors];
  check('no page errors', errs.length === 0, errs.slice(0, 5));
  if (failed) {
    console.log('# tx log', JSON.stringify(tx.clientLog.slice(-25)));
    console.log('# rx log', JSON.stringify(rx.clientLog.slice(-25)));
  }
} catch (e) {
  failed++;
  console.log('FAIL (threw)', e.stack || e);
} finally {
  await cleanup();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
