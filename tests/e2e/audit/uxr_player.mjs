// UX review 2026-12-29, package "player": one check (or a few) per fixed finding.
//
//   node tests/e2e/audit/uxr_player.mjs --tree        # the page from this tree
//   node tests/e2e/audit/uxr_player.mjs               # production (most checks fail there)
//
// Account claude_test. Scenario 1 (device uxr-player-a) answers everything the player
// talks to here: the queue, a fake playlist zz-uxr-player-pl, the sound, the mix stream,
// DLNA (two fake speakers — no receiver is touched), the remote-control device list.
// Nothing is written on the server. Scenario 2 opens two real contexts (uxr-player-b,
// uxr-player-c) against the real remote-control broker: C controls B; no command is sent.
//
//   PLAYER-2  Remove from playlist: by (index, song id), the track plays on, Undo
//   PLAYER-3  Cast: a picker when no speaker is chosen, one tap when one is
//   PLAYER-4  Devices popover: this device first with a label, offline folded, Forget
//   PLAYER-5  The controlled device says who controls it
//   PLAYER-6  Engine switch asks first and offers Play after the reload
//   PLAYER-9  Play/Pause title and aria-label follow the state (both engines)
//   DJMIX-2   A streamed mix is not resolved by title; its badge names the site (both engines)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const DUR = 180;
const PL = 'zz-uxr-player-pl';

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
const T = Array.from({ length: 5 }, (_, i) => ({ id: `uxr-s${i}`, name: `Uxr track ${i}`, artist: `Uxr artist ${i}`, type: 'track', duration_ms: DUR * 1000 }));
const MIX = { name: 'Uxr Mixcloud set', artist: 'Uxr DJ', type: 'track', mix_url: 'https://www.mixcloud.com/uxr-dj/uxr-set/', duration_ms: DUR * 1000 };

async function setDevice(page, id) {
  await page.addInitScript((d) => localStorage.setItem('ms_device_id', d), id);
  await page.evaluate((d) => localStorage.setItem('ms_device_id', d), id);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
  await page.waitForTimeout(1200);
}

async function scenarioOne() {
  console.log(`\n── scenario 1: one device, everything faked${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: 'desktop', device: 'uxr-player-a', worktree });
  const { page, context } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
  const calls = [];
  let rows = T.map((t) => t.id);
  let savedQueue = { queue: [] };
  const rx = { active: false };
  try {
    await context.route('**/api/player/queue**', (r) => {
      if (r.request().method() === 'GET') return json(r, savedQueue);
      try { const b = r.request().postDataJSON(); if (b && Array.isArray(b.queue)) savedQueue = b; } catch {}
      return json(r, { status: 'ok' });
    });
    await context.route('**/api/player/stream?**', (r) => {
      const m = /^bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
      const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], SOUND.length - 1) : SOUND.length - 1;
      return r.fulfill({ status: m ? 206 : 200, body: SOUND.subarray(from, to + 1), headers: {
        'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${from}-${to}/${SOUND.length}` } : {}) } });
    });
    await context.route('**/api/player/resolve-source?**', (r) => { calls.push({ op: 'resolve-source', url: r.request().url() }); return json(r, { source: 'local' }); });
    await context.route('**/api/player/prewarm', (r) => json(r, {}));
    await context.route('**/api/player/stream-duration**', (r) => json(r, { duration: DUR, ready: true }));
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: [] }));
    await context.route('**/api/player/mix-stream?**', (r) => r.fulfill({ status: 200, body: SOUND, headers: { 'Content-Type': 'audio/wav' } }));
    await context.route('**/api/player/mix-stream-status**', (r) => json(r, { ok: true, cached: true, building: false }));
    await context.route('**/api/player/client-log', (r) => json(r, {}));
    await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
    await context.route('**/api/download**', (r) => json(r, { status: 'ok' }));
    // The playlist behind the queue, row for row.
    await context.route(/\/api\/library\/(playlist|upnext)/, (r) => {
      const req = r.request(), url = new URL(req.url()), p = url.pathname, method = req.method();
      let body = null; try { body = req.postDataJSON(); } catch {}
      calls.push({ op: `${method} ${p}`, body });
      const tracks = () => rows.map((id) => T.find((t) => t.id === id));
      if (p.endsWith('/playlist-remove')) {
        if (body.playlist_id !== PL || rows[body.index] !== body.song_id) return json(r, { detail: 'changed' }, 409);
        rows.splice(body.index, 1); return json(r, { tracks: tracks() });
      }
      if (p === `/api/library/playlist/${PL}` && method === 'GET') return json(r, { id: PL, name: PL, tracks: tracks() });
      if (p === `/api/library/playlist/${PL}/tracks` && method === 'PUT') {
        const id = body.song_ids[0];
        if (rows.includes(id)) return json(r, { status: 'ok', added: 0, existing: 1 });
        rows.push(id); return json(r, { status: 'ok', added: 1, existing: 0 });
      }
      if (p === `/api/library/playlist/${PL}/reorder`) {
        if (JSON.stringify(body.read_ids) !== JSON.stringify(rows)) return json(r, { detail: 'changed' }, 409);
        rows = body.song_ids.slice(); return json(r, { status: 'ok' });
      }
      if (/upnext/.test(p)) return json(r, { id: 'zz-uxr-upnext', name: '__upnext_uxr', tracks: [] });
      return json(r, { status: 'ok', matched: 0, missing: [], tracks: [] });
    });
    // DLNA: two fake speakers; casting is recorded, never real.
    await context.route('**/api/dlna/**', (r) => {
      const op = r.request().url().split('/api/')[1].split('?')[0];
      calls.push({ op });
      if (op === 'dlna/devices') return json(r, { devices: [
        { id: 'uxr-spk-1', name: 'Uxr speaker one', location: 'http://192.0.2.11:8080/desc.xml', ip: '192.0.2.11' },
        { id: 'uxr-spk-2', name: 'Uxr speaker two', location: 'http://192.0.2.12:8080/desc.xml', ip: '192.0.2.12' }] });
      if (op === 'dlna/cast') rx.active = true;
      if (op === 'dlna/stop') rx.active = false;
      if (op === 'dlna/status') return json(r, rx.active ? { active: true, device: 'Uxr speaker two', device_id: 'uxr-spk-2', state: 'PLAYING', position_seconds: 5, duration_seconds: DUR, volume: 20 } : { active: false });
      return json(r, { status: 'ok' });
    });
    // Remote control: a fixed device list, no stream.
    const now = Date.now() / 1000;
    await context.route('**/api/remote/**', (r) => {
      const op = r.request().url().split('/api/')[1];
      if (/state/.test(op)) { try { calls.push({ op: 'remote/state', body: r.request().postDataJSON() }); } catch {} return json(r, { status: 'ok' }); }
      if (/events|token/.test(op)) return r.abort();
      if (/devices/.test(op)) return json(r, { server_time: now, devices: {
        'uxr-old-1': { name: '', online: true, updated_at: now - 30, controlling: null },
        'uxr-player-a': { name: '', online: true, updated_at: now - 1 },
        'uxr-new-2': { name: 'Uxr kitchen', online: true, updated_at: now - 2, controlling: null },
        'uxr-off-1': { name: 'Uxr old laptop', online: false, updated_at: now - 9000, track: { name: 'Stale', artist: 'x' } },
        'uxr-off-2': { name: '', label: 'Firefox on Windows', online: false, updated_at: now - 5000 },
      } });
      return json(r, { queue: [], current_index: -1 });
    });
    await context.route('**/api/user/devices/uxr-off-1', (r) => { calls.push({ op: 'forget uxr-off-1', method: r.request().method() }); return json(r, { status: 'deleted' }); });

    await setDevice(page, 'uxr-player-a');
    await page.evaluate(() => localStorage.setItem('ms_player_engine', 'classic'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
    await wait(1200);

    const until = async (f, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(150)) { const v = await f(); if (v) return v; } return null; };
    const hook = () => page.evaluate(async () => {
      const src = document.querySelector('script[src*="/static/js/app.js"]').src;
      const load = (n) => import(src.replace('app.js', n + '.js'));
      const [store, upnext, active] = await Promise.all(['store', 'upnext', 'player_active'].map(load));
      window.__t = { store: store.store, upnext, eng: await active.getPlayerModule() };
    });
    const st = () => page.evaluate(() => {
      const { store } = window.__t;
      const a = [...document.querySelectorAll('audio')].find((x) => !x.paused && x.src);
      return { i: store.playerIndex, name: (store.playerQueue[store.playerIndex] || {}).name, n: store.playerQueue.length, playing: !!a, t: a ? a.currentTime : -1 };
    });
    const playPl = (i) => page.evaluate(async ({ T, PL, i }) => {
      const { store, upnext } = window.__t;
      store.playlistMode = { id: PL, name: PL };
      await upnext.playTracks(T.map((t) => ({ ...t })), i);
      store.playlistMode = { id: PL, name: PL };
    }, { T, PL, i });
    const toast = () => page.evaluate(() => { const t = document.querySelector('#toastMsg'); return t && t.style.opacity !== '0' ? { text: t.textContent, btn: (t.querySelector('button') || {}).textContent || '' } : null; });

    for (const engine of ['classic', 'dj']) {
      const tag = `desktop/${engine}`;
      await hook();
      await page.mouse.click(3, 3);
      rows = T.map((t) => t.id);
      await playPl(1);
      check(`${tag}: a playlist track plays`, await until(async () => (await st()).t > 0.5));

      // PLAYER-9
      const pp = () => page.evaluate(() => ['#playerPlayPause', '#fpPlayPause'].map((q) => { const e = document.querySelector(q); return `${e.title}/${e.getAttribute('aria-label')}`; }));
      const a9 = await pp();
      await page.evaluate(() => document.querySelector('#playerPlayPause').click()); await wait(600);
      const b9 = await pp();
      await page.evaluate(() => document.querySelector('#playerPlayPause').click()); await wait(800);
      check(`${tag}: PLAYER-9 play/pause says Pause while playing, Play when paused`, a9.every((x) => x === 'Pause (Space)/Pause') && b9.every((x) => x === 'Play (Space)/Play'), `${a9} → ${b9}`);

      // PLAYER-2
      const before = await st();
      const n0 = calls.length;
      await page.evaluate(() => document.querySelector('#playerRemoveFromPlaylist').click());
      await wait(1500);
      const after = await st();
      const mine = calls.slice(n0);
      const rm = mine.find((c) => /playlist-remove/.test(c.op));
      const t2 = await toast();
      check(`${tag}: PLAYER-2 removes by (index, song id), never by name`, rm && rm.body.index === 1 && rm.body.song_id === 'uxr-s1' && !mine.some((c) => /remove-by-name/.test(c.op)) && !rows.includes('uxr-s1'), JSON.stringify(rm && rm.body));
      check(`${tag}: PLAYER-2 the playing track plays on`, after.playing && after.name === before.name && after.i === before.i && after.t >= before.t, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
      check(`${tag}: PLAYER-2 the toast offers Undo`, t2 && t2.btn === 'Undo' && /Uxr track 1/.test(t2.text), JSON.stringify(t2));
      if (t2 && t2.btn === 'Undo') {
        await page.evaluate(() => document.querySelector('#toastMsg button').click());
        await until(async () => JSON.stringify(rows) === JSON.stringify(T.map((t) => t.id)), 6000);
      }
      check(`${tag}: PLAYER-2 Undo puts it back at its index`, JSON.stringify(rows) === JSON.stringify(T.map((t) => t.id)), rows.join(','));

      // DJMIX-2
      const n1 = calls.length;
      await page.evaluate(async (m) => { const { store, upnext } = window.__t; store.playlistMode = null; await upnext.playTracks([{ ...m }], 0); }, MIX);
      await until(async () => (await st()).name === MIX.name, 8000);
      await wait(1500);
      const badges = await page.evaluate(() => ['#playerSourceBadge', '#fpSourceBadge'].map((q) => document.querySelector(q).textContent));
      const looked = calls.slice(n1).filter((c) => c.op === 'resolve-source' && /Uxr\+Mixcloud|Uxr%20Mixcloud/.test(c.url));
      check(`${tag}: DJMIX-2 a streamed mix is not resolved by title`, looked.length === 0, `${looked.length} lookups`);
      check(`${tag}: DJMIX-2 its badge names the site`, badges.every((b) => b === 'MIXCLOUD'), badges.join(','));

      if (engine === 'classic') {
        // PLAYER-6: switch to the DJ engine from the drawer.
        await page.evaluate(() => { const { store } = window.__t; store.playlistMode = null; });
        await playPl(0);
        await until(async () => (await st()).t > 0.5);
        await wait(1200);   // the queue save lands
        const sel = async (v) => page.evaluate((v) => { const e = document.querySelector('#fpPlayerEngine'); e.value = v; e.dispatchEvent(new Event('change')); }, v);
        await sel('dj'); await wait(600);
        const dlg = await page.evaluate(() => { const ok = document.querySelector('.confirm-ok'); return ok ? ok.textContent : null; });
        await page.evaluate(() => document.querySelector('.confirm-cancel') && document.querySelector('.confirm-cancel').click()); await wait(500);
        const kept = await page.evaluate(() => ({ v: document.querySelector('#fpPlayerEngine').value, eng: localStorage.getItem('ms_player_engine') }));
        check('PLAYER-6 the engine switch asks first; Cancel keeps the engine', dlg === 'Switch' && kept.v === 'classic' && kept.eng === 'classic', `${dlg} ${JSON.stringify(kept)}`);
        await sel('dj'); await wait(600);
        const nav = page.waitForNavigation({ waitUntil: 'load', timeout: 20000 });
        await page.evaluate(() => document.querySelector('.confirm-ok').click());
        await nav;
        // The page may settle through one more navigation of its own: retry the hook.
        for (let k = 0; k < 4; k++) {
          try {
            await page.waitForLoadState('load');
            await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
            await wait(1500);
            await hook();
            break;
          } catch (e) { if (k === 3) throw e; await wait(1500); }
        }
        const offer = await until(async () => { const t = await toast(); return t && t.btn === 'Play' ? t : null; }, 20000);
        check('PLAYER-6 after the reload a toast offers Play', !!offer && /DJ player/.test(offer.text), JSON.stringify(offer));
        if (offer) await page.click('#toastMsg button');
        check('PLAYER-6 … and Play continues the music', await until(async () => (await st()).playing, 10000));
        await page.evaluate(() => document.querySelector('#playerPlayPause').click()); await wait(500);
      }
    }

    // PLAYER-3: no speaker chosen → a picker, nothing cast until a choice.
    const casts = () => calls.filter((c) => c.op === 'dlna/cast').length;
    await page.evaluate(() => { const { store } = window.__t; store.deviceOutputMode = 'default'; store.appSettings = { ...(store.appSettings || {}), dlna_renderer_url: '' }; });
    await page.evaluate(() => document.querySelector('#playerCastBtn').click()); await wait(1500);
    const picks = await page.evaluate(() => [...document.querySelectorAll('.cast-pick')].map((b) => b.textContent.trim()));
    check('PLAYER-3 with no speaker chosen a tap opens a picker and casts nothing', picks.length === 2 && casts() === 0, JSON.stringify(picks));
    await page.keyboard.press('Escape'); await wait(500);
    check('PLAYER-3 Escape closes the picker without casting', casts() === 0 && !(await page.$('.cast-pick')));
    await page.evaluate((loc) => { window.__t.store.appSettings.dlna_renderer_url = loc; }, 'http://192.0.2.12:8080/desc.xml');
    await page.evaluate(() => document.querySelector('#playerCastBtn').click()); await wait(2000);
    check('PLAYER-3 with a speaker chosen one tap casts to it', casts() === 1 && !(await page.$('.cast-pick')), `${casts()} casts`);
    await page.evaluate(() => document.querySelector('#playerCastBtn').click()); await wait(1200);   // stop (faked)

    // PLAYER-4
    await page.evaluate(() => { window.__t.store.remoteDevices = {}; document.querySelector('#playerDevicesBtn').click(); });
    await wait(1500);
    const panel = () => page.evaluate(() => ({
      names: [...document.querySelectorAll('#remoteDevicesPanel .rdr-name')].map((e) => e.textContent),
      rename: !!document.querySelector('#remoteDevicesPanel [data-remote-action="rename"]'),
      toggle: (document.querySelector('#remoteDevicesPanel [data-remote-action="offline"]') || {}).textContent || '',
      forget: [...document.querySelectorAll('#remoteDevicesPanel [data-remote-action="forget"]')].map((b) => b.dataset.remoteId),
      tracks: [...document.querySelectorAll('#remoteDevicesPanel .rdr-track')].map((e) => e.textContent),
    }));
    const p1 = await panel();
    check('PLAYER-4 this device first, named from its browser, with a Rename link', /\(this device\)$/.test(p1.names[0] || '') && /^Chrome on /.test(p1.names[0]) && p1.rename, JSON.stringify(p1.names));
    check('PLAYER-4 online devices by latest report; offline folded under "Offline (2)"', p1.names[1] === 'Uxr kitchen' && p1.names[2] === 'Device uxr-ol' && p1.names.length === 3 && p1.toggle === 'Offline (2)', JSON.stringify(p1));
    await page.evaluate(() => document.querySelector('#remoteDevicesPanel [data-remote-action="offline"]').click()); await wait(400);
    const p2 = await panel();
    check('PLAYER-4 unfolding keeps the popover open', await page.evaluate(() => document.querySelector('#remoteDevicesPanel').style.display !== 'none'));
    check('PLAYER-4 unfolded: offline rows, a label for the unnamed one, Forget on the named one, no stale track', p2.names.includes('Uxr old laptop') && p2.names.includes('Firefox on Windows') && JSON.stringify(p2.forget) === '["uxr-off-1"]' && !p2.tracks.some((t) => /Stale/.test(t)), JSON.stringify(p2));
    await page.evaluate(() => document.querySelector('#remoteDevicesPanel [data-remote-action="forget"]').click()); await wait(800);
    const p3 = await panel();
    check('PLAYER-4 Forget removes it', calls.some((c) => c.op === 'forget uxr-off-1' && c.method === 'DELETE') && !p3.names.includes('Uxr old laptop'), JSON.stringify(p3.names));
    const rep = calls.filter((c) => c.op === 'remote/state').pop();
    check('PLAYER-4 the device reports its label', rep && /^Chrome on /.test(rep.body.label || ''), rep && rep.body.label);

    check('scenario 1: no page errors', !s.errors.length, s.errors.slice(0, 3).join(' | '));
  } catch (e) {
    check('scenario 1 ran', false, String((e && e.stack) || e).slice(0, 500));
  } finally {
    await s.browser.close();
  }
}

// PLAYER-5: two real devices of claude_test; C takes control of B, B shows it.
async function scenarioTwo() {
  console.log(`\n── scenario 2: the controlled device (real broker)${worktree ? ' (tree)' : ''} ──`);
  const b = await open({ viewport: 'desktop', device: 'uxr-player-b', worktree });
  const c = await open({ viewport: 'desktop', device: 'uxr-player-c', worktree });
  try {
    // Neither plays anything: no queue, no recommendations.
    for (const s of [b, c]) {
      await s.context.route('**/api/player/queue**', (r) => r.request().method() === 'GET'
        ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"queue":[]}' })
        : r.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' }));
    }
    await setDevice(b.page, 'uxr-player-b');
    await setDevice(c.page, 'uxr-player-c');
    await b.page.waitForTimeout(4000);
    const ok = await c.page.evaluate(async () => {
      const src = document.querySelector('script[src*="/static/js/app.js"]').src;
      const store = (await import(src.replace('app.js', 'store.js'))).store;
      for (let i = 0; i < 40 && !(store.remoteDevices['uxr-player-b'] || {}).online; i++) await new Promise((r) => setTimeout(r, 250));
      if (!(store.remoteDevices['uxr-player-b'] || {}).online) return 'B not online';
      document.querySelector('#playerDevicesBtn').click();
      await new Promise((r) => setTimeout(r, 600));
      const btn = document.querySelector('#remoteDevicesPanel [data-remote-action="control"][data-remote-id="uxr-player-b"]');
      if (!btn) return 'no Control button';
      btn.click();
      return 'ok';
    });
    check('PLAYER-5 C takes control of B', ok === 'ok', ok);
    let seen = null;
    for (let i = 0; i < 40 && !seen; i++) {
      await b.page.waitForTimeout(500);
      seen = await b.page.evaluate(() => {
        const t = document.querySelector('#toastMsg');
        const btn = document.querySelector('#playerDevicesBtn');
        return /is controlling this device/.test((t && t.textContent) || '') && /^Controlled from /.test(btn.title) ? { toast: t.textContent, title: btn.title } : null;
      });
    }
    check('PLAYER-5 B says who controls it (toast + lit Devices button)', !!seen, JSON.stringify(seen));
    // Stop controlling from the popover (it may have closed when control began).
    await c.page.evaluate(async () => {
      const panel = document.querySelector('#remoteDevicesPanel');
      if (panel.style.display === 'none') document.querySelector('#playerDevicesBtn').click();
      await new Promise((r) => setTimeout(r, 600));
      document.querySelector('#remoteDevicesPanel [data-remote-action="stop"]')?.click();
    });
    let cleared = false;
    for (let i = 0; i < 30 && !cleared; i++) {
      await b.page.waitForTimeout(500);
      cleared = await b.page.evaluate(() => document.querySelector('#playerDevicesBtn').title .startsWith('Devices'));
    }
    check('PLAYER-5 … and stops saying it when the control ends', cleared);
    check('scenario 2: no page errors', !b.errors.length && !c.errors.length, [...b.errors, ...c.errors].slice(0, 3).join(' | '));
  } catch (e) {
    check('scenario 2 ran', false, String((e && e.stack) || e).slice(0, 500));
  } finally {
    await b.browser.close();
    await c.browser.close();
  }
}

const only = (args.find((a) => a.startsWith('--only=')) || '').slice(7);
if (!only || only === '1') await scenarioOne();
if (!only || only === '2') await scenarioTwo();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
