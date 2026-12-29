// The full player on a big display, as one thing: the player side (fplayout, fpwave, fpinfo),
// the side panel (fppanel) and "Keep screen on" (keepawake) running together, their real
// modules. fp_big.mjs and fp_panel.mjs go deeper into one half each.
//
//   node tests/e2e/audit/big_player.mjs --tree=<dir> --vp=<name>     # about a minute each
//   names: monitor (1920x1200), scaled (1536x960 at 1.25), tablet, portrait, low, phone
//   --tree alone means the checkout this file is in; MS_SHOTS=<dir> stores screenshots
//
// Account claude_test. The queue, the sound, the library, the search and the waveform are
// answered here, so nothing is played, built, searched or written on the server.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, makeReport } from './helpers.mjs';

const arg = (n) => { const a = process.argv.find((x) => x === `--${n}` || x.startsWith(`--${n}=`)); return a && (a.split('=')[1] || true); };
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tree = arg('tree') === true ? HERE : (arg('tree') ? path.resolve(arg('tree')) : null);
const only = arg('vp');
const VPS = {
  monitor: { width: 1920, height: 1200, layout: 'three', art: 600 },
  scaled: { width: 1536, height: 960, deviceScaleFactor: 1.25, hasTouch: true, layout: 'three', art: 460 },
  tablet: { width: 1024, height: 768, deviceScaleFactor: 2, hasTouch: true, layout: 'tabs', art: 320 },
  portrait: { width: 768, height: 1024, deviceScaleFactor: 2, hasTouch: true, layout: 'stack', art: 220 },
  low: { width: 844, height: 390, deviceScaleFactor: 2, hasTouch: true, layout: 'tabs', art: 90 },
  phone: { width: 390, height: 844, deviceScaleFactor: 3, hasTouch: true, isMobile: true, layout: 'phone' },
};
if (only && !VPS[only]) { console.error(`--vp: ${Object.keys(VPS).join(', ')}`); process.exit(2); }
const R = makeReport('big_player');
const DUR = 180;

const SOUND = (() => {
  const rate = 8000, n = rate * DUR, b = Buffer.alloc(44 + n, 128);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  return b;
})();
const PEAKS = Buffer.from(Array.from({ length: DUR * 10 }, (_, i) => 40 + Math.round(200 * Math.abs(Math.sin(i / 90) * Math.cos(i / 7))))).toString('base64');
const COVER = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#27c"/><circle cx="300" cy="300" r="290" fill="#fc4"/></svg>';
const track = (name, i = 0) => ({ id: `t-${name}`, name, artist: 'The Testers', type: 'track', image: '/zz-cover/a', duration_ms: (DUR + i) * 1000 });
const QUEUE = Array.from({ length: 12 }, (_, i) => track(i === 5 ? 'Unowned number 5' : `Queue track number ${i}`));
QUEUE[8] = { ...QUEUE[8], duration_ms: 0 };
const OWN = Array.from({ length: 120 }, (_, i) => track(`Own song number ${i}`, i));
const INSIDE = Array.from({ length: 3 }, (_, i) => track(`Inside the list ${i}`, i));

async function start(vp, name) {
  const s = await open({ viewport: vp, device: `big-${name}`, worktree: tree });
  const { page, context } = s;
  const asked = { waves: [], tracks: 0, online: 0 };
  const json = (r, o) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  const on = (glob, fn) => context.route(glob, fn);
  await on('**/api/player/queue**', (r) => json(r, r.request().method() === 'GET' ? { queue: [] } : { status: 'ok' }));
  await on('**/api/player/stream?**', (r) => {
    const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
    return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
  });
  await on('**/api/player/prewarm', (r) => json(r, {}));
  await on('**/api/player/client-log', (r) => json(r, {}));
  await on('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
  await on('**/api/player/recommendations', (r) => json(r, { tracks: [{ ...track('Suggested one'), duration_ms: 3725000 }, { ...track('Suggested two'), duration_ms: undefined }] }));
  await on('**/api/bpm/track**', (r) => json(r, { owned: false }));
  await on('**/api/bpm/lookup-by-name', (r) => json(r, { tracks: [] }));
  await on('**/api/remote/**', (r) => (/events|token/.test(r.request().url()) ? r.abort() : json(r, { devices: [] })));
  await on('**/api/library/**', (r) => {
    const u = new URL(r.request().url());
    if (r.request().method() !== 'GET') return json(r, { status: 'ok', matched: 0, missing: [] });
    if (u.pathname.endsWith('/upnext')) return json(r, { id: 'zz-up', name: '__upnext_big', tracks: [] });
    if (u.pathname.endsWith('/likes')) return json(r, { tracks: [track('A liked one')] });
    if (u.pathname.endsWith('/playlists')) return json(r, { playlists: [{ id: 'p1', name: 'zz My list', songCount: 3, own: true }, { id: 'p2', name: '__upnext_big', songCount: 9, own: true }] });
    if (u.pathname.endsWith('/playlist/p1')) return json(r, { id: 'p1', name: 'zz My list', tracks: INSIDE });
    if (u.pathname.endsWith('/tracks')) {
      asked.tracks++;
      const q = u.searchParams.get('q').toLowerCase(), o = +u.searchParams.get('offset'), hits = OWN.filter((t) => t.name.toLowerCase().includes(q));
      return json(r, { tracks: hits.slice(o, o + 50), total: hits.length, next_offset: o + 50 < hits.length ? o + 50 : null });
    }
    return json(r, { tracks: [], playlists: [] });
  });
  await on('**/api/search?**', (r) => { asked.online++; return json(r, { results: [track('Online hit')] }); });
  await on('**/zz-cover/**', (r) => r.fulfill({ contentType: 'image/svg+xml', body: COVER }));
  await on('**/api/desk/waveform?**', (r) => {
    const n = new URL(r.request().url()).searchParams.get('name');
    asked.waves.push(n);
    return json(r, /Unowned/.test(n) ? { owned: false } : { step: 0.1, duration: DUR, peaks: PEAKS });
  });
  await page.addInitScript(() => {
    localStorage.setItem('ms_player_engine', 'dj');
    localStorage.removeItem('ms_keep_awake');
    window.__sets = []; window.__lock = { held: 0, asked: 0 };
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...d, set(v) { window.__sets.push(v); d.set.call(this, v); } });
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { async request() {
      __lock.held++; __lock.asked++;
      const t = new EventTarget(); let gone = false;
      t.release = async () => { if (!gone) { gone = true; __lock.held--; t.dispatchEvent(new Event('release')); } };
      return t;
    } } });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 30000 });
  await page.waitForTimeout(1200);
  await page.evaluate(async (q) => {
    const src = document.querySelector('script[src*="/static/js/app.js"]').src;
    const load = (n) => import(src.replace('app.js', n + '.js'));
    const [store, upnext, queue, bpm, active, fp] = await Promise.all(['store', 'upnext', 'queue', 'bpm', 'player_active', 'fullplayer'].map(load));
    window.T = { store: store.store, queue, fp, eng: await active.getPlayerModule(), names: () => store.store.playerQueue.map((t) => t.name) };
    bpm.primeBpmCache(q.map((x) => ({ ...x, bpm: 96, tempo_feel: 96, energy: 0.7, feature_version: 5, camelot: '8A' })));
    await upnext.playTracks(q, 3);
    window.T.fp.openFullPlayer();
  }, QUEUE);
  const until = async (f, ms = 9000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(100)) { const v = await f(); if (v) return v; } return null; };
  await until(() => page.evaluate(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.3)), 12000);
  return { ...s, asked, until, wait: (ms) => page.waitForTimeout(ms) };
}

const geometry = () => {
  const box = (q) => document.querySelector(q).getBoundingClientRect();
  const P = box('#fpPlayerSide'), Q = box('#fpQueueSide'), art = box('#fpImg'), side = document.querySelector('#fpPlayerSide');
  const seen = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const bad = [];
  for (const [host, r] of [['#fpPlayerSide', P], ['#fpQueueSide', Q]]) {
    const els = [...document.querySelectorAll(`${host} button, ${host} input, ${host} .track-len, ${host} .fp-chip, ${host} .fp-progress-bar, ${host} .queue-total`)].filter(seen).map((e) => [e, e.getBoundingClientRect()]);
    for (const [e, b] of els) if (b.left < r.left - 1 || b.right > r.right + 1) bad.push(e.id || e.className);
    // What stands beside or under one another must not cover it (rows scroll, so row by row).
    for (const [e, a] of els) for (const [f, b] of els) if (e !== f && !e.contains(f) && !f.contains(e) && (host === '#fpPlayerSide' || (e.closest('.queue-item, .rec-item, .fpp-row') && e.closest('.queue-item, .rec-item, .fpp-row') === f.closest('.queue-item, .rec-item, .fpp-row')))
      && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) bad.push(`${e.id || e.className}/${f.id || f.className}`);
  }
  const titles = [...document.querySelectorAll('#fpQueueSide :is(.qi-title, .rec-name, .fpp-title)')].map((t) => t.clientWidth).filter(Boolean);
  return { layout: document.querySelector('#fullPlayer').dataset.fpLayout, art: [art.width, art.height].map(Math.round), bad: [...new Set(bad)].slice(0, 6), title: Math.min(...titles),
    clipped: art.top < P.top || art.bottom > P.bottom + 1 || art.left < P.left || art.right > P.right, scroll: side.scrollHeight - side.clientHeight,
    player: [P.width, P.height].map(Math.round), side: [Q.width, Q.height].map(Math.round), queue: Math.round(box('#fppQueue').width), finder: Math.round(box('#fppSearch').width) };
};

async function wide(name, vp) {
  const s = await start(vp, name);
  const { page, asked, until, wait } = s;
  const check = (id, ok, d = '') => R.check(id, name, !!ok, typeof d === 'string' ? d : JSON.stringify(d));
  const T_ = (f, a) => page.evaluate(f, a);
  const shot = (n) => (process.env.MS_SHOTS ? page.screenshot({ path: `${process.env.MS_SHOTS}/big-${name}-${n}.png` }) : null);
  const three = vp.layout === 'three';
  const chip = () => T_(() => { const e = document.querySelector('#fpChipNext'); return e.hidden ? '' : e.textContent; });
  const engNext = () => T_(() => { const n = T.eng.getRemoteState().next; return n ? `Next: ${n.name} \u00b7 ${n.artist}` : ''; });
  const q = () => T_(() => ({ n: T.names(), i: T.store.playerIndex }));
  const tab = (t) => page.click(`#fppTab${t}`);
  try {
    // ── The picture ──
    const wave = await until(() => T_(() => document.querySelector('.fp-progress').classList.contains('has-wave')));
    await wait(400);
    const g = await T_(geometry);
    check('layout', g.layout === vp.layout && !g.bad.length && g.scroll <= 0, g);
    check('art-square-unclipped', Math.abs(g.art[0] - g.art[1]) <= 1 && g.art[0] >= vp.art && !g.clipped, g.art.join('x'));
    if (three) check('three-columns', g.queue >= 360 && g.finder >= 300 && g.side[0] === (name === 'monitor' ? 900 : 724), [g.player, g.queue, g.finder]);
    if (vp.layout === 'stack') check('player-at-the-bottom', await page.evaluate(() => document.querySelector('#fpQueueSide').getBoundingClientRect().bottom <= document.querySelector('.fp-player-side').getBoundingClientRect().top + 1));
    if (vp.layout === 'stack') check('panel-height', g.side[1] >= vp.height * 0.42 && g.side[0] === vp.width, g.side.join('x'));
    check('titles-readable', g.title >= 110, g.title);
    check('queue-at-playing', await T_(() => { const l = document.querySelector('#fpQueueList').getBoundingClientRect(), n = document.querySelector('#fpQueueList .now-playing').getBoundingClientRect(); return n.height && n.top >= l.top - 1 && n.bottom <= l.bottom + 1; }));
    // A narrow column shows it at the end of the artist's line.
    const len = await T_(() => { const at = (r) => { const e = r.querySelector('.track-len'), c = getComputedStyle(r.querySelector('.qi-artist, .rec-artist'), '::before').content;
      return (e.getClientRects().length ? e.textContent : '') + (/^"/.test(c) ? c.slice(1, -1) : ''); };
      const of = (i) => at(document.querySelector(`#fpQueueList [data-qi="${i}"]`));
      return { row: of(3), none: of(8),
      total: document.querySelector('#fppQueue .queue-total').textContent, recs: [...document.querySelectorAll('#fpQueueList .rec-item')].map(at) }; });
    check('lengths', len.row === '3:00' && len.none === '' && len.total === '12 tracks \u00b7 24 min left' && len.recs.join() === '1:02:05,', len);
    await shot('queue');

    // ── The bar and the chips ──
    check('wave', wave && asked.waves.length === 1 && asked.waves[0] === QUEUE[3].name, asked.waves);
    const fill = () => T_(() => document.querySelector('#fpProgressFill').getBoundingClientRect().width / document.querySelector('#fpProgressBar').getBoundingClientRect().width);
    const bar = await (await page.$('#fpProgressBar')).boundingBox();
    const y = bar.y + bar.height / 2;
    await T_(() => { __sets.length = 0; });
    await page.mouse.move(bar.x + bar.width * 0.2, y); await page.mouse.down();
    for (let i = 1; i <= 5; i++) { await page.mouse.move(bar.x + bar.width * (0.2 + i / 10), y); await wait(30); }
    const early = await T_(() => __sets.length);
    await page.mouse.up(); await wait(900);
    const sets = await T_(() => __sets.slice()), f0 = await fill();
    await wait(2500);
    const f1 = await fill();
    check('one-seek-per-drag', early === 0 && sets.length === 1 && Math.abs(sets[0] - 0.7 * DUR) < 2, sets);
    check('wave-follows-playback', Math.abs(f0 - 0.7) < 0.03 && f1 > f0 && f1 - f0 < 0.04 && await T_(() => {
      const c = document.querySelector('#fpProgressFill canvas'), b = document.querySelector('#fpProgressBar'); return Math.abs(c.getBoundingClientRect().width - b.clientWidth) < 1 && getComputedStyle(c.parentElement).overflow === 'hidden'; }), [f0, f1]);
    const chips = await T_(() => ['#fpChipBpm', '#fpChipEnergy'].map((i) => document.querySelector(i).textContent));
    check('chips', chips.join() === '96 BPM,Energy' && await until(async () => { const c = await chip(); return c && c === await engNext(); }), [chips, await chip()]);

    // ── The finder, with the player around it ──
    await page.keyboard.press('/');
    check('slash', await T_(() => document.activeElement.id === 'fppInput' && T.store.fullPlayerOpen));
    const state = () => T_(() => { const a = [...document.querySelectorAll('audio')].filter((x) => !x.paused); return [T.store.playerIndex, a.length, T.store.shuffleEnabled, T.store.repeatMode, a[0]?.muted, T.store.playerVolume, T.store.fullPlayerOpen, T.store.currentPage].join(); });
    const before = await state(), seeks = await T_(() => __sets.length);
    await page.keyboard.type('own song mnpslrk 0/?', { delay: 15 });
    await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Shift+ArrowRight');
    await wait(300);
    check('typing-is-only-typing', before === await state() && await T_(() => __sets.length) === seeks && await T_(() => document.querySelector('#fppInput').value) === 'own song mnpslrk 0/?', before);
    await page.keyboard.press('Escape');
    const esc1 = await T_(() => document.querySelector('#fppInput').value === '' && document.activeElement.id === 'fppInput' && T.store.fullPlayerOpen);
    await page.keyboard.type('own song');
    await page.waitForSelector('#fppSearchList .fpp-add');
    await wait(400);
    const g2 = await T_(geometry);
    check('results-fit', !g2.bad.length && g2.title >= 110 && await T_(() => document.querySelector('#fppSearchList .track-len').textContent === '3:00'), { bad: g2.bad, title: g2.title });
    await shot('search');

    const row = (n) => page.locator('#fppSearchList .fpp-row').nth(n);
    await row(0).locator('.fpp-next').dblclick();
    await wait(300);
    let v = await q();
    check('next-once', v.i === 3 && v.n.length === 13 && v.n[4] === OWN[0].name, v.n.slice(3, 6));
    check('chip-says-the-new-next', await until(async () => (await chip()) === `Next: ${OWN[0].name} \u00b7 The Testers`, 6000) && await engNext() === await chip(), await chip());
    await row(1).locator('.fpp-add').click(); await wait(300);
    v = await q();
    check('add-at-the-end', v.n.length === 14 && v.n[13] === OWN[1].name && v.i === 3, v.n.length);
    if (three) {
      const to = page.locator('#fpQueueList [data-qp="6"]');
      await to.scrollIntoViewIfNeeded();
      if (!vp.hasTouch) await row(2).dragTo(to, { sourcePosition: { x: 120, y: 20 }, targetPosition: { x: 100, y: 5 } });
      else {
        const a = await row(2).locator('.fpp-grip').boundingBox(), b = await to.boundingBox(), cdp = await s.context.newCDPSession(page);
        const send = (type, x, yy) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: yy, id: 1 }] });
        await send('touchStart', a.x + 10, a.y + 15);
        for (let i = 1; i <= 8; i++) await send('touchMove', a.x + 10 + (b.x + 100 - a.x) * i / 8, a.y + 15 + (b.y + 6 - a.y - 15) * i / 8);
        await shot('drag');
        await send('touchEnd');
      }
      await wait(400);
      v = await q();
      check('drag-into-the-queue', v.n.length === 15 && v.n[6] === OWN[2].name && v.i === 3, v.n.slice(3, 8));
    }

    await tab('Library');
    await page.waitForSelector('#fppLibraryList .fpp-coll');
    await until(() => T_(() => document.querySelectorAll('#fppLibraryList .fpp-coll').length === 3), 5000);
    const lists = await page.locator('#fppLibraryList .fpp-title').allTextContents();
    check('library', lists.join() === 'Liked Songs,Downloaded tracks,zz My list', lists);
    await page.locator('#fppLibraryList .fpp-title', { hasText: 'zz My list' }).click();
    const inside = await until(() => T_(() => document.querySelectorAll('#fppLibraryList .fpp-add').length === 3), 5000);
    await shot('playlist');
    const n0 = (await q()).n.length;
    await page.click('#fppLibrarySub .fpp-btn'); await wait(500);
    v = await q();
    check('playlist-add-all', inside && v.n.length === n0 + 3 && v.n.slice(-3).join() === INSIDE.map((t) => t.name).join() && v.i === 3, v.n.slice(-3));
    await page.click('#fppLibrarySub .fpp-back');
    check('back-to-the-lists', await until(() => T_(() => document.querySelectorAll('#fppLibraryList .fpp-coll').length === 3 && T.store.fullPlayerOpen), 5000));

    // ── Resizing while it is open ──
    await tab('Search');
    const seen = [];
    for (const [w, h, want] of [[1280, 800, 'tabs'], [768, 1024, 'stack'], [390, 844, 'phone'], [1920, 1200, 'three'], [vp.width, vp.height, vp.layout]]) {
      await page.setViewportSize({ width: w, height: h }); await wait(450);
      const x = await T_(() => ({ l: document.querySelector('#fullPlayer').dataset.fpLayout, lists: document.querySelectorAll('#fpQueueList').length, rows: document.querySelectorAll('#fpQueueList [data-qp]').length,
        text: document.querySelector('#fppInput').value, side: !!document.querySelector('#fpQueueSide').getClientRects().length, open: T.store.fullPlayerOpen }));
      const fit = want === 'phone' ? [] : (await T_(geometry)).bad;
      seen.push([x.l === want, x.lists === 1, x.rows === v.n.length, x.text === 'own song', x.side === (want !== 'phone'), x.open, !fit.length].every(Boolean) ? want : JSON.stringify([w, h, x, fit]));
    }
    check('resize-while-open', seen.join() === `tabs,stack,phone,three,${vp.layout}`, seen);

    // ── A track that is not on disk: the thin line ──
    await T_(() => { T.store.playerIndex = T.names().indexOf('Unowned number 5'); return T.eng.loadAndPlay(); });
    await until(() => asked.waves.includes('Unowned number 5'), 8000); await wait(400);
    const line = await T_(() => [document.querySelector('.fp-progress').classList.contains('has-wave'), getComputedStyle(document.querySelector('#fpProgressBar'), '::after').display, getComputedStyle(document.querySelector('#fpProgressFill')).height]);
    check('thin-line-without-a-file', asked.waves.includes('Unowned number 5') && line.join() === 'false,block,4px', line);

    // ── Keep screen on ──
    const lock = (n, ms) => until(() => T_((x) => __lock.held === x, n), ms);
    const none = await T_(() => __lock.asked);
    await page.click('#fpKeepAwake');
    const held = await lock(1, 4000);
    await T_(() => { document.activeElement.blur(); });
    await page.keyboard.press('Escape');
    const closed = await T_(() => !T.store.fullPlayerOpen), let_go = await lock(0, 2500);
    await wait(700); await T_(() => T.fp.openFullPlayer());
    const again = await lock(1, 4000);
    check('keep-awake', none === 0 && held && closed && let_go && again, [none, held, closed, let_go, again]);
    check('reopens-on-the-queue', three || await T_(() => !document.querySelector('#fppQueue').hidden && document.querySelector('#fpQueueList .now-playing').getBoundingClientRect().height > 0));
    check('escape', esc1);
    check('online-never-asked', asked.online === 0, asked.online);
    check('no-page-errors', !s.errors.length, s.errors.join(' | ').slice(0, 300));
  } finally { await s.browser.close(); }
}

async function phone(name, vp) {
  const s = await start(vp, name);
  const { page, asked, wait } = s;
  const check = (id, ok, d = '') => R.check(id, name, !!ok, typeof d === 'string' ? d : JSON.stringify(d));
  try {
    await wait(4000);
    const v = await page.evaluate(() => { const see = (x) => [...document.querySelectorAll(x)].some((e) => e.getClientRects().length); return { layout: document.querySelector('#fullPlayer').dataset.fpLayout,
      extra: ['#fpQueueSide', '.fp-backdrop', '.fp-chips', '#fpKeepAwake', '.fp-wave'].filter(see), handle: see('.fp-drag-handle') && see('#fpQueueTop'), rows: document.querySelectorAll('#fpQueueList [data-qp]').length, bar: document.querySelector('#fpProgressBar').clientHeight }; });
    check('unchanged', v.layout === 'phone' && !v.extra.length && v.handle && !v.rows && v.bar === 24, v);
    check('asks-nothing-new', !asked.waves.length && !asked.tracks && !asked.online && await page.evaluate(() => __lock.asked === 0), asked);
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/big-phone-player.png` });
    await page.click('#fpQueueTop'); await wait(900);
    const l = await page.evaluate(() => { const e = document.querySelector('#fpQueuePanelList'); const W = innerWidth;
      const a = (i) => getComputedStyle(e.querySelector(`[data-qi="${i}"] .qi-artist`), '::before').content;
      return { row: a(3), none: a(8), total: e.previousElementSibling.textContent, title: Math.min(...[...e.querySelectorAll('.qi-title, .rec-name')].map((t) => t.clientWidth)),
        out: [...e.querySelectorAll('button, .track-len')].filter((b) => b.getBoundingClientRect().right > W).length }; });
    check('queue-lengths', l.row === '"3:00"' && /^(""|none)$/.test(l.none) && l.total === '12 tracks \u00b7 24 min left' && l.title >= 110 && !l.out, l);
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/big-phone-queue.png` });
    check('no-page-errors', !s.errors.length, s.errors.join(' | ').slice(0, 300));
  } finally { await s.browser.close(); }
}

for (const [name, vp] of Object.entries(VPS)) {
  if (only && only !== name) continue;
  try { await (name === 'phone' ? phone : wide)(name, vp); } catch (e) { R.check('run', name, false, String(e.message).split('\n').slice(0, 3).join(' ')); }
}
process.exit(R.done() ? 0 : 1);
