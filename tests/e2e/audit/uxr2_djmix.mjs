// UX review 2026-12-29, wave 2, package djmix: the desk's help sheet on every device (DJMIX-8)
// and readable device names in the desk's remote-control and headphone UIs (DJMIX-11).
//
//   node tests/e2e/audit/uxr2_djmix.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device uxr2-djmix-<vp>. The desk plays four owned library tracks
// (local files only); recommendations and radio are answered empty. Other devices are made
// up in the page (store.remoteDevices) and POST /api/remote/desk is answered here, so no
// command reaches any real device. The headphone dialog is cancelled, nothing is saved.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, URL as BASE, USER, PASS } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// `--tree` serves this checkout (or MS_TREE); `--tree <dir>` serves <dir>.
const VPS = ['phone', 'tablet', 'desktop'];
const ti = args.indexOf('--tree');
const treeArg = ti >= 0 && args[ti + 1] && !args[ti + 1].startsWith('--') && !VPS.includes(args[ti + 1]) ? args[ti + 1] : null;
const worktree = ti >= 0 ? path.resolve(treeArg || process.env.MS_TREE || root) : null;
const named = args.filter((a, i) => !a.startsWith('--') && !(treeArg && i === ti + 1));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
};

// ── four owned, analysed tracks with a library file ──
async function api(p, body, tok) {
  const h = { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json' };
  if (tok) h.Authorization = 'Bearer ' + tok;
  const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const tok = (await api('/api/auth/login', { username: USER, password: PASS })).token;
let lib = await api('/api/bpm/cache', null, tok);
lib = (Array.isArray(lib) ? lib : Object.values(lib.tracks || lib))
  .filter((t) => t && t.name && t.artist && t.bpm && !/[&<>"']/.test(t.name + t.artist));
const TRACKS = [];
for (const t of lib) {
  if (TRACKS.length >= 4) break;
  if (TRACKS.some((x) => x.artist === t.artist)) continue;
  const src = await api(`/api/player/resolve-source?${new URLSearchParams({ name: t.name, artist: t.artist })}`, null, tok).catch(() => ({}));
  if (src.source === 'local') TRACKS.push({ name: t.name, artist: t.artist, type: 'track' });
}
if (TRACKS.length < 4) throw new Error(`only ${TRACKS.length} local tracks found`);
console.log(`# ${worktree ? 'working tree ' + worktree : 'DEPLOYED'} · tracks: ${TRACKS.map((t) => t.name).join(' | ')}`);


const UUID_A = 'c0ffee12-3456-7890-abcd-ef0123456789';
const UUID_B = 'c0ffee12-9999-7890-abcd-ef0123456789';
const fakeDevs = (extra = {}) => ({
  [UUID_A]: { name: '', label: 'Chrome on Android', online: true, playing: true, desk_host: true, cue_listen: true, track: { name: 'Get Lucky', artist: 'x' }, ...extra },
  [UUID_B]: { name: '', label: 'Chrome on Android', online: true, playing: false, desk_host: false, cue_listen: true, track: { name: 'One More Time', artist: 'y' } },
});

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr2-djmix-${vp}`, worktree });
  const { page, context } = s;
  page.setDefaultTimeout(8000);
  const touch = vp !== 'desktop';
  const wait = (ms) => page.waitForTimeout(ms);
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, String(e.message || e).split('\n')[0]); } };
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'; }, q);
  const box = (q) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom), r: Math.round(r.right), vh: innerHeight, vw: innerWidth }; }, q);
  const press = async (q) => {
    const b = await box(q);
    if (!b || !b.w) throw new Error(`${q} not shown`);
    if (touch) await page.touchscreen.tap(b.x + b.w / 2, b.y + b.h / 2); else await page.mouse.click(b.x + b.w / 2, b.y + b.h / 2);
  };
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  try {
    await context.route('**/api/player/recommendations**', (r) => json(r, { recommendations: [], tracks: [] }));
    await context.route('**/api/radio**', (r) => json(r, { tracks: [] }));
    await context.route('**/api/download', (r) => json(r, { status: 'ok' }));
    // The desk link: nothing leaves this page for another device.
    await context.route('**/api/remote/desk', (r) => json(r, { sent: 1, server_time: Date.now() / 1000, host_tab: 'tab-x' }));

    await page.evaluate(() => { localStorage.setItem('ms_player_engine', 'dj'); localStorage.setItem('ms_cue_mode', 'off'); localStorage.setItem('ms_dj_smart_queue', 'off'); });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => { const l = document.querySelector('#loginScreen'); return l && getComputedStyle(l).display === 'none'; }, null, { timeout: 25000 });
    await wait(1500);
    if (touch) await page.touchscreen.tap(s.viewport.width / 2, 10); else await page.mouse.click(s.viewport.width / 2, 10);
    await page.evaluate(async () => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      window.__m = { store: (await imp('store')).store, eng: await (await imp('player_active')).getPlayerModule(), desk: await imp('djdesk'), queue: await imp('queue') };
    });

    // ── DJMIX-11: the chooser names the other device by its label (this one plays nothing yet) ──
    await step('DJMIX-11 chooser', async () => {
      const t = await page.evaluate(async (devs) => {
        const { store, desk } = window.__m;
        store.remoteDevices = { ...(store.remoteDevices || {}), ...devs };
        await desk.openDesk();
        const r = { title: document.querySelector('#ddBlockedTitle').textContent, btn: document.querySelector('#ddControlBtn').textContent };
        desk.closeDesk();
        return r;
      }, fakeDevs());
      check('DJMIX-11 the desk chooser names an unnamed device by its label, not its id',
        t.title === 'Control the desk on Chrome on Android?' && t.btn === 'Control desk on Chrome on Android', t);
    });
    await wait(600);

    const started = await page.evaluate(async (tracks) => {
      const { store, eng, desk, queue } = window.__m;
      store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
      queue.resetShuffleOrder();
      store.playerQueue = tracks.map((t) => ({ ...t })); store.playerIndex = 0;
      eng.loadAndPlay();
      for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 250)); if (eng.deskInfo().playing) break; }
      await desk.openDesk({ here: true });
      await new Promise((r) => setTimeout(r, 800));
      return eng.deskInfo().playing ? 'ok' : 'not playing';
    }, TRACKS);
    if (started !== 'ok') check('desk: the queue plays and the desk opens', false, started);

    // ── DJMIX-8: the help sheet ──
    await step('DJMIX-8 help', async () => {
      const btn = await box('#ddHelpBtn');
      check(`DJMIX-8 the help button is shown${touch ? ' on touch' : ''} and is 40 px`, btn && btn.w >= 40 && btn.h >= 40 && btn.r <= btn.vw, btn);
      await press('#ddHelpBtn');
      await wait(300);
      const h = await page.evaluate(() => { const e = document.querySelector('#ddHelp'); const r = e.getBoundingClientRect(); return { hidden: e.hidden, text: e.innerText, top: Math.round(r.top), b: Math.round(r.bottom), l: Math.round(r.left), r: Math.round(r.right), vh: innerHeight, vw: innerWidth, ov: getComputedStyle(e).overflowY, focus: document.activeElement?.id }; });
      const words = ['Camelot', 'PFL', 'SYNC', 'Key lock', 'Half and double time', 'energy', 'Cue/Mst', 'READY', 'Mix on phrase'];
      const missing = words.filter((w) => !h.text.includes(w));
      check('DJMIX-8 one tap opens a sheet that explains keys, deck buttons, mixer and suggestion chips',
        !h.hidden && !missing.length, { missing });
      check('DJMIX-8 the sheet fits the screen and scrolls inside itself; focus goes to the sheet, not to a button',
        h.top >= 0 && h.b <= h.vh && h.l >= 0 && h.r <= h.vw && h.ov === 'auto' && h.focus === 'ddHelp', { ...h, text: undefined });
      const keys = await vis('#ddHelp .dd-help-keys');
      check(touch ? 'DJMIX-8 touch: no keyboard shortcut table' : 'DJMIX-8 desktop: the keyboard shortcuts are still there', touch ? !keys : keys);
      if (vp === 'phone') {
        // The sheet covers nearly the whole desk: its × has to stay in reach at the end of the text.
        await page.evaluate(() => { const e = document.querySelector('#ddHelp'); e.scrollTop = e.scrollHeight; });
        await wait(200);
        const c = await page.evaluate(() => { const b = document.querySelector('#ddHelpClose'); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { scrolled: document.querySelector('#ddHelp').scrollTop, hit: b.contains(e), y: Math.round(r.y) }; });
        check('DJMIX-8 phone: scrolled to the end, the sheet still shows its close button', c.scrolled > 100 && c.hit, c);
        await press('#ddHelpClose');
      } else if (touch) {
        // A tap on the live deck's waveform beside the sheet: it only puts the sheet away.
        const pt = await page.evaluate(() => {
          const live = window.__m.eng.deskInfo().active;
          const r = document.querySelector(`#ddDeck${live} .dd-over`).getBoundingClientRect();
          const y = r.top + r.height / 2;
          for (let x = r.right - 6; x > r.left; x -= 6) if (document.elementFromPoint(x, y)?.id === 'ddHelpShade') return { x, y, frac: (x - r.left) / r.width };
          return null;
        });
        if (!pt) throw new Error('no part of the live waveform is outside the sheet');
        const pos = () => page.evaluate(() => window.__m.eng.getAudio().currentTime);
        const p0 = await pos();
        await page.touchscreen.tap(pt.x, pt.y);
        await wait(700);
        const p1 = await pos();
        check('DJMIX-8 the tap that puts the sheet away does not seek the live deck under it', p1 >= p0 && p1 - p0 < 5, { p0, p1, ...pt });
      } else {
        await page.keyboard.press('Escape');
      }
      await wait(300);
      const after = await page.evaluate(() => ({ hidden: document.querySelector('#ddHelp').hidden, desk: window.__m.store.deskOpen, focus: document.activeElement?.id }));
      check(vp === 'phone' ? 'DJMIX-8 phone: × puts the sheet away, the desk stays' : touch ? 'DJMIX-8 a tap elsewhere on the desk puts the sheet away' : 'DJMIX-8 Esc closes the sheet (not the desk) and focus goes back to the help button',
        after.hidden && after.desk && (touch || after.focus === 'ddHelpBtn'), after);
      if (!touch) {
        // Opened by '?', the sheet leaves the desk's keys as they were. The press is counted
        // and swallowed here: no transition starts.
        await page.evaluate(() => {
          window.__mix = 0;
          const b = document.querySelector('#ddMixNow');
          b.addEventListener('click', (e) => { window.__mix++; e.stopImmediatePropagation(); }, { capture: true, once: true });
          b.focus();
        });
        await page.keyboard.press('?');
        const open_ = await page.evaluate(() => !document.querySelector('#ddHelp').hidden);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Enter');
        const k = await page.evaluate(() => ({ mix: window.__mix, hidden: document.querySelector('#ddHelp').hidden, focus: document.activeElement?.id }));
        check("DJMIX-8 '?', Esc, Enter: Enter is Mix now and the help stays closed", open_ && k.mix === 1 && k.hidden && k.focus === 'ddMixNow', { open_, ...k });
      }
    });

    // ── DJMIX-11: the host badge and the headphone dialog ──
    await step('DJMIX-11 host badge', async () => {
      const t = await page.evaluate(async (id) => {
        const { store } = window.__m;
        const send = (kind) => document.dispatchEvent(new CustomEvent('remote:desk', { detail: { kind, sid: 'uxr2-link', from: id, from_tab: 'tab-x', from_name: '' } }));
        for (let i = 0; i < 4; i++) {
          store.remoteDevices = { ...(store.remoteDevices || {}), [id]: { name: '', label: 'Chrome on Android', online: true } };
          send('attach');
          await new Promise((r) => setTimeout(r, 500));
          const b = document.querySelector('#ddRemoteBadge');
          if (!b.hidden && b.textContent) { const r = b.textContent; send('detach'); await new Promise((res) => setTimeout(res, 300)); return r; }
        }
        send('detach');
        return document.querySelector('#ddRemoteBadge').textContent;
      }, UUID_A);
      check('DJMIX-11 the host badge names its controller by its label, never the raw id', t === 'Controlled by Chrome on Android', t);
    });

    await step('DJMIX-11 headphone dialog', async () => {
      await press('#ddCueSetupBtn');
      await page.waitForSelector('.cuesetup');
      await page.evaluate(() => { const r = document.querySelector('input[name="cuesetupMode"][value="remote"]'); if (!r) throw new Error('no remote mode'); r.click(); });
      let opts = [];
      for (let i = 0; i < 5; i++) {
        await page.evaluate((devs) => { const { store } = window.__m; store.remoteDevices = { ...(store.remoteDevices || {}), ...devs }; }, fakeDevs());
        await wait(1200);
        opts = await page.evaluate(() => [...document.querySelectorAll('#cuesetupRemote option')].map((o) => o.textContent));
        if (opts.some((o) => o.startsWith('Chrome on Android'))) break;
      }
      const ours = opts.filter((o) => o.startsWith('Chrome on Android'));
      check('DJMIX-11 "Listening device" shows two same-label devices apart (by what they play), no raw ids',
        ours.length === 2 && new Set(ours).size === 2 && ours.some((o) => o.includes('Get Lucky')) && !opts.some((o) => o.includes(UUID_A)), opts);
      await page.evaluate(() => document.querySelector('.cuesetup [data-r="cancel"]').click());
      await wait(300);
    });
  } finally {
    await page.evaluate(() => { try { window.__m?.desk?.closeDesk(); } catch {} document.querySelectorAll('audio').forEach((a) => a.pause()); for (const k of ['ms_player_engine', 'ms_cue_mode', 'ms_dj_smart_queue']) localStorage.removeItem(k); }).catch(() => {});
    if (s.errors.length) console.log('page errors:', s.errors.slice(0, 5).join(' | '));
    await s.browser.close();
  }
}

for (const vp of viewports) await run(vp);
const pass = results.filter(Boolean).length;
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
