// The start-up guard (partial 00-head): a failed or hanging file must not leave a dead page.
//   node tests/e2e/audit/boot_guard.mjs [--tree]      (no login, writes nothing)
import pw from '/home/lucas/music-seeker/node_modules/playwright/index.js';
import { serveWorktree, URL as BASE } from '/home/lucas/music-seeker/tests/e2e/audit/helpers.mjs';
const TREE = process.argv.includes('--tree') ? (process.env.MS_TREE || '/home/lucas/music-seeker') : null;
let failed = 0;
const b = await pw.chromium.launch();
async function boot(name, pat, how, times, want = 'STARTED') {
  const c = await b.newContext({ viewport: { width: 390, height: 844 } }); if (TREE) await serveWorktree(c, TREE); const p = await c.newPage();
  let n = 0, loads = 0; p.on('framenavigated', f => { if (f === p.mainFrame()) loads++; });
  if (pat) await p.route(pat, r => (n++ < times ? (how === 'abort' ? r.abort() : undefined) : r.fallback()));
  const t0 = Date.now(); p.goto(BASE, { waitUntil: 'commit' }).catch(() => {});
  let ok = false, btn = false; while (Date.now() - t0 < 42000 && !ok && !btn) { await new Promise(r => setTimeout(r, 400)); [ok, btn] = await p.evaluate(() => [!!window.__msBooted, !!document.querySelector('#bootRetry')]).catch(() => [false, false]); }
  const got = ok ? 'STARTED' : btn ? 'BUTTON' : 'DEAD';
  if (got !== want) failed++;
  console.log(got === want ? 'PASS ' : 'FAIL ', name, got, ((Date.now() - t0) / 1000).toFixed(1) + ' s', 'loads', loads); await c.close();
}
await Promise.all([boot('normal'), boot('module fails once', /js\/errorstate\.js/, 'abort', 1), boot('module hangs once', /js\/queue\.js/, 'hang', 1), boot('css hangs once', /css\/djdesk\.css/, 'hang', 1), boot('css fails once', /css\/djdesk\.css/, 'abort', 1), boot('module always fails', /js\/errorstate\.js/, 'abort', 99, 'BUTTON')]);
await b.close();
console.log(`${6 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
