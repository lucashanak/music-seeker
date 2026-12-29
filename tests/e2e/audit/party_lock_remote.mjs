// Party lock under remote control: device A controls device B, the lock is on at B only, then at A only.
//   node tests/e2e/audit/party_lock_remote.mjs     (account claude_test; sound answered here)
import { open, makeReport } from './helpers.mjs';

const R = makeReport('party_lock_remote');
const check = (id, ok, d = '') => R.check(id, '', !!ok, typeof d === 'string' ? d : JSON.stringify(d));
const T = (n) => ({ name: n, artist: 'E2E', type: 'track', duration_ms: 200000 });
const mod = (page, f, body) => page.evaluate(async ([file, code]) => {
  const u = performance.getEntriesByType('resource').map((e) => e.name).find((n) => new URL(n).pathname.endsWith(`/js/${file}`));
  return (new Function('m', `return (async()=>{${code}})()`))(await import(u));
}, [f, body]);
const until = async (f, ms = 12000) => { const t = Date.now(); let v; while (Date.now() - t < ms) { v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 300)); } return v; };
const [B, A] = await Promise.all(['e2e-lock-b', 'e2e-lock-a'].map((device) => open({ viewport: { width: 1280, height: 900 }, device })));
try {
  for (const s of [A, B]) {
    await s.page.route('**/api/player/stream*', (r) => r.fulfill({ status: 404, body: '' }));
    await s.page.route('**/api/bpm/track*', (r) => r.fulfill({ json: { owned: false } }));
  }
  const q = (s) => mod(s.page, 'store.js', 'return m.store.playerQueue.map(t=>t.name)');
  const dlg = (s) => s.page.evaluate(() => [...document.querySelectorAll('.dlg')].pop()?.textContent.replace(/\s+/g, ' ').trim() || '');
  const lock = (s, on) => mod(s.page, 'partylock.js', `m.setOn(${on}); return 1`);
  await mod(B.page, 'store.js', `m.store.playerQueue = ${JSON.stringify([T('B0'), T('B1'), T('B2')])}; m.store.playerIndex = 1; return 1`);
  await mod(B.page, 'queue.js', 'm.renderQueue(); return 1');
  await mod(B.page, 'player_v3.js', 'm.saveQueueNow && await m.saveQueueNow(); return 1').catch(() => {});
  await lock(B, true);
  const id = 'e2e-e2e-lock-b';
  const dev = await until(() => mod(A.page, 'store.js', `const d = m.store.remoteDevices['${id}']; return d && d.party_lock && d.queue_len === 3 && { lock: d.party_lock, len: d.queue_len }`), 20000);
  check('controller-learns-the-lock', dev, dev || await mod(A.page, 'store.js', 'return m.store.remoteDevices'));
  await A.page.evaluate(() => document.querySelector('#devicesBtn, #fpDevicesBtn').click());
  const sel = `[data-remote-action="control"][data-remote-id="${id}"]`;
  await A.page.waitForSelector(sel, { state: 'attached', timeout: 8000 });
  await A.page.evaluate((q2) => document.querySelector(q2).click(), sel);
  await until(() => mod(A.page, 'store.js', 'return m.store.remoteTarget && m.store.remoteQueue?.queue?.length === 3'));
  const click = () => mod(A.page, 'upnext.js', `window.__p = m.playTracks(${JSON.stringify([T('Foreign')])}, 0); return 1`);
  for (const [who, onB, onA] of [['target', true, false], ['controller', false, true]]) {
    await lock(B, onB); await lock(A, onA); await A.page.waitForTimeout(2500);
    await click(); await A.page.waitForTimeout(500);
    const text = await dlg(A);
    check(`asks-lock-on-${who}`, /Play next/.test(text), text);
    await A.page.keyboard.press('Escape'); await A.page.waitForTimeout(1500);
    check(`cancel-keeps-target-${who}`, (await q(B)).slice(0, 2).join() === 'B0,B1' && !(await q(B)).includes('Foreign') && !(await dlg(B)), await q(B));
  }
  await click(); await A.page.waitForTimeout(500);
  await A.page.locator('.dlg button', { hasText: 'Play next' }).last().click();
  const got = await until(async () => { const r = await q(B); return r.includes('Foreign') && r; });
  check('play-next-goes-to-target', got && got.length === 4 && got[0] === 'B0', got || await q(B));
  await lock(A, false); await A.page.waitForTimeout(500);
  await mod(A.page, 'upnext.js', `m.playTracks(${JSON.stringify([T('Free')])}, 0); return 1`);
  const free = await until(async () => { const r = await q(B); return r.length === 1 && r[0] === 'Free' && r; });
  check('unlocked-asks-nothing', free && !(await dlg(A)), free || await q(B));
} catch (e) { check('run', false, e.message.split('\n').slice(0, 3).join(' ')); }
await Promise.all([A.browser.close(), B.browser.close()]);
process.exit(R.done() ? 0 : 1);
