// UX review 2026-12-29, wave 2B / player. One run, three viewports, nothing written: the
// queue, the playlist, the audio, the recommendations and the device events are faked.
//   flock -w 400 /tmp/ms-browser.lock timeout 200 node tests/e2e/audit/uxr2b_player.mjs --tree
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, swipe } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const SHOTS = (args.find((a) => a.startsWith('--shots=')) || '').slice(8);
const DUR = 180, PL = 'zz-uxr2b-player-pl';
let vp = '';
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${vp}] ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

const rate = 8000, n = rate * DUR, SOUND = Buffer.alloc(44 + n, 128);
SOUND.write('RIFF', 0); SOUND.writeUInt32LE(36 + n, 4); SOUND.write('WAVEfmt ', 8); SOUND.writeUInt32LE(16, 16);
SOUND.writeUInt16LE(1, 20); SOUND.writeUInt16LE(1, 22); SOUND.writeUInt32LE(rate, 24); SOUND.writeUInt32LE(rate, 28);
SOUND.writeUInt16LE(1, 32); SOUND.writeUInt16LE(8, 34); SOUND.write('data', 36); SOUND.writeUInt32LE(n, 40);

const T = Array.from({ length: 5 }, (_, i) => ({ id: `uxr2b-${i}`, name: `Uxr2b track ${i}`, artist: `Uxr2b artist ${i}`, type: 'track', image: '/uxr2b-cover.svg', duration_ms: DUR * 1000 }));
const RECS = Array.from({ length: 3 }, (_, i) => ({ name: `Uxr2b pick ${i}`, artist: 'Uxr2b rec', duration_ms: 200000 }));

async function run(viewport) {
  vp = viewport;
  const device = `uxr2b-player-${viewport}`;
  const s = await open({ viewport, device, worktree });
  const { page, context } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/uxr2b-${viewport}-${name}.png` }) : null);
  const json = (r, o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
  const writes = [], signals = [];
  let controlled = false;
  const saved = { queue: T, current_index: 1, position_seconds: 45, volume: 1, playlist_mode: { id: PL, name: PL } };
  try {
    await context.route('**/api/player/queue**', (r) => (r.request().method() === 'GET' ? json(r, saved) : json(r, { status: 'ok' })));
    await context.route('**/api/player/stream?**', (r) => {
      const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
      const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
      return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: {
        'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
    });
    await context.route('**/api/player/resolve-source?**', (r) => json(r, { source: 'local' }));
    await context.route('**/uxr2b-cover.svg', (r) => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#357"/></svg>' }));
    await context.route('**/api/player/prewarm', (r) => json(r, {}));
    await context.route('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: RECS }));
    await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
    await context.route('**/api/dlna/**', (r) => json(r, { active: false, devices: [] }));
    await context.route(/\/api\/library\/(playlist|upnext)/, (r) => {
      const p = new URL(r.request().url()).pathname, method = r.request().method();
      if (method !== 'GET') writes.push(`${method} ${p}`);
      if (p.endsWith(`/playlist/${PL}`) && method === 'GET') return json(r, { id: PL, name: PL, tracks: T });
      return json(r, { status: 'ok', tracks: [] });
    });
    await context.route('**/api/remote/state', (r) => json(r, { status: 'ok' }));
    await context.route('**/api/remote/signal', (r) => { signals.push(r.request().postDataJSON()); return json(r, { ok: true }, 202); });
    await context.route('**/api/remote/events**', (r) => {
      const now = Date.now() / 1000;
      const devices = { [device]: { name: 'Living room', online: true, updated_at: now },
        'uxr2b-ctl': { name: 'Kitchen tablet with a long name', online: true, updated_at: now, controlling: controlled ? device : null, desk_host: true },
        'uxr2b-off': { name: 'Old phone', online: false, updated_at: now - 9e5 } };
      return r.fulfill({ status: 200, contentType: 'text/event-stream', body: `retry: 700\nevent: devices\ndata: ${JSON.stringify({ server_time: now, devices })}\n\n` });
    });
    await page.addInitScript((d) => localStorage.setItem('ms_device_id', d), device);
    await page.evaluate((d) => localStorage.setItem('ms_device_id', d), device);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.body.classList.contains('player-active'), null, { timeout: 25000 });
    await wait(1200);

    const times = (a, b) => page.evaluate(([x, y]) => [document.querySelector(x).textContent, document.querySelector(y).textContent].join('/'), [a, b]);
    const t0 = await times('#playerTimeCurrent', '#playerTimeTotal');
    check('PLAYER-18 the restored bar shows where Play takes it up', t0 === '0:45/3:00', t0);

    if (viewport === 'phone') {
      const nav = () => page.evaluate(() => {
        const b = document.querySelector('#bnavNowPlaying');
        return { color: getComputedStyle(b).color, idle: getComputedStyle(document.querySelector('.bnav-btn[data-page="library"]')).color, anim: getComputedStyle(b.querySelector('svg')).animationName };
      });
      const a = await nav();
      check('VISUAL-7 paused: an inactive tab, no pulse', a.color === a.idle && a.anim === 'none', JSON.stringify(a));
      await page.evaluate(() => document.querySelector('#playerPlayPause').click());
      await wait(900);
      const b = await nav();
      check('VISUAL-7 playing: it pulses', b.anim === 'npPulse', JSON.stringify(b));
      await page.evaluate(() => document.querySelector('#playerPlayPause').click());
      await page.evaluate(() => document.querySelector('.bnav-btn[data-page="library"]').click());
      const cur = await page.evaluate(() => [...document.querySelectorAll('.bnav-btn[aria-current="page"]')].map((x) => x.dataset.page).join());
      check('SHELL-13 aria-current follows the page', cur === 'library', cur);
      await wait(300);
    }

    // ── the full player as a dialog ──
    await page.keyboard.press('Tab');
    await page.locator('#playerImg').focus();
    await page.keyboard.press('Enter');
    await wait(700);
    const fp = await page.evaluate(() => {
      const f = document.querySelector('#fullPlayer');
      return { at: document.activeElement.id, role: f.getAttribute('role'), modal: f.getAttribute('aria-modal'), inert: document.querySelector('#playerBar').inert && document.querySelector('#appContainer').inert,
        vol: document.querySelector('#fpVolume').getAttribute('aria-label'), shuffle: document.querySelector('#fpShuffle').getAttribute('aria-pressed') };
    });
    check('PLAYER-8 focus on Close, dialog, the page behind is inert', fp.at === 'fpClose' && fp.role === 'dialog' && fp.modal === 'true' && fp.inert, JSON.stringify(fp));
    check('PLAYER-9 the volume has a name, shuffle a state', fp.vol === 'Volume' && fp.shuffle === 'false');
    const out = [];
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(i < 4 ? 'Shift+Tab' : 'Tab');
      const id = await page.evaluate(() => (document.querySelector('#fullPlayer').contains(document.activeElement) ? '' : document.activeElement.id || document.activeElement.tagName));
      if (id) out.push(id);
    }
    check('PLAYER-8 Tab stays inside', !out.length, out.join());
    if (viewport === 'phone') {
      const save = await page.evaluate(async () => {
        document.querySelector('#fpQueueTop').click(); await new Promise((r) => setTimeout(r, 900));
        const t = document.querySelector('#fpQueuePanelSave').textContent; document.querySelector('#fpQueuePanelClose').click(); return t;
      });
      check('PLAYER-14 the queue is the saved playlist: a copy', save === 'Save as copy…', save);
      await wait(700);
    } else {
      await page.waitForFunction(() => document.querySelector('#fpSaveQueue').textContent === 'Save as copy…', null, { timeout: 4000 }).catch(() => {});
      const save = await page.textContent('#fpSaveQueue');
      check('PLAYER-14 the queue is the saved playlist: a copy', save === 'Save as copy…', save);
    }
    await shot('full');

    if (viewport === 'phone') {
      const box = await page.locator('.fp-art-wrap').boundingBox();
      const mid = Math.round(box.y + box.height / 2), x = Math.round(box.x + box.width / 2);
      const isOpen = () => page.evaluate(() => document.querySelector('#fullPlayer').classList.contains('open'));
      const title = () => page.textContent('#fpTitle');
      const was = await title();
      await page.evaluate(() => { window.__t = []; for (const k of ['touchstart', 'touchend', 'touchcancel']) document.querySelector('.fp-art-wrap').addEventListener(k, (e) => window.__t.push(`${k}@${e.target.className}`)); });
      const cdp = await context.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + 90, y: mid }] });
      for (let i = 1; i <= 12; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 90 - i * 15, y: mid + i }] }); await wait(16); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForFunction((w) => document.querySelector('#fpTitle').textContent !== w, was, { timeout: 6000 }).catch(() => {});
      check('PLAYER-7 across the art: the next track, still open', (await title()) !== was && await isOpen(), `${was} → ${await title()} ${await page.evaluate(([px, py]) => `${window.__t.join()} at: ${document.elementFromPoint(px, py)?.className} sheet:${document.querySelector('#fpQueuePanel').className}`, [x + 90, mid])} ${JSON.stringify(box)}`);
      await swipe(context, page, { x, fromY: mid - 60, toY: mid + 160 });
      await wait(700);
      check('PLAYER-7 down over the art closes the player', !(await isOpen()));
    } else {
      await page.keyboard.press('Escape');
      await wait(600);
    }
    const back = await page.evaluate(() => ({ at: document.activeElement.id, inert: document.querySelector('#playerBar').inert || document.querySelector('#appContainer').inert, open: document.querySelector('#fullPlayer').classList.contains('open') }));
    check('PLAYER-8 closed: nothing inert' + (viewport === 'phone' ? '' : ', focus back on the bar'), !back.inert && !back.open && (viewport === 'phone' || back.at === 'playerImg'), JSON.stringify(back));

    // ── being controlled ──
    controlled = true;
    await page.waitForSelector('#remoteControlledBar', { timeout: 15000 });
    const bar = await page.evaluate(() => {
      const b = document.querySelector('#remoteControlledBar'), r = b.getBoundingClientRect(), p = document.querySelector('#playerBar').getBoundingClientRect();
      const c = b.querySelector('.rcb-off').getBoundingClientRect();
      return { text: b.querySelector('.rcb-text').textContent, clear: r.bottom <= p.top + 1, hit: document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2)?.className };
    });
    check('PLAYER-5 the controlled device says so above the bar', /^Controlled from Kitchen/.test(bar.text) && bar.clear && bar.hit === 'rcb-off', JSON.stringify(bar));
    await shot('controlled');
    await page.click('#remoteControlledBar .rcb-off');
    await wait(300);
    check('PLAYER-5 Disconnect asks the controller to let go', signals.length === 1 && signals[0].kind === 'release' && signals[0].target_device_id === 'uxr2b-ctl', JSON.stringify(signals));
    controlled = false;
    await page.waitForSelector('#remoteControlledBar', { state: 'detached', timeout: 30000 }).then(() => check('PLAYER-5 the bar goes when the control ends', true), () => check('PLAYER-5 the bar goes when the control ends', false));

    await page.evaluate(() => document.querySelector(innerWidth > 640 ? '#playerDevicesBtn' : '#fpDevicesBtn').click());
    await wait(300);
    const row = await page.evaluate(() => {
      const p = document.querySelector('#remoteDevicesPanel'), r = [...p.querySelectorAll('.remote-device-row')].find((x) => /Kitchen/.test(x.textContent));
      const P = p.getBoundingClientRect(), nm = r.querySelector('.rdr-name').getBoundingClientRect();
      return { name: Math.round(nm.width), buttons: r.querySelectorAll('.rdr-btn').length, inside: [...r.querySelectorAll('.rdr-btn')].every((b) => b.getBoundingClientRect().right <= P.right), toggle: getComputedStyle(p.querySelector('.rdr-offline-toggle')).display };
    });
    check('PLAYER-4 three buttons leave the name its room', row.buttons === 3 && row.name >= 140 && row.inside && row.toggle === 'block', JSON.stringify(row));
    await shot('devices');
    await page.keyboard.press('Escape');

    if (viewport !== 'phone') {
      const sizes = viewport === 'tablet' ? [[641, 900], [768, 1024], [901, 700], [1024, 768], [1279, 800]] : [[1280, 900], [1000, 700]];
      for (const [w, h] of sizes) {
        await page.setViewportSize({ width: w, height: h });
        await wait(150);
        const m = await page.evaluate(() => {
          const R = (q) => document.querySelector(q).getBoundingClientRect();
          const btns = [...document.querySelectorAll('.player-actions button, .player-controls button')].filter((b) => b.offsetParent);
          return { seek: Math.round(R('#playerProgressBar').width), text: Math.round(R('.player-text').width), min: Math.min(...btns.map((b) => b.offsetWidth)), n: btns.length, right: Math.max(...btns.map((b) => b.getBoundingClientRect().right)), coarse: matchMedia('(pointer: coarse)').matches };
        });
        check(`PLAYER-10 bar at ${w}px`, m.seek >= 200 && m.text >= 80 && m.right <= w && (!m.coarse || m.min >= 44), JSON.stringify(m));
        if (w === 768 || w === 1024) await shot(`bar-${w}`);
      }
    }

    if (viewport === 'desktop') {
      await page.setViewportSize({ width: 1280, height: 900 });
      writes.length = 0;
      await page.evaluate(() => document.querySelector('#playerQueueBtn').click());
      await wait(600);
      const len = await page.evaluate(() => { const l = document.querySelector('#queueList'); const k = l.querySelectorAll('.queue-item').length; l.querySelector('[data-qi-rm="3"]').click(); return k - l.querySelectorAll('.queue-item').length; });
      await wait(500);
      check('PLAYER-1 the ✕ takes the row out of the queue and writes no playlist', len === 1 && !writes.length, writes.join());
      const label = await page.textContent('#queuePanelSave');
      check('PLAYER-14 drifted from the playlist: a playlist of its own', label === 'Save as playlist', label);
      await page.keyboard.press('Escape');
      await wait(500);
      await page.click('#playerImg');
      // Autoplay puts the first pick into the queue.
      const recs = await page.evaluate(async () => {
        const src = document.querySelector('script[src*="/static/js/app.js"]').src;
        const q = await import(src.replace('app.js', 'queue.js'));
        const shown = () => [...document.querySelectorAll('#fpQueueList .rec-name')].map((e) => e.textContent);
        for (let i = 0; i < 20 && !shown().length; i++) await new Promise((r) => setTimeout(r, 200));
        const before = shown();
        q.appendAutoplayRows([{ name: 'Uxr2b pick 0', artist: 'Uxr2b rec' }]);
        q.renderQueue();
        await new Promise((r) => setTimeout(r, 400));
        return { before, after: shown(), rows: [...document.querySelectorAll('#fpQueueList .rec-item')].map((e) => e.dataset.recIdx).join() };
      });
      check('PLAYER-15 a queued pick is not listed again', recs.before.length === 3 && recs.after.length === 2 && recs.rows === '1,2', JSON.stringify(recs));
      await page.keyboard.press('Escape');
      await wait(400);
      await page.evaluate(() => document.querySelector('.nav-btn[data-page="settings"]').click());
      await wait(900);
      const eng = await page.evaluate(async () => {
        const el = document.querySelector('#settingPlayerEngine'), was = el.value;
        el.value = was === 'dj' ? 'classic' : 'dj';
        el.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 700));
        const btns = [...document.querySelectorAll('[role="dialog"] button')].filter((b) => b.offsetParent && b.textContent === 'Cancel');
        const asked = /reloads/.test(document.body.lastElementChild.textContent + [...document.querySelectorAll('[role="dialog"]')].map((d) => d.textContent).join(' '));
        btns[0]?.click();
        await new Promise((r) => setTimeout(r, 400));
        return { asked: asked && !!btns.length, back: el.value === was, stored: localStorage.getItem('ms_player_engine') };
      });
      check('PLAYER-6 Settings asks before the reload; Cancel keeps the engine', eng.asked && eng.back, JSON.stringify(eng));
    }
    check('no page errors', !s.errors.length, s.errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('ran to the end', false, String((e && e.stack) || e).slice(0, 400));
  } finally {
    await s.browser.close();
  }
}

const only = (args.find((a) => a.startsWith('--vp=')) || '--vp=phone,tablet,desktop').slice(5).split(',');
for (const v of only) await run(v);
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
