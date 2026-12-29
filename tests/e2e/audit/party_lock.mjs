// Party lock: a click elsewhere must not replace what plays without a question.
//   node tests/e2e/audit/party_lock.mjs [--tree]   (queue, sound and search answered here; nothing is written)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, makeReport } from './helpers.mjs';

const tree = process.argv.includes('--tree') ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..') : null;
const R = makeReport('party_lock');
const rows = Array.from({ length: 8 }, (_, i) => ({ name: `Party ${i}`, artist: 'E2E', id: `pl${i}`, type: 'track', duration_ms: 200000 }));
const VPS = { monitor: { width: 1920, height: 1200 }, phone: { width: 360, height: 740, isMobile: true, hasTouch: true } };
async function run(name, vp) {
  const s = await open({ viewport: vp, device: `party-lock-${name}`, worktree: tree });
  const { page } = s, check = (id, ok, d = '') => R.check(id, name, !!ok, typeof d === 'string' ? d : JSON.stringify(d));
  await page.route('**/api/player/queue*', (r) => (r.request().method() === 'GET'
    ? r.fulfill({ json: { queue: rows, current_index: 2, position_seconds: 0, volume: 0 } }) : r.fulfill({ json: { ok: true } })));
  await page.route('**/api/player/stream*', (r) => r.fulfill({ status: 404, body: '' }));
  await page.route('**/add-and-download*', (r) => r.fulfill({ json: { status: 'exists' } }));
  await page.reload();
  const mod = (f, body) => page.evaluate(async ([file, code]) => {
    const u = performance.getEntriesByType('resource').map((e) => e.name).find((n) => new URL(n).pathname.endsWith(`/js/${file}`));
    return (new Function('m', `return (async()=>{${code}})()`))(await import(u));
  }, [f, body]);
  const queue = () => mod('store.js', 'return { q: m.store.playerQueue.map(t=>t.name), i: m.store.playerIndex }');
  const dialog = () => page.evaluate(() => { const d = [...document.querySelectorAll('.dlg')].pop(); if (!d) return null; const b = d.getBoundingClientRect();
    return { text: d.textContent.replace(/\s+/g, ' ').trim(), inside: b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight, focus: document.activeElement?.textContent.trim() }; });
  const press = (label) => page.locator('.dlg button', { hasText: label }).last().click();
  const start = () => mod('upnext.js', "window.__p = m.playTracks([{name:'Foreign A',artist:'X',type:'track'},{name:'Foreign B',artist:'X',type:'track'}], 0); return 1");
  await page.waitForFunction(() => document.querySelector('#playerBar')?.offsetHeight > 0, null, { timeout: 15000 });
  await page.click('#playerImg');
  await page.waitForTimeout(900);
  const btn = await page.evaluate(() => { const b = document.querySelector('#fpPartyLock').getBoundingClientRect(); return { x: b.x, r: b.right, w: b.width, h: b.height, vw: innerWidth }; });
  check('button-visible', btn.w >= 28 && btn.x >= 0 && btn.r <= btn.vw, btn);
  await page.click('#fpPartyLock');
  check('tap-locks', await page.getAttribute('#fpPartyLock', 'aria-pressed') === 'true');
  if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/lock-${name}.png` });
  await page.click('#fpPartyLock');
  await page.waitForTimeout(200);
  check('short-tap-does-not-unlock', await page.getAttribute('#fpPartyLock', 'aria-pressed') === 'true');
  const before = await queue();
  await start(); await page.waitForTimeout(400);
  const d = await dialog();
  check('asks', d && d.inside && /Play next/.test(d.text) && /Add to queue/.test(d.text) && /Replace/.test(d.text), d);
  if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/lockdlg-${name}.png` });
  check('play-next-has-focus', /Play next/.test(d?.focus || ''), d?.focus);
  await page.keyboard.press('Escape'); await page.waitForTimeout(400);
  check('cancel-changes-nothing', JSON.stringify(await queue()) === JSON.stringify(before) && !(await dialog()), await queue());
  await start(); await page.waitForTimeout(400); await press('Play next'); await page.waitForTimeout(500);
  let q = await queue();
  check('play-next', q.i === 2 && q.q[3] === 'Foreign A' && q.q[4] === 'Foreign B' && q.q.length === 10, q);
  await start(); await page.waitForTimeout(400); await press('Add to queue'); await page.waitForTimeout(500);
  q = await queue();
  check('add', q.i === 2 && q.q.at(-1) === 'Foreign B' && q.q.length === 12, q);
  await start(); await page.waitForTimeout(400); await press('Replace'); await page.waitForTimeout(700);
  q = await queue();
  check('replace', q.q.length === 2 && q.q[0] === 'Foreign A', q);
  const b = await page.locator('#fpPartyLock').boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(1400); await page.mouse.up(); await page.waitForTimeout(300);
  check('hold-unlocks', await page.getAttribute('#fpPartyLock', 'aria-pressed') === 'false');
  await mod('upnext.js', "m.playTracks([{name:'Free',artist:'X',type:'track'}],0); return 1"); await page.waitForTimeout(500);
  q = await queue();
  check('off-asks-nothing', q.q.length === 1 && !(await dialog()), q);
  check('no-page-errors', !s.errors?.length, s.errors || '');
  await s.browser.close();
}
for (const [n, vp] of Object.entries(VPS)) try { await run(n, vp); } catch (e) { R.check('run', n, false, e.message.split('\n').slice(0, 3).join(' ')); }
process.exit(R.done() ? 0 : 1);
