// UX review 2026-12-29, wave 3 / dialogs (VISUAL-8, PLAYER-8). Reads only: the dialogs are
// opened and cancelled, the queue is faked and never saved. Three viewports, one run.
//   flock -w 400 /tmp/ms-browser.lock timeout 200 node tests/e2e/audit/uxr3_dialogs.mjs --tree [--shots=/abs/dir]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const SHOTS = (args.find((a) => a.startsWith('--shots=')) || '').slice(8);
const results = [];
let vp = '';
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${vp}] ${name}${detail !== '' ? '  — ' + detail : ''}`);
};
const T = Array.from({ length: 3 }, (_, i) => ({ id: `uxr3-${i}`, name: `Uxr3 track ${i}`, artist: 'Uxr3 artist', type: 'track', image: '', duration_ms: 180000 }));

async function run(viewport) {
  vp = viewport;
  const s = await open({ viewport, device: `uxr3-dialogs-${viewport}`, worktree });
  const { page, context, errors } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, o) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  try {
    await context.route('**/api/player/queue**', (r) => (r.request().method() === 'GET'
      ? json(r, { queue: T, current_index: 1, position_seconds: 5, volume: 1 }) : json(r, { status: 'ok' })));
    await context.route('**/api/player/recommendations', (r) => json(r, { tracks: [] }));
    await context.route('**/api/player/prewarm', (r) => json(r, {}));
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.body.classList.contains('player-active'), null, { timeout: 25000 });
    await wait(800);
    // The page's own module instances (the cache-bust stamp is part of the address).
    await page.evaluate(async () => {
      const stamp = (performance.getEntriesByType('resource').map((e) => /\/static\/js\/utils\.js(\?v=[^&]*)?$/.exec(e.name)).find(Boolean) || [])[1] || '';
      const load = (n) => import(`/static/js/${n}.js${stamp}`);
      window.__d = { utils: await load('utils'), plexport: await load('plexport'), help: await load('shortcutshelp'), cue: await load('cuesetup') };
    });

    const looks = [];
    const dialog = async (name, openIt, closeSel, { bottom = null } = {}) => {
      await page.evaluate(openIt);
      await page.waitForSelector('.dlg-overlay .dlg', { state: 'visible', timeout: 6000 }).catch(() => {});
      await wait(200);
      const d = await page.evaluate(() => {
        const o = [...document.querySelectorAll('.dlg-overlay')].filter((e) => getComputedStyle(e).display !== 'none').at(-1);
        const m = o && o.querySelector('.dlg');
        if (!m) return null;
        const c = getComputedStyle(m), r = m.getBoundingClientRect(), t = getComputedStyle(m.querySelector('.dlg-title'));
        const row = [...m.querySelectorAll('.dlg-actions .dlg-btn')].filter((b) => b.getClientRects().length);
        const last = row.at(-1), lr = last.getBoundingClientRect();
        return { look: [c.backgroundColor, c.borderRadius, c.borderTopWidth, t.fontSize, t.fontWeight, getComputedStyle(o).backgroundColor].join(' '), z: +getComputedStyle(o).zIndex,
          inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, wide: m.scrollWidth <= m.clientWidth,
          last: last.className, first: row[0].textContent, small: row.filter((b) => b.getBoundingClientRect().height < 43).length,
          hit: last === document.elementFromPoint(lr.x + lr.width / 2, lr.y + lr.height / 2) };
      });
      if (!d) { check(`VISUAL-8 ${name} opens in the shared dialog`, false); return; }
      looks.push(d.look);
      check(`VISUAL-8 ${name}: inside the window, buttons of finger size, below the toast`, d.inside && d.wide && !d.small && d.z < 999 && d.hit, JSON.stringify(d));
      if (bottom) check(`VISUAL-8 ${name}: Cancel first, the action last`, d.first === 'Cancel' && d.last.includes(bottom), `${d.first} | ${d.last}`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/uxr3-${viewport}-${name}.png` });
      await page.evaluate((q) => document.querySelector(q).click(), closeSel);
      await wait(400);
    };
    await dialog('confirm', () => { window.__d.utils.showConfirmModal('Delete “zz”?', 'It cannot be undone.'); }, '.confirm-cancel', { bottom: 'dlg-btn-danger' });
    await dialog('input', () => { window.__d.utils.showInputModal('Rename playlist', 'zz'); }, '.input-modal-cancel', { bottom: 'dlg-btn-primary' });
    await dialog('form', () => { window.__d.utils.showPlaylistFormModal({ title: 'Edit playlist', name: 'zz' }); }, '.pl-form-cancel', { bottom: 'dlg-btn-primary' });
    await dialog('picker', () => { window.__d.utils.showPlaylistPicker(Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, name: `List ${i}`, songCount: i }))); }, '.pl-pick-cancel', { bottom: 'dlg-btn-primary' });
    await dialog('share', () => { window.__d.plexport.showPlaylistExport('zz', [{ name: 'A', artist: 'B' }]); }, '.plexport-close');
    await dialog('shortcuts', () => { window.__d.help.openShortcutsHelp(); }, '.shortcuts-close');
    await dialog('party', () => { document.querySelector('#partyBtn').click(); }, '#partyClose');
    await dialog('report', () => { document.querySelector('#accountFeedbackBtn').click(); }, '.fb-cancel', { bottom: 'dlg-btn-primary' });
    check('VISUAL-8 one surface, radius, title and backdrop', looks.length === 8 && new Set(looks).size === 1, [...new Set(looks)].join(' | '));

    // ── the focus goes to Close, also when the first frame is late ──
    for (const slow of [0, 250]) {
      await page.locator('#playerImg').focus();
      if (slow) await page.evaluate((ms) => {      // hold the frames back, not the timers
        const until = performance.now() + 1000;
        const hold = () => { const t = performance.now(); while (performance.now() - t < ms); if (performance.now() < until) requestAnimationFrame(hold); };
        requestAnimationFrame(hold);
      }, slow);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement.id === 'fpClose', null, { timeout: 4000 }).catch(() => {});
      const at = await page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
      check(`PLAYER-8 focus on Close${slow ? ' with slow frames' : ''}`, at === 'fpClose', at);
      await wait(slow ? 1200 : 300);
      await page.keyboard.press('Enter');
      await wait(700);
      const back = await page.evaluate(() => ({ open: document.querySelector('#fullPlayer').classList.contains('open'), at: document.activeElement.id }));
      check(`PLAYER-8 closing gives it back to the artwork${slow ? ' with slow frames' : ''}`, !back.open && back.at === 'playerImg', JSON.stringify(back));
    }
    check('no page error', !errors.length, errors.join(' | '));
  } finally { await s.browser.close(); }
}

for (const v of (process.env.MS_VIEWPORTS || 'phone,tablet,desktop').split(',')) {
  try { await run(v); } catch (e) { check('run', false, e.message); }
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
