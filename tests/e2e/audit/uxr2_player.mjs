// UX review 2026-12-29, wave 2, player: one check per fixed finding.
//   PLAYER-11  keyboard shortcuts: "?" and Settings › Playback open the list; tooltips name keys
//   PLAYER-12  Play on… lists devices and speakers; the speaker picker points back at it
//   PLAYER-13  DJ drawer: Smart Queue off disables Tempo / Energy / Intensity; 40 px on touch
//
//   node tests/e2e/audit/uxr2_player.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/uxr2_player.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device uxr2-player-<viewport>. The queue, the sound, every
// /api/dlna/* and /api/remote/* call are answered here: nothing is cast (a /dlna/cast
// call fails the run), no other device is touched, nothing is written on the server.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const DUR = 120;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

function wav() {
  const rate = 8000, n = rate * DUR, b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(4 * Math.sin(i / 6));
  return b;
}
const SOUND = wav();

async function run(vp) {
  const tag = vp;
  console.log(`\n── ${tag}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr2-player-${vp}`, worktree });
  const { page, context } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
  const calls = [];
  try {
    await context.route('**/api/player/queue**', (r) => (r.request().method() === 'GET' ? json(r, { queue: [] }) : json(r, { status: 'ok' })));
    await context.route('**/api/player/stream?**', (r) => {
      const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
      const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
      return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: {
        'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
    });
    await context.route('**/api/player/prewarm', (r) => json(r, {}));
    await context.route('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: [] }));
    await context.route('**/api/library/upnext', (r) => json(r, { id: 'zz-uxr2-player-upnext', name: '__upnext_uxr2', tracks: [] }));
    await context.route('**/api/library/playlist/**', (r) => json(r, { matched: 0, missing: [] }));
    await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
    await context.route('**/api/remote/**', (r) => {
      const op = r.request().url().split('/api/')[1];
      if (/command/.test(op)) { calls.push(op); return json(r, { status: 'ok' }); }
      if (/queue/.test(op)) return json(r, { queue: [], current_index: -1 });
      return /events|token/.test(op) ? r.abort() : json(r, { devices: {} });
    });
    // One speaker that is NOT the one saved in Settings: a tap on Cast must ask, not cast.
    await context.route('**/api/dlna/**', (r) => {
      const op = r.request().url().split('/api/')[1].split('?')[0];
      calls.push(op);
      if (op === 'dlna/devices') return json(r, { devices: [{ id: 'uxr2', name: 'Test speaker', location: 'http://192.0.2.77:1/uxr2.xml' }] });
      if (op === 'dlna/status') return json(r, { active: false });
      return json(r, { status: 'ok' });
    });

    await page.addInitScript((d) => {
      localStorage.setItem('ms_device_id', d);
      localStorage.setItem('ms_player_engine', 'dj');
      localStorage.setItem('ms_dj_smart_queue', 'off');
    }, `uxr2-player-${vp}`);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
    await wait(1200);
    await page.evaluate(async () => {
      const src = document.querySelector('script[src*="/static/js/app.js"]').src;
      const load = (n) => import(src.replace('app.js', n + '.js'));
      const [store, upnext] = await Promise.all(['store', 'upnext'].map(load));
      window.__t = { store: store.store, upnext };
    });
    const st = () => page.evaluate(() => {
      const { store } = window.__t;
      const dlg = document.querySelector('#shortcutsHelp');
      return { dialogs: store.dialogStack.length, help: !!dlg, rows: dlg ? dlg.querySelectorAll('tr').length : 0,
        text: dlg ? dlg.textContent : '', page: store.currentPage, full: !!store.fullPlayerOpen,
        playing: !!store.playerPlaying, focus: document.activeElement && document.activeElement.id };
    });
    const until = async (f, ms = 10000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(100)) { const v = await f(); if (v) return v; } return null; };

    // ── PLAYER-11: the shortcut list ──
    await page.mouse.click(3, 3);
    await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
    await page.keyboard.press('?');
    await wait(300);
    let a = await st();
    check(`${tag}: "?" opens the keyboard shortcuts`, a.help && a.dialogs === 1 && a.rows >= 7 && /Shift \+ ←/.test(a.text) && /Seek back \/ forward 5 s/.test(a.text), JSON.stringify({ ...a, text: a.text.slice(0, 60) }));
    await page.keyboard.press('Escape'); await wait(400);
    a = await st();
    check(`${tag}: Escape closes it`, !a.help && a.dialogs === 0, JSON.stringify({ help: a.help, dialogs: a.dialogs }));
    await page.evaluate(() => { const i = document.querySelector('#searchInput'); i.focus(); });
    await page.keyboard.press('?'); await wait(300);
    a = await st();
    const typed = await page.evaluate(() => document.querySelector('#searchInput').value);
    check(`${tag}: "?" typed in a field stays text`, !a.help && typed.includes('?'), JSON.stringify({ help: a.help, typed }));
    await page.evaluate(() => { const i = document.querySelector('#searchInput'); i.value = ''; i.blur(); });
    // Settings › Playback
    await page.evaluate(() => { document.querySelector('.nav-btn[data-page="settings"], .bnav-btn[data-page="settings"]')?.click(); });
    await wait(800);
    await page.evaluate(() => { const d = document.querySelector('#djModeSection'); if (d) d.open = true; });
    await wait(200);
    const btnVis = await page.evaluate(() => { const b = document.querySelector('#settingShortcutsBtn'); return !!b && b.offsetParent !== null; });
    await page.click('#settingShortcutsBtn'); await wait(400);
    a = await st();
    check(`${tag}: Settings › Playback has a "Keyboard shortcuts" button that opens the list`, btnVis && a.help && a.dialogs === 1, JSON.stringify({ btnVis, help: a.help }));
    await page.goBack(); await wait(600);
    a = await st();
    check(`${tag}: Back closes the list and stays in Settings`, !a.help && a.dialogs === 0 && a.page === 'settings', JSON.stringify({ help: a.help, page: a.page }));

    // ── play a track (the bar and the full player need one) ──
    await page.evaluate(async () => {
      const { upnext } = window.__t;
      const T = Array.from({ length: 4 }, (_, i) => ({ name: `Uxr2 track ${i}`, artist: `Artist ${i}`, type: 'track', duration_ms: 120000 }));
      await upnext.playTracks(T, 0);
    });
    await until(async () => (await st()).playing);
    const titles = await page.evaluate(() => {
      const t = (q) => { const e = document.querySelector(q); return e ? { title: e.title, aria: e.getAttribute('aria-label') } : null; };
      return { pp: t('#playerPlayPause'), next: t('#playerNext'), prev: t('#playerPrev'), seek: t('#playerProgressBar'), dev: t('#playerDevicesBtn'), fpDev: t('#fpDevicesBtn'), cast: t('#playerCastBtn'), fpCast: t('#fpCastBtn') };
    });
    check(`${tag}: tooltips name the keys (Pause (Space), Shift+←/→, ←/→ seek); the accessible name stays the action`,
      titles.pp.title === 'Pause (Space)' && titles.pp.aria === 'Pause' && /Shift\+→/.test(titles.next.title) && /Shift\+←/.test(titles.prev.title) && /← \/ →/.test(titles.seek.title), JSON.stringify(titles));

    // ── PLAYER-12: Devices vs Cast ──
    check(`${tag}: both "play elsewhere" buttons say which kind of target they reach`,
      [titles.dev, titles.fpDev].every((x) => /^Play on… /.test(x.title)) && [titles.cast, titles.fpCast].every((x) => /^Speakers: /.test(x.title)), JSON.stringify([titles.dev, titles.cast]));
    await page.evaluate(() => document.querySelector('#playerDevicesBtn').click()); await wait(500);
    const pop = await page.evaluate(() => {
      const p = document.querySelector('#remoteDevicesPanel'); const sp = p.querySelector('.rdp-speakers');
      return { open: p.style.display !== 'none', names: [...p.querySelectorAll('.rdp-speaker .rds-name')].map((e) => e.textContent), btn: !!p.querySelector('[data-remote-action="cast"]'), hint: sp ? sp.textContent : '' };
    });
    check(`${tag}: the Play on… popover lists the speaker, with a button`, pop.open && pop.btn && pop.names.join() === 'Test speaker', JSON.stringify(pop));
    const n0 = calls.length;
    await page.evaluate(() => { document.querySelector('#remoteDevicesPanel').style.display = 'none'; document.querySelector('#playerCastBtn').click(); });
    const picker = await until(() => page.evaluate(() => !!document.querySelector('.cast-pick-devices')), 8000);
    const pk = await page.evaluate(() => ({ popover: document.querySelector('#remoteDevicesPanel').style.display !== 'none', dialogs: window.__t.store.dialogStack.length,
      text: document.querySelector('.cast-pick-other')?.textContent || '' }));
    check(`${tag}: a tap on Cast asks which speaker (nothing cast), and the picker points back at Play on…`,
      picker && !pk.popover && pk.dialogs === 1 && /under “Play on…”/.test(pk.text) && !calls.slice(n0).some((c) => /dlna\/cast/.test(c)), JSON.stringify({ ...pk, calls: calls.slice(n0) }));
    await page.evaluate(() => document.querySelector('.cast-pick-devices').click()); await wait(900);
    const back = await page.evaluate(() => ({ picker: !!document.querySelector('.cast-pick-devices'), dialogs: window.__t.store.dialogStack.length, popover: document.querySelector('#remoteDevicesPanel').style.display !== 'none' }));
    check(`${tag}: … and "Play on…" there closes the picker and opens the popover`, !back.picker && back.dialogs === 0 && back.popover, JSON.stringify(back));
    await page.evaluate(() => { document.querySelector('#remoteDevicesPanel').style.display = 'none'; });

    // ── PLAYER-13: the DJ drawer ──
    await page.evaluate(() => document.querySelector('#playerImg').click()); await wait(800);
    await page.evaluate(() => document.querySelector('#fpDjPanelBtn').click()); await wait(500);
    const drawer = () => page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      return {
        open: q('#fpDjPanel').classList.contains('open'), smart: q('#fpDjSmartQueue').value,
        tempo: q('#fpDjTempoPref').disabled, weight: q('#fpDjEnergyWeight').disabled,
        energy: [...document.querySelectorAll('#fpDjEnergyDir button')].map((b) => b.disabled),
        hint: q('#fpDjSmartHint')?.textContent || '', label: q('#fpDjPanel .fp-dj-preload-group .setting-label').textContent,
        h: ['#fpDjDeskOpen', '#fpDjPreloadBtn'].map((x) => Math.round(q(x).getBoundingClientRect().height)),
        coarse: matchMedia('(pointer: coarse)').matches,
      };
    });
    let d = await drawer();
    check(`${tag}: Smart Queue off: Tempo, Energy and Intensity are disabled and the hint says why`,
      d.open && d.smart === 'off' && d.tempo && d.weight && d.energy.length === 4 && d.energy.every(Boolean) && /Turn on Smart Queue to steer tempo and energy/.test(d.hint), JSON.stringify(d));
    await page.selectOption('#fpDjSmartQueue', 'bpm'); await wait(200);
    d = await drawer();
    check(`${tag}: … Smart Queue on enables them at once, and the hint says what it picks`,
      !d.tempo && !d.weight && d.energy.every((x) => !x) && /instead of playlist order/.test(d.hint), JSON.stringify(d));
    await page.selectOption('#fpDjSmartQueue', 'off'); await wait(500);
    check(`${tag}: no "Preload Set" label over a "Preload set" button`, d.label === 'Offline', d.label);
    check(`${tag}: the drawer's text buttons are 40 px on touch`, d.coarse ? d.h.every((h) => h >= 40) : true, JSON.stringify({ coarse: d.coarse, h: d.h }));
    check(`${tag}: no page errors`, !s.errors.length, s.errors.join(' | '));
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: run`, false, e.stack || String(e)); }
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
