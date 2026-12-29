// The big full player on every window size: which layout it has, that nothing is clipped or
// unreachable, the square art, text contrast on a white, a black and a busy cover, the
// waveform (when it is asked for, what it follows, one seek per drag), the chips, and the
// phone, which must not notice any of it.
//
//   node tests/e2e/audit/fp_big.mjs --tree [looks|acts|phone]     # one part, about a minute each
//   MS_SHOTS=<dir> also stores a screenshot of every size
//
// Account claude_test, device e2e-fp-big. The queue, the sound, the waveform and the covers are
// answered here: nothing is streamed, built or written on the server.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const parts = args.filter((a) => !a.startsWith('--'));
const does = (p) => !parts.length || parts.includes(p);
const DUR = 180;
const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`); };

function wav() {
  const rate = 8000, n = rate * DUR, b = Buffer.alloc(44 + n, 128);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  return b;
}
const SOUND = wav();
const PEAKS = Buffer.from(Array.from({ length: DUR * 10 }, (_, i) => 40 + Math.round(200 * Math.abs(Math.sin(i / 90) * Math.cos(i / 7))))).toString('base64');
const svg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600">${inner}</svg>`;
const COVERS = {
  white: svg('<rect width="600" height="600" fill="#fff"/>'), black: svg('<rect width="600" height="600" fill="#000"/>'),
  busy: svg('<rect width="600" height="600" fill="#e33"/>' + Array.from({ length: 36 }, (_, i) => `<circle cx="${(i % 6) * 110 + 30}" cy="${Math.floor(i / 6) * 110 + 30}" r="48" fill="hsl(${i * 47} 90% ${30 + (i * 13) % 60}%)"/>`).join('')),
};

async function start(viewport, tree = worktree) {
  const s = await open({ viewport, device: 'fp-big', worktree: tree });
  const { page, context } = s;
  const waves = [], hydrates = [];
  const json = (r, o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
  await context.route('**/api/player/queue**', (r) => json(r, r.request().method() === 'GET' ? { queue: [] } : { status: 'ok' }));
  await context.route('**/api/player/stream?**', (r) => {
    const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
    return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
  });
  await context.route('**/api/player/mix-stream?**', (r) => r.fulfill({ status: 200, body: SOUND, headers: { 'Content-Type': 'audio/wav' } }));
  await context.route('**/api/player/mix-stream-status**', (r) => json(r, { ok: true, cached: true, building: false }));
  await context.route('**/api/player/prewarm', (r) => json(r, {}));
  await context.route('**/api/player/client-log', (r) => json(r, {}));
  await context.route('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
  await context.route('**/api/player/recommendations', (r) => json(r, { tracks: Array.from({ length: 8 }, (_, i) => ({ name: `Suggested ${i}`, artist: 'Somebody' })) }));
  await context.route('**/api/library/upnext', (r) => json(r, { id: 'zz-fp-upnext', name: '__upnext_fp', tracks: [] }));
  await context.route('**/api/library/playlist/**', (r) => json(r, { matched: 0, missing: [] }));
  await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
  await context.route('**/api/bpm/lookup-by-name', (r) => { hydrates.push(1); return json(r, { tracks: [] }); });
  await context.route('**/api/remote/**', (r) => (/events|token/.test(r.request().url()) ? r.abort() : json(r, { devices: [] })));
  // Part C's module stands in: supported, on, and what it was told.
  await context.route('**/static/js/keepawake.js**', (r) => r.fulfill({ contentType: 'text/javascript', body: 'let on = false; export const supported = () => true, isOn = () => on, setOn = (v) => { on = v; }, update = (w) => { (window.__awake ||= []).push(w); };' }));
  await context.route('**/zz-cover/**', (r) => r.fulfill({ contentType: 'image/svg+xml', body: COVERS[/zz-cover\/(\w+)/.exec(r.request().url())[1]] }));
  await context.route('**/api/desk/waveform?**', (r) => {
    const name = new URL(r.request().url()).searchParams.get('name');
    waves.push(name);
    if (/failing/.test(name)) return json(r, { detail: 'no' }, 500);
    if (/unowned/.test(name)) return json(r, { owned: false });
    return json(r, { step: 0.1, duration: /other cut/.test(name) ? 240 : DUR, peaks: PEAKS });
  });
  await page.addInitScript(() => {
    localStorage.setItem('ms_player_engine', 'dj');
    window.__sets = [];
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...d, set(v) { window.__sets.push(v); d.set.call(this, v); } });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.evaluate(async () => {
    const src = document.querySelector('script[src*="/static/js/app.js"]').src;
    const load = (n) => import(src.replace('app.js', n + '.js'));
    const [store, upnext, queue, bpm, active, fp] = await Promise.all(['store', 'upnext', 'queue', 'bpm', 'player_active', 'fullplayer'].map(load));
    window.__t = { store: store.store, upnext, queue, bpm, fp, eng: await active.getPlayerModule() };
    window.__play = async (T, i = 0) => {
      const t = T.map((x) => ({ type: 'track', duration_ms: 180000, artist: 'The Testers', image: '/zz-cover/busy', ...x }));
      bpm.primeBpmCache(t.filter((x) => !/plain/.test(x.name)).map((x) => ({ ...x, bpm: 96, tempo_feel: 96, energy: 0.7, feature_version: 5, camelot: '8A' })));
      await upnext.playTracks(t, i);
    };
  });
  await page.mouse.click(3, 3);
  const until = async (f, ms = 12000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(100)) { const v = await f(); if (v) return v; } return null; };
  const playing = () => until(() => page.evaluate(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.3)));
  return { ...s, waves, hydrates, until, playing, wait: (ms) => page.waitForTimeout(ms),
    play: async (T, i) => { await page.evaluate(([t, n]) => window.__play(t, n), [T, i]); return playing(); },
    chips: () => page.evaluate(() => ['Bpm', 'Energy', 'Next'].map((n) => { const e = document.querySelector('#fpChip' + n); return e && e.offsetParent ? e.textContent : ''; })),
    hasWave: () => page.evaluate(() => document.querySelector('.fp-progress').classList.contains('has-wave')) };
}
const LONG = Array.from({ length: 12 }, (_, i) => ({ name: i === 1 ? 'The Next One With a Rather Long Title (Extended Mix)' : `Queue track number ${i}` }));

// ── 1. every size: layout, nothing clipped, the art, the contrast ──
if (does('looks')) {
  const s = await start({ width: 1920, height: 1200, hasTouch: false, deviceScaleFactor: 1 });
  const { page, wait } = s;
  try {
    check('a track plays', await s.play(LONG));
    await page.evaluate(() => window.__t.fp.openFullPlayer());
    check('the waveform comes', await s.until(s.hasWave, 8000));
    const sizes = [[1920, 1200, 'three', 600], [1536, 960, 'three', 480], [1440, 900, 'tabs', 440], [1366, 650, 'tabs', 200], [1280, 800, 'tabs', 340], [1024, 768, 'tabs', 320],
      [1024, 600, 'tabs', 170], [768, 1024, 'stack', 220], [641, 900, 'stack', 180], [844, 390, 'tabs', 90], [740, 360, 'tabs', 72]];
    for (const [w, h, want, minArt] of sizes) {
      await page.setViewportSize({ width: w, height: h });
      await wait(500);
      const v = await page.evaluate(() => {
        // The fullest row there is: DJ engine, playlist playing, keep-awake available.
        document.querySelector('#fpRemoveFromPlaylist').style.display = '';
        document.querySelector('#fpKeepAwake').classList.add('available');
        const fp = document.querySelector('#fullPlayer'), side = document.querySelector('#fpPlayerSide');
        const S = side.getBoundingClientRect(), Q = document.querySelector('#fpQueueSide').getBoundingClientRect();
        const els = [...side.querySelectorAll('button, input, .fp-title, .fp-artist, .fp-chip, .fp-progress-bar, .fp-times, .fp-art')].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
        const box = els.map((e) => [e, e.getBoundingClientRect()]);
        const name = (e) => e.id || e.className;
        const out = box.filter(([, r]) => r.left < S.left - 1 || r.right > S.right + 1 || r.top < S.top - 1 || r.bottom - S.top > side.scrollHeight + 1).map(([e]) => name(e));
        const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        const over = [];
        box.forEach(([e, r], i) => box.forEach(([f, q], j) => { if (j > i && !e.contains(f) && !f.contains(e) && hit(r, q)) over.push(name(e) + '/' + name(f)); }));
        const art = document.querySelector('#fpImg').getBoundingClientRect();
        return { layout: fp.dataset.fpLayout, side: [Math.round(Q.width), Math.round(Q.height)], player: [Math.round(S.width), Math.round(S.height)], out, over,
          scroll: side.scrollHeight - side.clientHeight, art: [Math.round(art.width), Math.round(art.height)], hscroll: fp.scrollWidth - fp.clientWidth };
      });
      check(`${w}x${h}: ${want}, nothing clipped or over another`, v.layout === want && !v.out.length && !v.over.length && v.hscroll <= 0, JSON.stringify(v));
      check(`${w}x${h}: everything fits without scrolling, the art is a square of at least ${minArt} px`, v.scroll <= 0 && Math.abs(v.art[0] - v.art[1]) <= 1 && v.art[0] >= minArt, `${v.art} scroll ${v.scroll}`);
      if (w === 1920) check('1920x1200: the side is 480 + 420 px', v.side[0] === 900, v.side);
      if (w === 1536) check('1536x960: the side is 384 + 340 px', v.side[0] === 724, v.side);
      if (want === 'stack') check(`${w}x${h}: the panel has at least 42 % of the height`, v.side[1] >= h * 0.42 && v.side[0] === w, v.side);
      const dj = await page.evaluate(async () => {
        const p = document.querySelector('#fpDjPanel');
        document.querySelector('#fpDjPanelBtn').click(); await new Promise((r) => setTimeout(r, 450));
        const r = p.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.bottom - 20), back = document.elementFromPoint(innerWidth - 8, 30);
        const ok = p.contains(at) && back && back.id === 'fpDjBackdrop';
        document.querySelector('#fpDjPanelClose').click(); await new Promise((r) => setTimeout(r, 400));
        return ok;
      });
      check(`${w}x${h}: the DJ panel lies over both columns`, dj);
      await wait(200);
      if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/fp-${w}x${h}.png` });
    }

    // Contrast: the texts are made transparent, the pixels behind them read from a screenshot.
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const cover of ['white', 'black', 'busy']) {
      await page.evaluate((c) => { document.querySelector('#fpImg').src = '/zz-cover/' + c; }, cover);
      await wait(1100);
      const spots = await page.evaluate(() => ['.fp-source', '#fpTitle', '#fpArtist', '#fpChipBpm', '#fpChipNext', '#fpTimeCurrent', '#fpTimeTotal', '#fpDownload', '#fpQueueList .qi-artist', '#fpQueueList .qi-num'].map((q) => {
        const e = document.querySelector(q), r = e.getBoundingClientRect(); return { q, color: getComputedStyle(e).color, x: r.x, y: r.y, w: r.width, h: r.height };
      }));
      if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/fp-cover-${cover}.png` });
      const style = await page.addStyleTag({ content: '#fullPlayer *,#fullPlayer *::before,#fullPlayer *::after{color:transparent!important;stroke:transparent!important}' });
      await wait(300);
      const png = (await page.screenshot()).toString('base64');
      await style.evaluate((e) => e.remove());
      const worst = await page.evaluate(async ({ png, spots }) => {
        const im = new Image(); im.src = 'data:image/png;base64,' + png; await im.decode();
        const c = document.createElement('canvas'); c.width = im.width; c.height = im.height; const g = c.getContext('2d'); g.drawImage(im, 0, 0);
        const L = (p) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(p[0]) + 0.7152 * f(p[1]) + 0.0722 * f(p[2]); };
        return spots.map((s) => {
          const m = /Chip/.test(s.q) ? 13 : 2;   // inside a chip's rounded border
          const d = g.getImageData(s.x + m, s.y + 2, Math.max(1, s.w - 2 * m), Math.max(1, s.h - 4)).data, t = L(s.color.match(/\d+/g).map(Number));
          let min = 99; for (let i = 0; i < d.length; i += 4) { const b = L([d[i], d[i + 1], d[i + 2]]); min = Math.min(min, (Math.max(t, b) + 0.05) / (Math.min(t, b) + 0.05)); }
          return [s.q, +min.toFixed(2)];
        }).sort((a, b) => a[1] - b[1]);
      }, { png, spots });
      check(`${cover} cover: every text at least 4.5:1`, worst[0][1] >= 4.5, JSON.stringify(worst.slice(0, 4)));
    }
    const bg = () => page.evaluate(() => document.querySelector('#fpBg').classList.contains('on'));
    const had = await bg();
    await page.evaluate(() => { document.querySelector('#fpImg').removeAttribute('src'); }); await wait(300);
    check('a track without art has no blurred cover', had && !(await bg()));
    check('no page errors', !s.errors.length, s.errors.join(' | ').slice(0, 200));
  } finally { await s.browser.close(); }
}

// ── 2. what it does ──
if (does('acts')) {
  const s = await start({ width: 1440, height: 900, hasTouch: true, deviceScaleFactor: 1.25 });
  const { page, context, wait, waves, chips, hasWave, until } = s;
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const swipe = async (x, y0, y1) => { await touch('touchStart', x, y0); for (let i = 1; i <= 8; i++) { await touch('touchMove', x, y0 + (y1 - y0) * i / 8); await wait(16); } await touch('touchEnd'); await wait(500); };
  const st = (f) => page.evaluate(f);
  try {
    await s.play(LONG);
    await wait(2500);
    check('no waveform while the full player is closed', !waves.length, waves);
    await st(() => window.__t.fp.openFullPlayer());
    await wait(900);
    check('… nor in the first moments of a track', !waves.length, waves);
    check('it comes for the playing track, once', await until(hasWave, 8000) && waves.length === 1 && waves[0] === LONG[0].name, waves);
    const next = await until(async () => (await chips())[2], 6000);
    const says = await st(() => { const n = window.__t.eng.getRemoteState().next; return `Next: ${n.name} · ${n.artist}`; });
    const c0 = await chips();
    check('chips: tempo, energy and the engine\'s next track', c0[0] === '96 BPM' && c0[1] === 'Energy' && next === says, JSON.stringify(c0));

    // The played wave follows the fill the engine paints; the fill cuts it off.
    const geo = () => st(() => {
      const bar = document.querySelector('#fpProgressBar').getBoundingClientRect(), f = document.querySelector('#fpProgressFill'), c = f.querySelector('canvas');
      const d = document.querySelector('#fpProgressDrag'), dc = d.querySelector('canvas');
      return { bar: bar.width, h: bar.height, fill: f.getBoundingClientRect().width / bar.width, wave: c.getBoundingClientRect().width, cut: getComputedStyle(f).overflow,
        drag: d.getBoundingClientRect().width / bar.width, dragWave: dc.getBoundingClientRect().width, line: getComputedStyle(document.querySelector('#fpProgressBar'), '::after').display, base: document.querySelector('.fp-wave-base').width };
    });
    const g0 = await geo();
    check('the played wave spans the bar and is cut off by the fill', Math.abs(g0.wave - g0.bar) < 1 && g0.cut === 'hidden' && g0.line === 'none' && g0.h >= 24, JSON.stringify(g0));
    const box = await (await page.$('#fpProgressBar')).boundingBox();
    await st(() => { window.__sets.length = 0; });
    await page.mouse.move(box.x + box.width * 0.2, box.y + 12); await page.mouse.down();
    for (let i = 1; i <= 6; i++) { await page.mouse.move(box.x + box.width * (0.2 + i / 12), box.y + 12); await wait(40); }
    const held = await geo();
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/fp-dragging.png` });
    const early = await st(() => window.__sets.length);
    await page.mouse.up(); await wait(900);
    const sets = await st(() => window.__sets.slice());
    check('a drag shows the wave up to the pointer and seeks once, on release', Math.abs(held.drag - 0.7) < 0.01 && Math.abs(held.dragWave - held.bar) < 1 && early === 0 && sets.length === 1 && Math.abs(sets[0] - 0.7 * DUR) < 2, `${JSON.stringify(held)} sets ${sets}`);
    check('the engine paints the fill on', Math.abs((await geo()).fill - 0.7) < 0.03);
    await page.focus('#fpProgressBar'); await page.keyboard.press('ArrowRight'); await wait(500);
    const aria = await st(() => document.querySelector('#fpProgressBar').getAttribute('aria-valuetext'));
    check('→ on the bar seeks, the slider says where', /^2:1\d of 3:00$/.test(aria), aria);
    await page.setViewportSize({ width: 1300, height: 900 }); await wait(500);
    const g1 = await geo();
    check('the canvas follows a resize', Math.abs(g1.wave - g1.bar) < 1 && g1.bar !== g0.bar && g1.base === Math.round(Math.floor(g1.bar) * 1.25), JSON.stringify(g1));

    // Repeat one, shuffle, the end of the queue.
    await page.click('#fpRepeat'); await page.click('#fpRepeat'); await wait(100);
    check('repeat one: the chip says so at once', (await chips())[2] === 'Repeat one', (await chips())[2]);
    await page.click('#fpRepeat'); await page.click('#fpShuffle');
    const engNext = () => st(() => { const n = window.__t.eng.getRemoteState().next; return n ? `Next: ${n.name} · ${n.artist}` : ''; });
    check('shuffle: the chip follows the dealt order', await until(async () => { const n = await engNext(); return n && (await chips())[2] === n; }, 7000), await engNext());
    await page.click('#fpShuffle');

    // Skipping through tracks; a mix; another recording; a failed build.
    const n0 = waves.length;
    for (let i = 0; i < 6; i++) { await st(() => window.__t.eng.loadAndPlay && (window.__t.store.playerIndex++, window.__t.eng.loadAndPlay())); await wait(500); }
    await wait(300);
    check('skipping through six tracks asks for no wave', waves.length === n0, `${waves.length - n0}`);
    await s.play([{ name: 'A set', mix_url: 'https://example.invalid/zz-fp' }]);
    await wait(4000);
    check('a streamed mix keeps the thin line and asks for nothing', waves.length === n0 && !(await hasWave()), waves.slice(n0));
    await s.play([{ name: 'The other cut' }]);
    const asked = await until(() => waves.includes('The other cut'), 6000); await wait(1800);
    check('a wave of another length is not shown', asked && !(await hasWave()));
    check('the end of the queue: the chip names the autoplay pick', await until(async () => /^Next: Suggested 0/.test((await chips())[2]), 6000), (await chips())[2]);
    await s.play([{ name: 'A failing one plain' }]);
    await until(() => waves.filter((n) => /failing/.test(n)).length, 6000); await wait(4500);
    check('a failed build is asked for once', waves.filter((n) => /failing/.test(n)).length === 1 && !(await hasWave()));
    const cp = await chips();
    check('no tempo known: no tempo and no energy chip, one lookup of cached values', !cp[0] && !cp[1] && s.hydrates.length >= 1, JSON.stringify(cp));

    // Under remote control: the target's track and its next; #fpRemoteNext does not double it.
    await st(() => { const { store, fp } = window.__t; store.remoteDevices = { tgt: { name: 'Target', online: true, playing: true, repeat: 'off', duration: 200, track: { name: 'Remote song', artist: 'R' }, next: { name: 'Remote next', artist: 'R2' } } }; store.remoteTarget = 'tgt'; fp.syncFullPlayer(); });
    check('remote control: the next track of the target, said once', await until(async () => (await chips())[2] === 'Next: Remote next · R2', 6000)
      && await st(() => { const e = document.querySelector('#fpRemoteNext'); return !!e && !e.offsetParent; }), (await chips())[2]);
    await st(() => { const { store, fp } = window.__t; store.remoteDevices.tgt.repeat = 'one'; fp.syncFullPlayer(); }); await wait(1700);
    check('… and its repeat one', (await chips())[2] === 'Repeat one', (await chips())[2]);
    await st(() => { const { store, fp } = window.__t; store.remoteTarget = null; store.remoteDevices = {}; fp.syncFullPlayer(); });

    // Keep screen on: wanted while something plays in the open player, off with it.
    const last = () => st(() => window.__awake.at(-1));
    await page.click('#fpKeepAwake');
    const aw = await st(() => { const b = document.querySelector('#fpKeepAwake'); return [b.getAttribute('aria-pressed'), b.classList.contains('active'), !!b.offsetParent]; });
    await s.playing(); await wait(1700); const w1 = await last();
    await st(() => document.querySelectorAll('audio').forEach((a) => a.pause())); await wait(1800); const w2 = await last();
    await page.click('#fpPlayPause'); await s.playing(); await wait(1700); const w3 = await last();
    await st(() => window.__t.fp.closeFullPlayer()); const w4 = await last();
    check('keep screen on: pressed; wanted only while it plays and the player is open', aw.join() === 'true,true,true' && w1 === true && w2 === false && w3 === true && w4 === false, JSON.stringify([aw, w1, w2, w3, w4]));
    await wait(700); await st(() => window.__t.fp.openFullPlayer()); await wait(500);

    // The keyboard of a portrait tablet.
    const layout = () => st(() => document.querySelector('#fullPlayer').dataset.fpLayout);
    await page.setViewportSize({ width: 768, height: 1024 }); await wait(300);
    await st(() => { const i = document.createElement('input'); i.id = 'zzTyping'; document.querySelector('#fpQueueSide').append(i); i.focus(); });
    await page.setViewportSize({ width: 768, height: 560 }); await wait(400);
    const typing = await layout();
    const focused = await st(() => document.activeElement.id);
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/fp-keyboard.png` });
    await st(() => { document.querySelector('#zzTyping').blur(); }); await wait(700);
    check('typing keeps the portrait layout and the focus; afterwards the window decides again', typing === 'stack' && focused === 'zzTyping' && (await layout()) === 'tabs', `${typing}, ${focused}, ${await layout()}`);

    // Swipes: up opens nothing here, down closes.
    await page.setViewportSize({ width: 1024, height: 768 }); await wait(400);
    const side = await st(() => { const r = document.querySelector('#fpPlayerSide').getBoundingClientRect(); return { x: 14, b: r.bottom }; });
    await swipe(side.x, side.b - 60, side.b - 200);
    check('a swipe up does not open the phone\'s queue sheet', !(await st(() => window.__t.store.fpQueuePanelOpen)));
    // A window lower than the content: the side scrolls, and a pull down scrolls it back first.
    await page.setViewportSize({ width: 700, height: 250 }); await wait(400);
    const sc = await st(() => { const e = document.querySelector('#fpPlayerSide'); e.scrollTop = 999; const r = document.querySelector('.fp-controls').getBoundingClientRect(); return { top: e.scrollTop, x: 8, y: r.top + r.height / 2 }; });
    await swipe(sc.x, sc.y, sc.y + 110);
    await wait(300);
    check('scrolled down, a pull down scrolls and does not close', sc.top > 0 && await st(() => window.__t.store.fullPlayerOpen), JSON.stringify(sc));
    await st(() => { document.querySelector('#fpPlayerSide').scrollTop = 0; });
    await page.setViewportSize({ width: 1024, height: 768 }); await wait(400);
    await swipe(200, 30, 330); await wait(400);
    check('from the top it closes the player', !(await st(() => window.__t.store.fullPlayerOpen)));
    check('no page errors', !s.errors.length, s.errors.join(' | ').slice(0, 200));
  } finally { await s.browser.close(); }
}

// ── 3. the phone: the same picture as the deployed version, and no new request ──
if (does('phone')) {
  const shots = {};
  for (const [name, tree] of [['deployed', null], ['tree', worktree]]) {
    if (name === 'tree' && !worktree) continue;
    const s = await start('phone', tree);
    const { page, wait } = s;
    try {
      await s.play(LONG);
      await page.evaluate(() => { document.querySelectorAll('audio').forEach((a) => a.pause()); window.__t.fp.openFullPlayer(); });
      await wait(3500);
      await page.evaluate(() => { document.querySelectorAll('audio').forEach((a) => a.pause()); document.querySelector('#fpProgressFill').style.width = '30%'; document.querySelector('#fpTimeCurrent').textContent = '0:54';
        document.querySelector('#fpPrefetchStatus').style.visibility = 'hidden'; });   // its dots pulse
      await wait(700);
      shots[name] = (await page.screenshot()).toString('base64');
      if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/fp-390x844-${name}.png` });
      if (name === 'tree') {
        check('phone: no waveform request, no canvas on the bar', !s.waves.length && !(await page.$('.fp-wave')), s.waves);
        const diff = await page.evaluate(async ([a, b]) => {
          const px = async (p) => { const i = new Image(); i.src = 'data:image/png;base64,' + p; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
          const x = await px(a), y = await px(b); let n = 0;
          for (let i = 0; i < x.data.length; i += 4) if (Math.abs(x.data[i] - y.data[i]) + Math.abs(x.data[i + 1] - y.data[i + 1]) + Math.abs(x.data[i + 2] - y.data[i + 2]) > 6) n++;
          return x.width === y.width && x.height === y.height ? n : -1;
        }, [shots.deployed, shots.tree]);
        check('phone: the full player is the deployed one, pixel by pixel', diff === 0, `${diff} pixels differ`);
        await page.evaluate(() => document.querySelector('#fpQueueTop').click()); await wait(500);
        const sheet = await page.evaluate(() => window.__t.store.fpQueuePanelOpen);
        await page.setViewportSize({ width: 844, height: 390 }); await wait(900);
        const r = await page.evaluate(() => ({ sheet: window.__t.store.fpQueuePanelOpen, open: window.__t.store.fullPlayerOpen, layout: document.querySelector('#fullPlayer').dataset.fpLayout }));
        check('phone turned on its side: the queue sheet closes, the player stays', sheet && !r.sheet && r.open && r.layout === 'tabs', JSON.stringify(r));
        await page.setViewportSize({ width: 390, height: 844 }); await wait(2000);
        const back = await page.evaluate(() => ({ layout: document.querySelector('#fullPlayer').dataset.fpLayout, wave: document.querySelector('.fp-progress').classList.contains('has-wave'), chips: !!document.querySelector('.fp-chips').offsetParent }));
        check('… and back again it is the phone\'s', back.layout === 'phone' && !back.wave && !back.chips, JSON.stringify(back));
        check('no page errors', !s.errors.length, s.errors.join(' | ').slice(0, 200));
      }
    } finally { await s.browser.close(); }
  }
}
const bad = results.filter((x) => !x).length;
console.log(`\n${results.length - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
