// The player on every screen size: nothing in the action row or the mini bar runs off or
// over something else, queue titles are readable, the seek bar can be dragged (one seek
// per gesture, in both engines, while casting and under remote control), the art answers
// a tap and a swipe the way the buttons do, Clear can be undone, a cast says where it plays.
//
//   node tests/e2e/audit/ux_player.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_player.mjs [phone|tablet|desktop] --tree   # the page from this tree
//   MS_ENGINES=classic node tests/e2e/audit/ux_player.mjs phone --tree
//
// Account claude_test, device e2e-ux-player. Everything the player talks to is answered
// here (the queue, playlists, the sound itself, cast, remote control): no track is
// streamed, no receiver or other device is touched, nothing is written on the server.
// MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const engines = (process.env.MS_ENGINES || 'dj,classic').split(',');
const DUR = 180;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

// Three minutes of a quiet tone: 8 kHz, 8 bit, mono.
function wav() {
  const rate = 8000, n = rate * DUR, b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(4 * Math.sin(i / 6));
  return b;
}
const SOUND = wav();

async function run(vp, engine) {
  const tag = `${vp}/${engine}`;
  console.log(`\n── ${tag}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: 'ux-player', worktree });
  const { page, context } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxplayer-${vp}-${engine}-${n}.png` }); };
  const calls = [];   // { op, body } of everything answered here
  const rx = { active: false, state: 'PLAYING', pos: 40 };
  const json = (r, o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
  const since = (n, re) => calls.slice(n).filter((c) => re.test(c.op));
  try {
    // ── the fakes ──
    // The page casts only to the receiver chosen in the settings (cast.js _resolveRenderer).
    const receiver = (await page.evaluate(() => fetch('/api/settings', { headers: { Authorization: 'Bearer ' + localStorage.getItem('ms_token') } }).then((r) => r.json()))).dlna_renderer_url || 'http://192.0.2.1/';
    await context.route('**/api/player/queue**', (r) => {
      if (r.request().method() === 'GET') return json(r, { queue: [] });
      calls.push({ op: 'player/queue', body: r.request().postDataJSON() });
      return json(r, { status: 'ok' });
    });
    await context.route('**/api/player/stream?**', (r) => {
      const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
      const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
      return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: {
        'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
    });
    await context.route('**/api/player/prewarm', (r) => json(r, {}));
    await context.route('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: Array.from({ length: 8 }, (_, i) => ({ name: `Suggested track number ${i}`, artist: 'Somebody' })) }));
    await context.route('**/api/library/upnext', (r) => json(r, { id: 'zz-ux-upnext', name: '__upnext_ux', tracks: [] }));
    await context.route('**/api/library/playlist/**', (r) => { calls.push({ op: r.request().url().split('/api/')[1], body: r.request().postDataJSON?.() }); return json(r, { matched: 0, missing: [] }); });
    // A streamed mix the server is still fetching.
    await context.route('**/api/player/mix-stream?**', (r) => r.fulfill({ status: 200, body: SOUND, headers: { 'Content-Type': 'audio/wav' } }));
    await context.route('**/api/player/mix-stream-status**', (r) => json(r, { ok: true, cached: false, building: true }));
    await context.route('**/api/player/client-log', (r) => json(r, {}));
    await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
    await context.route('**/api/remote/**', (r) => {
      const op = r.request().url().split('/api/')[1];
      if (/command/.test(op)) { calls.push({ op, body: r.request().postDataJSON() }); return json(r, { status: 'ok', cmd_id: calls.length }); }
      if (/queue/.test(op)) return json(r, { queue: [], current_index: -1 });
      return /events|token/.test(op) ? r.abort() : json(r, { devices: [] });
    });
    await context.route('**/api/dlna/**', (r) => {
      const op = r.request().url().split('/api/')[1].split('?')[0];
      let body = null; try { body = r.request().postDataJSON(); } catch {}
      calls.push({ op, body });
      if (op === 'dlna/devices') return json(r, { devices: [{ id: 'ux1', name: 'Test speaker', location: receiver }] });
      if (op === 'dlna/cast') rx.active = true;
      if (op === 'dlna/stop') rx.active = false;
      if (op === 'dlna/seek') rx.pos = body.position_seconds;
      if (op === 'dlna/pause') rx.state = 'PAUSED_PLAYBACK';
      if (op === 'dlna/status') return json(r, !rx.active ? { active: false } : { active: true, device: 'Test speaker', device_id: 'ux1', state: rx.state, position_seconds: rx.pos, duration_seconds: DUR, volume: 20 });
      return json(r, { status: 'ok' });
    });

    await page.evaluate((e) => localStorage.setItem('ms_player_engine', e), engine);
    await page.addInitScript(() => {
      // Every position somebody sets on a deck.
      window.__sets = [];
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...d, set(v) { window.__sets.push(v); d.set.call(this, v); } });
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
    await wait(1200);
    await page.evaluate(async () => {
      const src = document.querySelector('script[src*="/static/js/app.js"]').src;
      const load = (n) => import(src.replace('app.js', n + '.js'));
      const [store, upnext, queue, bpm, ctx, active] = await Promise.all(['store', 'upnext', 'queue', 'bpm', 'contextmenu', 'player_active'].map(load));
      window.__t = { store: store.store, upnext, queue, bpm, ctx, eng: await active.getPlayerModule() };
      const T = Array.from({ length: 14 }, (_, i) => ({ name: `Queue track number ${i}`, artist: `Artist ${i}`, type: 'track', duration_ms: 180000 }));
      bpm.primeBpmCache(T.map((t, i) => ({ ...t, bpm: 90 + i, energy: 0.5, feature_version: 5, camelot: '8A' })));
      window.__t.T = T;
    });
    const play = (idx = 0) => page.evaluate(async (i) => {
      const { store, upnext, T } = window.__t;
      await upnext.playTracks(T.slice(), i);
      store.playlistMode = store.playlistMode || { id: 'zz-ux-upnext', name: 'Up Next' };
    }, idx);
    const st = () => page.evaluate(() => {
      const { store } = window.__t;
      const decks = [...document.querySelectorAll('audio')];
      const a = decks.find((x) => !x.paused && x.src);
      return { i: store.playerIndex, n: store.playerQueue.length, playing: !!a, t: a ? a.currentTime : -1,
        cast: !!store.castDevice, full: store.fullPlayerOpen, label: document.querySelector('.fp-source').textContent };
    });
    const until = async (f, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(100)) { const v = await f(); if (v) return v; } return null; };
    const openFull = async () => { if (!(await st()).full) { await page.evaluate(() => document.querySelector('#playerImg').click()); await wait(700); } };

    await page.mouse.click(3, 3);   // sound needs a gesture first
    await play(0);
    check(`${tag}: a track plays`, await until(async () => (await st()).t > 0.5));

    // ── the mini bar ──
    const bar = () => page.evaluate(() => {
      const box = (q) => { const e = document.querySelector(q); const r = e.getBoundingClientRect(); return e.offsetParent === null && getComputedStyle(e).position !== 'fixed' || !r.width ? null : r; };
      // As on a playing library track: the badge and the prefetch strip filled in.
      const b = document.querySelector('#playerSourceBadge'); if (!b.textContent) { b.textContent = 'LOCAL'; b.className = 'source-badge source-local'; }
      const p = document.querySelector('#prefetchStatus'); if (!p.textContent) p.innerHTML = '<span class="src-badge live">MP3</span><span class="prefetch-dot ready"></span><span class="prefetch-dot ready"></span>';
      const text = box('.player-bar .player-text');
      const clip = getComputedStyle(document.querySelector('.player-bar .player-text')).overflow === 'hidden';
      const first = document.querySelector('.player-controls').getBoundingClientRect().left;
      const spill = clip ? [] : ['#playerSourceBadge', '#prefetchStatus'].filter((q) => { const r = box(q); return r && r.right > first; });
      const right = Math.max(...[...document.querySelectorAll('.player-bar button, .player-bar input')].map((e) => e.getBoundingClientRect()).filter((r) => r.width).map((r) => r.right));
      const artist = box('#playerArtist');
      return { text: text ? Math.round(text.width) : 0, artist: artist ? Math.round(artist.width) : 0, spill, off: Math.max(0, Math.round(right - window.innerWidth)) };
    });
    let b = await bar();
    if (vp === 'phone') check(`${tag}: mini bar: the title and artist have room, nothing lies over the controls`, b.text >= 110 && b.artist >= 30 && !b.spill.length, JSON.stringify(b));
    if (vp === 'phone') await shot('bar');
    if (vp === 'tablet') {
      const size = page.viewportSize();
      const seen = [];
      for (const w of [641, 768, 900]) { await page.setViewportSize({ width: w, height: 1024 }); await wait(250); seen.push({ w, ...(await bar()) }); if (w === 768) await shot('bar-768'); }
      await page.setViewportSize(size); await wait(250);
      check(`${tag}: bar at 641–900 px: a title, nothing off the edge or over the controls`, seen.every((x) => x.text >= 110 && !x.off && !x.spill.length), JSON.stringify(seen));
    }

    // ── the full player: action row and queue ──
    await openFull();
    const row = () => page.evaluate(() => {
      // As with a playlist playing: the engines show the ninth button.
      document.querySelector('#fpRemoveFromPlaylist').style.display = '';
      const side = document.querySelector('#fpPlayerSide').getBoundingClientRect();
      const els = [...document.querySelectorAll('.fp-controls button, .fp-actions button, .fp-actions input')].filter((e) => e.getClientRects().length);
      const out = els.filter((e) => { const r = e.getBoundingClientRect(); return r.left < side.left || r.right > side.right || r.bottom > side.bottom; }).map((e) => e.id);
      const rects = els.map((e) => e.getBoundingClientRect());
      const over = rects.some((a, i) => rects.some((c, j) => j > i && a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1));
      return { n: els.length, out, over };
    });
    const titles = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll('#fpQueueList .queue-item')].slice(0, 6);
      const w = rows.map((r) => Math.round(r.querySelector('.qi-info').getBoundingClientRect().width));
      const cut = rows.some((r) => [...r.children].some((c) => c.getBoundingClientRect().right > r.getBoundingClientRect().right + 1));
      return { min: Math.min(...w), cut };
    });
    const widths = { phone: [[390, 844], [360, 740]], tablet: [[1024, 768], [768, 1024], [641, 900]], desktop: [[1280, 900], [1200, 800], [1110, 800]] }[vp];
    const size = page.viewportSize();
    const rows = [], tw = [];
    for (const [w, h] of widths) {
      await page.setViewportSize({ width: w, height: h }); await wait(350);
      rows.push({ w, ...(await row()) });
      if (vp !== 'phone') tw.push({ w, ...(await titles()) });
      await shot(`full-${w}`);
    }
    await page.setViewportSize(size); await wait(300);
    check(`${tag}: every action button is on screen, none over another`, rows.every((r) => r.n >= 12 && !r.out.length && !r.over), JSON.stringify(rows));
    if (vp !== 'phone') check(`${tag}: queue titles are readable`, tw.every((r) => r.min >= 85 && !r.cut), JSON.stringify(tw));

    // ── dragging the seek bar ──
    let box, y;
    const X = (f) => box.x + box.width * f;
    const find = async () => { box = await (await page.$('#fpProgressBar')).boundingBox(); y = box.y + box.height / 2; };
    const cdp = vp === 'desktop' ? null : await context.newCDPSession(page);
    const touch = (type, f) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: X(f), y }] });
    const down = async (f) => (await find(), cdp ? touch('touchStart', f) : page.mouse.move(X(f), y).then(() => page.mouse.down()));
    const move = (f) => (cdp ? touch('touchMove', f) : page.mouse.move(X(f), y));
    const up = () => (cdp ? touch('touchEnd') : page.mouse.up());
    const view = () => page.evaluate(() => {
      const bar = document.querySelector('#fpProgressBar').getBoundingClientRect();
      const fills = [...document.querySelectorAll('#fpProgressBar > div')].map((e) => e.getBoundingClientRect().width);
      const [m, s] = document.querySelector('.fp-times').innerText.trim().split(/\s+/)[0].split(':').map(Number);
      return { fill: Math.max(...fills) / bar.width, t: m * 60 + s };
    });
    const drag = async (from, to) => { await down(from); for (let i = 1; i <= 8; i++) { await move(from + (to - from) * i / 8); await wait(40); } };

    await wait(400);
    await page.evaluate(() => { window.__sets.length = 0; });
    await drag(0.2, 0.7);
    await wait(400);   // timeupdates come meanwhile
    const held = await view();
    const setsHeld = await page.evaluate(() => window.__sets.length);
    await shot('dragging');
    await up();
    const landed = await until(async () => { const x = await st(); return x.t > 0.68 * DUR && x.t < 0.8 * DUR ? x : null; }, 12000);
    await wait(500);
    const sets = await page.evaluate(() => window.__sets.slice());
    check(`${tag}: a drag shows where it is, without seeking yet`, Math.abs(held.fill - 0.7) < 0.03 && Math.abs(held.t - 0.7 * DUR) <= 3 && setsHeld === 0, `${JSON.stringify(held)}, ${setsHeld} seeks`);
    check(`${tag}: it seeks once, on release`, landed && sets.length === 1 && Math.abs(sets[0] - 0.7 * DUR) < 4, `at ${landed && landed.t.toFixed(1)}, sets ${sets.map((x) => x.toFixed(1))}`);
    await page.evaluate(() => { window.__sets.length = 0; });
    await down(0.3); await up(); await wait(900);
    const tap = await page.evaluate(() => window.__sets.slice());
    check(`${tag}: a tap is still one seek`, tap.length === 1 && Math.abs(tap[0] - 0.3 * DUR) < 4, tap.map((x) => x.toFixed(1)).join(', '));
    const slider = await page.evaluate(() => {
      const e = document.querySelector('#fpProgressBar'); e.focus();
      return { focus: document.activeElement === e, role: e.getAttribute('role'), text: e.getAttribute('aria-valuetext'), now: +e.getAttribute('aria-valuenow') };
    });
    check(`${tag}: the seek bar is a slider for the keyboard`, slider.focus && slider.role === 'slider' && /of 3:00/.test(slider.text) && slider.now > 20 && slider.now < 45, JSON.stringify(slider));
    if (slider.focus) {
      const t0 = (await st()).t;
      await page.keyboard.press('ArrowRight'); await wait(500);
      const t1 = (await st()).t;
      check(`${tag}: → on it seeks 5 s on`, t1 - t0 > 4 && t1 - t0 < 9, `${t0.toFixed(1)} → ${t1.toFixed(1)}`);
    }

    // ── Space on a button reached by keyboard ──
    if (vp === 'desktop') {
      const sh0 = await page.evaluate(() => window.__t.store.shuffleEnabled);
      await page.focus('#fpClose'); await page.keyboard.press('Tab');
      await page.focus('#fpShuffle'); await page.keyboard.press('Space'); await wait(300);
      const a = await st(), sh1 = await page.evaluate(() => window.__t.store.shuffleEnabled);
      check(`${tag}: Space presses the focused button, the music plays on`, sh1 !== sh0 && a.playing, `shuffle ${sh0} → ${sh1}, playing ${a.playing}`);
      await page.mouse.click(X(0.5), y - 60);   // the pointer again: Space is play / pause
      await page.evaluate((v) => { if (window.__t.store.shuffleEnabled !== v) document.querySelector('#fpShuffle').click(); }, false);
      await page.keyboard.press('Space'); await wait(300);
      const c = await st();
      await page.keyboard.press('Space'); await wait(300);
      check(`${tag}: after a click Space is play / pause`, a.playing ? !c.playing : c.playing);
    }

    // ── the art: a swipe back is Previous (shuffle history), even late in the track ──
    const art = await (await page.$('.fp-art-wrap')).boundingBox();
    const ax = art.x + art.width / 2, ay = art.y + art.height / 2;
    if (cdp) {
      await page.evaluate(() => { const { store } = window.__t; if (!store.shuffleEnabled) document.querySelector('#fpShuffle').click(); });
      const i0 = (await st()).i;
      // The order is random: ask for a next track that is not the neighbour above i0's row.
      const i1 = await page.evaluate(async () => { const { eng, store, queue } = window.__t; const at = store.playerIndex; queue.restoreShuffleOrder({ played: [], tail: [9, 4, 2, 7] }); await eng.nextTrack({ reason: 'user' }); return new Promise((r) => { const t = setInterval(() => { if (store.playerIndex !== at) { clearInterval(t); r(store.playerIndex); } }, 50); setTimeout(() => { clearInterval(t); r(store.playerIndex); }, 5000); }); });
      await until(async () => { const x = await st(); return x.t > 3.5 && x.t < 60; }, 20000);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: ax, y: ay }] });
      for (let i = 1; i <= 8; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: ax + i * 15, y: ay }] }); await wait(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await wait(1200);
      const i2 = (await st()).i;
      check(`${tag}: swiping the art back under shuffle returns to the track before`, i1 !== i0 && i2 === i0, `${i0} → ${i1} → ${i2}`);
      await page.evaluate(() => { const { store } = window.__t; if (store.shuffleEnabled) document.querySelector('#fpShuffle').click(); });
    }

    // ── the menu of the playing track ──
    const menu = await page.evaluate(() => {
      const { ctx, store } = window.__t;
      const labels = (i) => ctx.buildActionsFor(store.playerQueue[i], 'queue-track', { queueIndex: i }).map((a) => (a.divider ? '—' : a.label));
      return { cur: labels(store.playerIndex), other: labels(store.playerIndex + 1) };
    });
    check(`${tag}: the playing track offers "More like this" and no dead entries`,
      menu.cur[0] === 'More like this' && !menu.cur.includes('Play next') && menu.other.includes('Play next') && menu.other.includes('More like this'), JSON.stringify(menu.cur.slice(0, 4)));

    // ── touch targets ──
    if (cdp) {
      if (vp === 'phone') { await page.evaluate(() => document.querySelector('#fpQueueTop').click()); }
      const list = vp === 'phone' ? '#fpQueuePanelList' : '#fpQueueList';
      await page.waitForSelector(`${list} .rec-item`, { state: 'attached', timeout: 10000 });
      await wait(500);
      const small = await page.evaluate((list) => {
        const p = document.querySelector('#remoteDevicesPanel'); p.style.display = '';
        p.innerHTML = '<div class="remote-device-row"><div class="rdr-info"></div><div class="rdr-actions"><button class="rdr-btn">Control</button><button class="rdr-btn">Send to</button></div></div>';
        const head = list === '#fpQueueList' ? '#fpQueueSide .panel-header .btn-logout' : '#fpQueuePanel .panel-header .btn-logout, #fpQueuePanel .panel-close';
        const out = [];
        for (const [q, min] of [[`${list} .rec-actions button`, 40], [`${list} .recs-refresh`, 40], [`${list} .recs-mood`, 36], ['.rdr-btn', 40], [head, 40]]) {
          const r = [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect()).filter((x) => x.width);
          if (!r.length || r.some((x) => Math.round(x.height) < min || (min === 40 && x.width < 40))) out.push(`${q}: ${r.slice(0, 3).map((x) => `${Math.round(x.width)}x${Math.round(x.height)}`)}`);
        }
        p.style.display = 'none'; p.innerHTML = '';
        return out;
      }, list);
      check(`${tag}: recommendation, device and queue header buttons fit a finger`, !small.length, small.join(' | '));
      const more = await page.evaluate(async (l) => {
        const b = [...document.querySelectorAll(`${l} .rec-item .rec-actions button`)].filter((x) => x.offsetParent);
        const k = b.find((x) => x.matches('.kebab-btn')); if (!k) return { row: b.length };
        const row = k.closest('.rec-item'), name = row.querySelector('.rec-name'); k.scrollIntoView({ block: 'center' }); k.click();
        const items = [...document.querySelectorAll('.ctx-menu .ctx-menu-item')];
        const labels = items.map((x) => x.textContent.trim()), was = name.textContent;
        items.find((x) => /Dismiss/.test(x.textContent))?.click(); await new Promise((d) => setTimeout(d, 300));
        return { labels, was, room: name.clientWidth, still: [...document.querySelectorAll(`${l} .rec-name`)].some((x) => x.textContent === was) };
      }, list);
      check(`${tag}: a recommendation can be dismissed from its ⋯`, more.labels && more.labels.some((x) => /playlist/i.test(x)) && more.still === false, JSON.stringify(more));
      await page.evaluate((l) => { const e = document.querySelector(l); e.scrollTop = e.scrollHeight; }, list); await wait(200);
      await shot('recs');
      if (vp === 'phone') { await page.evaluate(() => document.querySelector('#fpQueuePanelClose').click()); await wait(600); }
    }

    // ── casting ──
    await openFull();
    await page.evaluate(() => document.querySelector('#fpCastBtn').click());
    await until(async () => (await st()).cast, 8000);
    await wait(2600);
    const cast = await page.evaluate(() => {
      const v = document.querySelector('#fpCastVol').getBoundingClientRect(), i = document.querySelector('#fpCastVolume').getBoundingClientRect();
      return { label: document.querySelector('.fp-source').textContent, title: document.querySelector('#fpCastBtn').title, gap: Math.round(window.innerHeight - i.bottom), h: Math.round(v.height) };
    });
    check(`${tag}: a cast says where it plays and how to end it`, /Playing on Test speaker/.test(cast.label) && /Stop casting to Test speaker/.test(cast.title), JSON.stringify(cast));
    check(`${tag}: the speaker's volume is clear of the screen edge`, cast.gap >= 16, `${cast.gap} px`);
    await shot('cast');
    let n1 = calls.length;
    await drag(0.2, 0.6); const heldCast = await view(); await up(); await wait(700);
    const sk = since(n1, /dlna\/seek/);
    check(`${tag}: a drag seeks the receiver once`, sk.length === 1 && Math.abs(sk[0].body.position_seconds - 0.6 * DUR) < 4 && Math.abs(heldCast.fill - 0.6) < 0.03, `${sk.map((c) => c.body.position_seconds)}, fill ${heldCast.fill.toFixed(2)}`);
    if (cdp) {
      n1 = calls.length;
      await page.touchscreen.tap(ax, ay); await wait(800);
      const c = await st();
      check(`${tag}: a tap on the art pauses the speaker and stays silent here`, since(n1, /dlna\/pause/).length === 1 && !c.playing, `${since(n1, /pause|play$/).map((x) => x.op)}, local ${c.playing}`);
    }
    // Clear leaves the speaker playing: Undo must still work, and not touch the speaker.
    rx.state = 'PLAYING';
    await until(() => page.evaluate(() => window.__t.store.playerPlaying), 8000);
    const before = await page.evaluate(() => { const { store } = window.__t; window.__q = store.playerQueue; return store.playerIndex; });
    n1 = calls.length;
    await page.evaluate(() => document.querySelector('#fpClearQueue').click());
    await wait(800);
    const gone = (await st()).n;
    await page.evaluate(() => document.querySelector('#toastMsg button')?.click());
    await wait(800);
    const cu = await page.evaluate(() => { const { store } = window.__t; return { same: store.playerQueue === window.__q, i: store.playerIndex, playing: store.playerPlaying, bar: document.body.classList.contains('player-active'), cast: !!store.castDevice, t: document.querySelector('#playerTimeCurrent').textContent }; });
    check(`${tag}: Undo of Clear works during a cast, and the speaker plays on`, gone === 0 && cu.same && cu.i === before && cu.playing && cu.bar && cu.cast && cu.t !== '0:00' && !since(n1, /dlna\/(cast|stop|pause|play|seek)$/).length, `${gone}, ${JSON.stringify(cu)}, ${since(n1, /dlna/).map((c) => c.op)}`);
    await openFull();
    await page.evaluate(() => document.querySelector('#fpCastBtn').click());
    await until(async () => !(await st()).cast, 8000);
    const after = await page.evaluate(() => ({ label: document.querySelector('.fp-source').textContent, title: document.querySelector('#fpCastBtn').title }));
    check(`${tag}: … and stops saying so`, !/Playing on/.test(after.label) && /^Speakers: cast to /.test(after.title), JSON.stringify(after));

    // ── Clear, and back ──
    await play(3); await until(async () => (await st()).t > 1);
    await page.evaluate(() => window.__t.eng.seekToFraction(0.4)); await until(async () => (await st()).t > 72.5);
    await openFull();
    await page.evaluate(() => { window.__q = window.__t.store.playerQueue; });
    if (vp === 'phone') { await page.evaluate(() => document.querySelector('#fpQueueTop').click()); await wait(500); }
    n1 = calls.length;
    await page.evaluate((q) => document.querySelector(q).click(), vp === 'phone' ? '#fpQueueClear' : '#fpClearQueue');
    await wait(1000);
    const cl = await st();
    const undo = await page.evaluate(() => { const b = document.querySelector('#toastMsg button'); return b && !b.disabled ? b.textContent : null; });
    check(`${tag}: Clear closes the full player and offers Undo`, cl.n === 0 && !cl.full && undo === 'Undo', `${JSON.stringify(cl)}, ${undo}`);
    await shot('cleared');
    if (undo) await page.click('#toastMsg button');
    await wait(1500);
    const back = await page.evaluate(() => ({ same: window.__t.store.playerQueue === window.__q, bar: document.body.classList.contains('player-active'), title: document.querySelector('#playerTitle').textContent, mode: window.__t.store.playlistMode?.name }));
    const st2 = await st();
    const writes = since(n1, /replace-by-name/).map((c) => c.body.tracks.length);
    check(`${tag}: Undo puts the queue back, paused, on the server too`, back.same && back.bar && st2.i === 3 && !st2.playing && back.title === 'Queue track number 3' && writes.at(-1) === 14, `${JSON.stringify(back)} index ${st2.i}, Up Next writes ${writes}`);
    await wait(1500);   // the queue is saved two seconds after the change
    const where = await page.evaluate(() => ({ t: document.querySelector('#playerTimeCurrent').textContent, fill: parseFloat(document.querySelector('#playerProgressFill').style.width) }));
    const saved = since(n1, /^player\/queue/).map((c) => c.body.position_seconds);
    check(`${tag}: … where it was, on the bar and in the saved queue`, /^1:1\d$/.test(where.t) && where.fill > 39 && where.fill < 45 && saved.at(-1) > 71 && saved.at(-1) < 80, `${JSON.stringify(where)}, saved ${saved}`);
    if (undo) {
      await page.evaluate(() => document.querySelector('#playerPlayPause').click());
      const on = await until(async () => { const x = await st(); return x.playing && x.t > 1 && x; }, 8000);
      check(`${tag}: … and it plays on from there`, on && on.t > 71 && on.t < 85, JSON.stringify(on));
    }
    // ── a recommendation playing outside the queue ──
    const rec = (empty) => page.evaluate(async (e) => {
      const { eng, store } = window.__t;
      if (e) { store.playerQueue = []; store.playerIndex = -1; }
      eng.playRecTrack({ name: 'Rec virtual', artist: 'Somebody', type: 'track', duration_ms: 180000 });
    }, empty);
    const recPlays = () => until(async () => { const x = await st(); return x.t > 0.5 && x.t < 30 && await page.evaluate(() => document.querySelector('#playerTitle').textContent === 'Rec virtual'); });
    await rec(false); await recPlays();
    const recMenu = await page.evaluate(() => { const { ctx, store } = window.__t; return ctx.buildActionsFor(store.playerQueue[store.playerIndex], 'queue-track', { queueIndex: store.playerIndex }).map((a) => a.label); });
    check(`${tag}: while it plays, the current queue row can be played from its menu`, recMenu[0] === 'Play now', JSON.stringify(recMenu.slice(0, 3)));
    await rec(true); const heard = await recPlays();
    await page.evaluate(() => document.querySelector('#fpClearQueue').click()); await wait(1000);
    const rc0 = await st();
    check(`${tag}: Clear with an empty queue stops it`, heard && !rc0.playing && !(await page.evaluate(() => document.body.classList.contains('player-active'))), JSON.stringify(rc0));

    // ── a paused mix still being fetched: a refused seek leaves the bar where the music is ──
    await page.evaluate(async () => {
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'buffered');
      Object.defineProperty(HTMLMediaElement.prototype, 'buffered', { ...d, get() { return String(this.src).includes('mix-stream') ? { length: 1, start: () => 0, end: () => 20 } : d.get.call(this); } });
      await window.__t.upnext.playTracks([{ name: 'Mix', artist: 'DJ', type: 'track', mix_url: 'https://example.invalid/zz-ux', duration_ms: 180000 }], 0);
    });
    const mixPlays = await until(async () => { const x = await st(); return x.t > 1.5 && x.t < 15; });
    await page.evaluate(() => document.querySelector('#playerPlayPause').click()); await wait(400);
    await openFull();
    await down(0.7); await up(); await wait(1200);
    const ref = { ...(await view()), toast: await page.evaluate(() => document.querySelector('#toastMsg').textContent) };
    check(`${tag}: a seek refused in a paused mix puts the bar back`, mixPlays && /once it has been fetched/.test(ref.toast) && ref.t < 15 && ref.fill < 0.1, JSON.stringify(ref));
    await page.evaluate(() => { document.activeElement?.blur(); });
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight');
    await wait(1500);
    const keys = await view();
    check(`${tag}: … and so does an arrow key's`, keys.t < 15 && keys.fill < 0.1, JSON.stringify(keys));

    // ── under remote control the same drag stays one command, and no local seek (last: it is faked
    // through the store, which leaves the page painted as a remote) ──
    await openFull();
    const n0 = calls.length;
    await page.evaluate(() => {
      const { store } = window.__t; window.__sets.length = 0;
      store.remoteDevices = { t1: { id: 't1', name: 'Other', online: true, playing: true, track: { name: 'R', artist: 'R' }, duration: 200, position_seconds: 10 } };
      store.remoteTarget = 't1';
    });
    await down(0.4); await up(); await wait(500);
    const rc = since(n0, /remote\/command/), local = await page.evaluate(() => { const { store } = window.__t; const n = window.__sets.length; store.remoteTarget = null; store.remoteDevices = {}; return n; });
    check(`${tag}: remote control: one seek command, nothing here`, rc.length === 1 && /seek/.test(rc[0].body.action) && local === 0, `${rc.map((c) => c.body.action)}, ${local} local`);

    // ── Back with the DJ controls open; "Show artist" from inside the player ──
    await play(3); await until(async () => (await st()).t > 0.3);
    const flags = () => page.evaluate(() => { const { store } = window.__t; return { full: !!store.fullPlayerOpen, queue: !!(store.fpQueuePanelOpen || store.queuePanelOpen), page: store.currentPage,
      drawer: document.querySelector('#fpDjPanel').classList.contains('open'), at: (history.state || {}).layer || (history.state || {}).page }; });
    if (engine === 'dj') {
      await openFull(); await page.click('#fpDjPanelBtn'); await wait(400);
      await page.goBack(); await wait(600);
      let f = await flags();
      check(`${tag}: Back closes the DJ controls, not the player`, f.full && !f.drawer && f.at === 'fullPlayer', JSON.stringify(f));
      await openFull();
      if (!(await flags()).drawer) await page.click('#fpDjPanelBtn');
      await wait(400);
      await page.evaluate(() => document.querySelector('#fpClose').click()); await wait(600);
      await openFull(); f = await flags();
      check(`${tag}: … and a closed player does not reopen under them`, f.full && !f.drawer, JSON.stringify(f));
      if (f.drawer) await page.evaluate(() => document.querySelector('#fpDjPanelClose').click());
    }
    if ((await flags()).full) { await page.evaluate(() => document.querySelector('#fpClose').click()); await wait(600); }
    await context.route('**/api/search?**', (r) => json(r, { results: [] }));
    await page.evaluate(() => document.querySelector('.bnav-btn[data-page="discover"], .nav-btn[data-page="discover"]').click()); await wait(500);
    const from = (await flags()).page;
    await openFull();
    if (vp === 'phone') { await page.evaluate(() => document.querySelector('#fpQueueTop').click()); await wait(500); }
    await page.evaluate((l) => { document.querySelectorAll(`${l} .queue-item .kebab-btn`)[4].click(); [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].find((x) => /Go to artist/.test(x.textContent)).click(); }, vp === 'phone' ? '#fpQueuePanelList' : '#fpQueueList');
    await wait(1000);
    const there = await flags();
    check(`${tag}: "Go to artist" on a queue row uncovers the results`, from === 'discover' && there.page === 'search' && !there.full && !there.queue && there.at === 'search', JSON.stringify(there));
    await page.goBack(); await wait(600);
    const again = await flags();
    check(`${tag}: … and one Back returns to the page it came from`, again.page === 'discover' && !again.full && !again.queue, JSON.stringify(again));

    check(`${tag}: no page errors`, !s.errors.length, s.errors.slice(0, 2).join(' | '));
  } catch (e) {
    check(`${tag}: scenario ran`, false, String((e && e.stack) || e).slice(0, 400));
    await shot('error').catch(() => {});
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) for (const engine of engines) await run(vp, engine);
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
