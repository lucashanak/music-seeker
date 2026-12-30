// UX review 2026-12-29, wave 3, player / queue / Library leftovers.
//   PLAYER-12  "Play on…" lists devices and speakers in one popover; "This device only" hides the speakers
//   PLAYER-11  the full player's tooltips name the keys
//   Queue all  while a saved playlist plays: the queue grows, nothing is written to a playlist
//
//   node tests/e2e/audit/uxr3_play.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device uxr3-play-<viewport>. Every /api/dlna/*, /api/remote/* and
// queue call and every write to /api/library/** is answered here: nothing is cast, no
// other device is touched, nothing is written. The fixture playlist is only read.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr3-play-${vp}`, worktree });
  const { page, context } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, o) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  const dlna = [], writes = [];
  try {
    await context.route('**/api/player/queue**', (r) => json(r, r.request().method() === 'GET' ? { queue: [] } : { status: 'ok' }));
    await context.route('**/api/player/stream?**', (r) => r.abort());
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: [] }));
    await context.route('**/api/bpm/track**', (r) => json(r, { owned: false }));
    await context.route('**/api/library/**', (r) => {
      const q = r.request();
      if (q.method() === 'GET') return r.fallback();
      writes.push(`${q.method()} ${new URL(q.url()).pathname}`);
      return json(r, { status: 'ok', results: [], added: 0 });
    });
    await context.route('**/api/remote/**', (r) => (/events|token/.test(r.request().url()) ? r.abort()
      : json(r, { devices: { 'uxr3-kitchen': { name: 'Kitchen', online: true, updated_at: Date.now() / 1000 } } })));
    await context.route('**/api/dlna/**', (r) => {
      const op = new URL(r.request().url()).pathname.split('/dlna/')[1];
      dlna.push(op);
      if (op === 'devices') return json(r, { devices: [{ id: 'u1', name: 'Test speaker', location: 'http://192.0.2.77:1/a.xml' }] });
      if (op === 'cast') return json(r, { status: 'casting', cast_seq: 1, session_id: 'uxr3' });
      if (op === 'status') return json(r, { active: false });
      return json(r, { status: 'ok' });
    });

    await page.evaluate(async () => {
      const src = document.querySelector('script[src*="/static/js/app.js"]').src;
      window.__t = { store: (await import(src.replace('app.js', 'store.js'))).store };
      // The page signed in before the routes above, so its live event stream would overwrite a plain value.
      const fake = { 'uxr3-kitchen': { name: 'Kitchen', online: true, updated_at: Date.now() / 1000 } };
      Object.defineProperty(window.__t.store, 'remoteDevices', { get: () => fake, set() {} });
    });

    // ── Play on… ──
    await page.evaluate(() => { window.__t.store.deviceOutputMode = 'default'; document.querySelector('#playerBar').classList.add('active'); });
    const pop = async () => {
      await page.evaluate(() => { document.querySelector('#remoteDevicesPanel').style.display = 'none'; document.querySelector('#playerDevicesBtn').click(); });
      await wait(1200);
      return page.evaluate(() => {
        const p = document.querySelector('#remoteDevicesPanel'), r = p.getBoundingClientRect();
        return { text: p.textContent, speakers: [...p.querySelectorAll('.rdp-speaker .rds-name')].map((e) => e.textContent),
          inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && p.scrollWidth <= p.clientWidth + 1 };
      });
    };
    let p = await pop();
    check(`${vp}: "Play on…" shows devices and speakers in one popover, inside the screen`, /Kitchen/.test(p.text) && p.speakers.join() === 'Test speaker' && p.inside, JSON.stringify(p));
    check(`${vp}: … and opening it neither scans nor casts`, !dlna.some((o) => /scan|cast/.test(o)), dlna.join());
    await page.evaluate(() => { window.__t.store.deviceOutputMode = 'local'; });
    p = await pop();
    check(`${vp}: "This device only" shows no speakers`, !p.speakers.length && !/Speakers/.test(p.text), JSON.stringify(p));
    await page.evaluate(() => { window.__t.store.deviceOutputMode = 'default'; document.querySelector('#remoteDevicesPanel').style.display = 'none'; });

    // ── full player tooltips ──
    const t = await page.evaluate(() => ['#fpPrev', '#fpNext', '#fpProgressBar', '#fpVolume', '#fpDevicesBtn'].map((q) => document.querySelector(q).title));
    check(`${vp}: the full player's tooltips name the keys`, /Shift\+←/.test(t[0]) && /Shift\+→/.test(t[1]) && /← \/ →/.test(t[2]) && /↑ \/ ↓/.test(t[3]) && /^Play on…/.test(t[4]), JSON.stringify(t));

    // ── Queue all while a saved playlist plays (the open one itself: the 6 → 48 trap) ──
    await page.evaluate(() => document.querySelector('.nav-btn[data-page="library"], [data-page="library"]').click());
    const row = page.locator('#libraryGrid .coll-row', { hasText: 'zz-audit-fixture' }).first();
    await row.waitFor({ timeout: 15000 });
    await row.click();
    await page.waitForSelector('#libraryTracks .card', { timeout: 15000 });
    writes.length = 0;
    const q = await page.evaluate(async () => {
      const { store } = window.__t;
      store.playerQueue = [{ name: 'Playing now', artist: 'X', type: 'track' }]; store.playerIndex = 0;
      store.playlistMode = { id: 'zz-uxr3-saved', name: 'Saved' };
      const shown = document.querySelectorAll('#libraryTracks .card').length;
      document.querySelector('#queueLibPlaylist').click();
      await new Promise((r) => setTimeout(r, 1200));
      return { shown, queued: store.playerQueue.length - 1, desk: store.playerQueue.slice(1).every((x) => x.desk), toast: document.querySelector('#toastMsg')?.textContent };
    });
    check(`${vp}: Queue all grows the queue and writes to no playlist`, q.shown > 0 && q.queued === q.shown && q.desk && !writes.some((w) => /\/playlist\//.test(w)), JSON.stringify({ ...q, writes }));
  } catch (e) {
    check(`${vp}: ran to the end`, false, String(e && e.message || e));
  } finally { await s.browser.close(); }
}

for (const vp of viewports) await run(vp);
const bad = results.filter((x) => !x).length;
console.log(`\n${results.length - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
