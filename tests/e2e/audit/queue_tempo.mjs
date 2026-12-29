// Every queue row the server has tempo and energy for shows them, not only those near the playing one.
//   node tests/e2e/audit/queue_tempo.mjs [--tree]      (queue and analysis answered here; nothing is written)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, makeReport } from './helpers.mjs';

const tree = process.argv.includes('--tree') ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..') : null;
const R = makeReport('queue_tempo'), N = 260, KNOWN = 250;
const rows = Array.from({ length: N }, (_, i) => ({ name: `Tempo ${i}`, artist: 'E2E', id: `e2e${i}`, type: 'track', duration_ms: 200000 }));
const s = await open({ viewport: { width: 1920, height: 1200 }, device: 'queue-tempo', worktree: tree });
const { page } = s, bulk = [];
let single = 0;
await page.route('**/api/player/queue*', (r) => (r.request().method() === 'GET'
  ? r.fulfill({ json: { queue: rows, current_index: 100, position_seconds: 0, volume: 0 } }) : r.fulfill({ json: { ok: true } })));
await page.route('**/api/bpm/lookup-by-name', (r) => {
  const asked = r.request().postDataJSON().tracks;
  bulk.push(asked.length);
  const tracks = asked.filter((t) => +t.name.split(' ')[1] < KNOWN).map((t) => ({ ...t, bpm: 90, tempo_feel: 90, confidence: 1, energy: 0.6, feature_version: 5 }));
  return r.fulfill({ json: { found: tracks.length, requested: asked.length, truncated: false, tracks } });
});
await page.route('**/api/bpm/track*', (r) => { single++; return r.fulfill({ json: { owned: false } }); });
await page.route('**/api/player/stream*', (r) => r.fulfill({ status: 404, body: '' }));
await page.reload();
try {
  await page.waitForFunction(() => document.querySelector('#playerBar')?.offsetHeight > 0, null, { timeout: 15000 });
  await page.click('#playerImg');
  await page.waitForTimeout(5000);
  const g = await page.evaluate(() => [...document.querySelectorAll('[data-qi]')].reduce((o, r) => {
    const p = r.parentElement.id || r.parentElement.className; o[p] ||= { rows: 0, bpm: 0, energy: 0 };
    o[p].rows++; o[p].bpm += !!r.querySelector('.qi-bpm:not(.qi-nobpm)'); o[p].energy += !!r.querySelector('.energy-badge'); return o; }, {}));
  const all = Object.values(g);
  R.check('every-known-row', 'tempo and energy', all.length && all.every((p) => p.rows === N && p.bpm === KNOWN && p.energy === KNOWN), JSON.stringify(g));
  R.check('asked-once', 'in small parts, whatever the number of panels', bulk.reduce((a, b) => a + b, 0) === N && bulk.length === 5, JSON.stringify(bulk));
  R.check('no-single-for-known', 'known rows are not asked for one by one', single <= 2, String(single));
} catch (e) { R.check('run', 'ran', false, e.message.slice(0, 200)); }
await s.browser.close();
process.exit(R.done() ? 0 : 1);
