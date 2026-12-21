// Arrow-key seek in the player (2026-12-21): ← / → move the playhead 5 s in both
// engines, Shift + ← / → change the track, a held key does not turn into a seek per key
// repeat, and the arrows inside a text field stay the field's.
//
//   node tests/e2e/audit/seek_keys.mjs            # against production
//   node tests/e2e/audit/seek_keys.mjs --tree     # the page from this tree (backend: production)
//   MS_ENGINES=dj node tests/e2e/audit/seek_keys.mjs --tree
//
// Account claude_test, device e2e-seekkeys. Plays the first tracks of zz-audit-fixture
// (read only); clears the device's queue at the end.
import { open } from './helpers.mjs';

const args = new Set(process.argv.slice(2));
const worktree = args.has('--tree') ? process.cwd() : null;
const engines = (process.env.MS_ENGINES || 'classic,dj').split(',');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
  return !!ok;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const api = (page, path, method = 'GET', body) => page.evaluate(async ({ path, method, body }) => {
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('ms_token'),
               'X-Device-ID': localStorage.getItem('ms_device_id') || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let b = null; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}, { path, method, body });

// The deck that is playing: its clock, length and source.
const deck = (page) => page.evaluate(() => {
  const a = [...document.querySelectorAll('audio')].find(x => !x.paused && x.src) || null;
  return a ? { t: a.currentTime, d: a.duration, src: a.src, seeking: a.seeking } : null;
});
const shown = (page) => page.evaluate(() => document.querySelector('#playerTimeCurrent')?.textContent || '');
const title = (page) => page.evaluate(() => document.querySelector('#playerTitle')?.textContent || '');
const secs = (mmss) => { const [m, s] = String(mmss).split(':').map(Number); return m * 60 + s; };

async function waitPlaying(page, minT = 0, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    const d = await deck(page);
    if (d && d.t > minT && !d.seeking) return d;
    if (Date.now() - t0 > ms) return d;
    await sleep(200);
  }
}

for (const engine of engines) {
  const s = await open({ viewport: 'desktop', device: 'seekkeys', worktree });
  const { page, browser, errors } = s;
  const streams = [];
  page.on('request', (r) => { if (r.url().includes('/api/player/stream')) streams.push({ at: Date.now(), url: r.url(), range: r.headers().range || '' }); });
  try {
    await page.evaluate((e) => localStorage.setItem('ms_player_engine', e), engine);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 25000 });
    await sleep(1500);
    const eng = await page.evaluate(async () => (await import(document.querySelector('script[src*="/static/js/app.js"]').src.replace('app.js', 'player_active.js'))).getPlayerEngine());
    check(`[${engine}] engine is the one asked for`, eng === engine, eng);

    const lists = (await api(page, '/api/library/playlists')).body.playlists || [];
    const fx = lists.find(p => p.name === 'zz-audit-fixture');
    const F = (await api(page, `/api/library/playlist/${fx.id}`)).body.tracks;
    await page.evaluate(async (tracks) => {
      const u = await import(document.querySelector('script[src*="/static/js/app.js"]').src.replace('app.js', 'upnext.js'));
      await u.playTracks(tracks.map(t => ({ ...t, type: 'track' })), 0);
    }, F.slice(0, 3));
    let d = await waitPlaying(page, 2);
    check(`[${engine}] the first track plays`, d && d.t > 2 && d.d > 40, JSON.stringify(d));
    if (!d) throw new Error('nothing plays');
    await page.mouse.click(5, 5);                       // focus the page, not a field

    // A — one press forward: the bar at once, the audio there within a moment.
    let before = await deck(page);
    const tPress = Date.now();
    await page.keyboard.press('ArrowRight');
    const label = await shown(page);
    check(`[${engine}] A: the time label moves on the press`, Math.abs(secs(label) - (before.t + 5)) <= 1.5, `before ${before.t.toFixed(1)}s, label ${label}`);
    let landed = null;
    for (const t0 = Date.now(); Date.now() - t0 < 15000; await sleep(50)) {
      const x = await deck(page);
      if (x && !x.seeking && x.t >= before.t + 4) { landed = { ...x, ms: Date.now() - tPress }; break; }
    }
    check(`[${engine}] A: → plays 5 s further on, within 2 s`, landed && landed.ms < 2000 && landed.t - before.t < 8, landed ? `${before.t.toFixed(1)} → ${landed.t.toFixed(1)} s after ${landed.ms} ms` : 'never got there');

    // B — ← back again.
    await sleep(400);
    before = await deck(page);
    await page.keyboard.press('ArrowLeft');
    let back = null;
    for (const t0 = Date.now(); Date.now() - t0 < 15000; await sleep(50)) {
      const x = await deck(page);
      if (x && !x.seeking && x.t <= before.t - 3) { back = x; break; }
    }
    check(`[${engine}] B: ← plays 5 s earlier`, back && back.t > before.t - 7, back ? `${before.t.toFixed(1)} → ${back.t.toFixed(1)} s` : 'never got there');

    // C — a held key: ten repeats in quick succession land 50 s on, with few stream requests.
    await sleep(400);
    before = await deck(page);
    const n0 = streams.length;
    const tC = Date.now();
    for (let i = 0; i < 10; i++) {
      await page.evaluate((rep) => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', repeat: rep, bubbles: true })), i > 0);
      await sleep(30);
    }
    const labelC = await shown(page);
    let held = null;
    for (const t0 = Date.now(); Date.now() - t0 < 20000; await sleep(100)) {
      const x = await deck(page);
      if (x && !x.seeking && x.t >= before.t + 45) { held = x; break; }
    }
    const elapsed = (Date.now() - tC) / 1000;
    check(`[${engine}] C: the label follows the held key`, Math.abs(secs(labelC) - (before.t + 50)) <= 2, `before ${before.t.toFixed(1)}s, label ${labelC}`);
    check(`[${engine}] C: ten presses land 50 s on`, held && held.t - before.t <= 50 + elapsed + 1.5, held ? `${before.t.toFixed(1)} → ${held.t.toFixed(1)} s (${elapsed.toFixed(1)} s later)` : 'never got there');
    // A seek on a file served with Range is one ranged request by the browser — that is the
    // seek itself. What must not happen is a NEW load of the track per repeat: count the
    // requests that start a load (no Range, or from byte 0).
    const burst = streams.slice(n0);
    const loads = burst.filter(r => !r.range || /^bytes=0-/.test(r.range));
    check(`[${engine}] C: a held key does not reload the track per repeat`, loads.length <= 2,
      `${loads.length} loads, ${burst.length} requests in all (${burst.map(r => r.range || 'no range').join(', ')})`);

    // D — arrows inside a text field stay the field's.
    await sleep(400);
    before = await deck(page);
    await page.evaluate(() => document.querySelector('.nav-btn[data-page="search"]')?.click());
    await sleep(300);
    const field = await page.$('#searchInput');
    if (field && await field.isVisible()) {
      await field.click();
      await page.keyboard.press('ArrowLeft');
      await sleep(300);
      const x = await deck(page);
      check(`[${engine}] D: ← in a text field does not seek`, x && x.t >= before.t - 0.5, `${before.t.toFixed(1)} → ${x && x.t.toFixed(1)} s`);
      await page.mouse.click(5, 5);
    } else check(`[${engine}] D: a text field to try`, false, 'none visible');

    // E — Shift + → is the next track.
    const t1 = await title(page);
    await page.keyboard.press('Shift+ArrowRight');
    let t2 = t1;
    for (const t0 = Date.now(); Date.now() - t0 < 30000 && t2 === t1; await sleep(200)) t2 = await title(page);
    check(`[${engine}] E: Shift + → plays the next track`, t2 && t2 !== t1 && t2 === F[1].name, `${t1} → ${t2}`);

    check(`[${engine}] no page errors`, errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) {
    check(`[${engine}] scenario ran`, false, String(e && e.message || e).slice(0, 200));
  } finally {
    await page.evaluate(() => document.querySelectorAll('audio').forEach(a => { try { a.pause(); } catch {} })).catch(() => {});
    await api(page, '/api/player/queue', 'DELETE').catch(() => {});
    await browser.close();
  }
}

const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
