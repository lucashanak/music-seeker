// The shared UX layer: text contrast, fonts, keyboard focus, toasts, dialog helpers,
// Escape / Back over floating layers, closed panels, the ⋯ of a row, room for the
// feedback button, keyboard activation of rows and cards.
//
//   node tests/e2e/audit/ux_base.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_base.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device e2e-ux-base. Reads zz-audit-fixture. Nothing is played or
// written: the queue is put into the page only and its saves are answered here.
// MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const FIXTURE = 'zz-audit-fixture';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: 'ux-base', worktree });
  const { page } = s;
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxbase-${vp}-${n}.png` }); };
  const wait = (ms) => page.waitForTimeout(ms);
  try {
    await page.route('**/api/player/queue', (r) => (r.request().method() === 'PUT'
      ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' }) : r.continue()));

    // The page's own module instances: same cache-bust stamp, or there would be two stores.
    await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
      const q = new URL(src).search;
      const load = (n) => import(`/static/js/${n}.js${q}`);
      const [store, utils, search, queue] = await Promise.all(['store', 'utils', 'search', 'queue'].map(load));
      window.__t = { store: store.store, utils, search, queue };
    });

    // ── text and focus ──
    const c = await page.evaluate(() => {
      const css = getComputedStyle(document.documentElement);
      const lum = (v) => {
        const n = parseInt(css.getPropertyValue(v).trim().slice(1), 16);
        const f = (x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
      };
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
      const on = (t) => Math.min(...['--bg', '--bg-card', '--bg-elevated'].map((b) => ratio(t, b)));
      return { dim: on('--text-dim'), muted: on('--text-muted'), apart: ratio('--text-muted', '--text-dim') };
    });
    check('dim and muted text reach 4.5:1 on every surface', c.dim >= 4.5 && c.muted >= 4.5, `${c.dim.toFixed(2)} / ${c.muted.toFixed(2)}`);
    check('… and stay two different levels', c.apart >= 1.3, c.apart.toFixed(2));

    const fonts = await page.evaluate(() => ['.sp-tab', '#importPlaylistBtn', '#bpmMin', 'button', 'input'].map((q) => {
      const e = document.querySelector(q); return e ? getComputedStyle(e).fontFamily.split(',')[0].replace(/["']/g, '') : 'Inter';
    }));
    check('buttons and inputs use the page font', fonts.every((f) => f === 'Inter'), fonts.join(', '));

    await goPage(page, 'library');
    await page.waitForSelector('#libraryPlaylists .coll-row, #libraryList .coll-row', { timeout: 20000 });
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(async () => {
      const b = document.querySelector('#libraryTabs .sp-tab'); b.focus();
      await new Promise((r) => setTimeout(r, 500));   // .sp-tab transitions every property
      const cs = getComputedStyle(b); return `${cs.outlineStyle} ${cs.outlineColor} ${cs.outlineWidth}`;
    });
    check('keyboard focus shows the accent outline', ring === 'solid rgb(162, 230, 64) 2px', ring);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const dur = await page.evaluate(() => getComputedStyle(document.querySelector('#fullPlayer')).transitionDuration);
    check('reduced motion stops the slide animations', dur.split(',').every((d) => parseFloat(d) <= 0.001), dur);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // ── keyboard activation, the row's ⋯, room for the feedback button ──
    const row = page.locator('.coll-row', { hasText: FIXTURE }).first();
    await row.scrollIntoViewIfNeeded();
    const info = await row.locator('.coll-info').evaluate((e) => { e.focus(); return { focused: document.activeElement === e, role: e.getAttribute('role') }; });
    check('a playlist row is a Tab stop', info.focused && info.role === 'button', JSON.stringify(info));
    if (info.focused) await page.keyboard.press('Enter'); else await row.click();
    await page.waitForSelector('#libraryTracks .song-row', { timeout: 20000 });
    check('Enter opens the playlist', info.focused);
    const dy = await page.evaluate(() => {
      const mid = (e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; };
      const r = document.querySelector('#libraryTracks .song-row');
      return mid(r.querySelector('.kebab-btn')) - mid(r);
    });
    check('the ⋯ sits in the middle of a playlist row', Math.abs(dy) <= 1.5, `${dy.toFixed(1)} px off`);

    // A queue in the page: enough for the bar, the full player and the queue panel.
    await page.evaluate(() => {
      const { store, queue } = window.__t;
      store.playerQueue.length = 0;
      for (let i = 0; i < 30; i++) store.playerQueue.push({ name: `UX track ${i}`, artist: 'UX', type: 'track', duration_ms: 200000 });
      store.playerIndex = 0;
      document.body.classList.add('player-active');
      queue.renderQueue();
      // Rows of the page repeated, so the list is longer than the screen.
      const r = document.querySelector('#libraryTracks .song-row');
      for (let i = 0; i < 25; i++) r.parentNode.appendChild(r.cloneNode(true));
      document.documentElement.scrollTop = 1e6;
    });
    await wait(300);
    await shot('list-end');
    if (vp !== 'desktop') {
      const hit = await page.evaluate(() => {
        const rows = document.querySelectorAll('#libraryTracks .song-row');
        const fab = document.querySelector('#feedbackFab');
        if (!fab || getComputedStyle(fab).display === 'none') return { gap: 'hidden', apart: true };   // hidden on touch/narrow since uxr-shell
        const f = fab.getBoundingClientRect();
        const bs = [...rows[rows.length - 1].querySelectorAll('button')].map((b) => b.getBoundingClientRect()).filter((r) => r.width);
        return { gap: Math.round(f.top - Math.max(...bs.map((r) => r.bottom))), apart: bs.every((r) => r.bottom <= f.top || r.right <= f.left) };
      });
      check('the last row scrolls clear of the feedback button', hit.apart, `gap ${hit.gap} px`);
    }

    // ── closed panels ──
    const stops = () => page.evaluate(() => {
      const out = {};
      for (const id of ['fullPlayer', 'queuePanel', 'fpQueuePanel', 'downloadsPanel', 'downloadModal']) {
        out[id] = [...document.querySelectorAll(`#${id} button, #${id} input, #${id} select`)]
          .filter((b) => { b.focus(); return document.activeElement === b; }).length;
      }
      document.activeElement.blur();
      return out;
    });
    const closed = await stops();
    check('closed panels have no Tab stops', Object.values(closed).every((n) => !n), JSON.stringify(closed));

    const bar = vp === 'phone' ? '#playerQueueBtn' : '#playerDevicesBtn';
    await page.focus(bar);
    await page.evaluate(() => document.querySelector('#playerImg').click());
    await wait(600);
    const up = await page.evaluate(() => { const b = document.querySelector('#fpClose'); b.focus(); return document.activeElement === b; });
    check('the open full player can be focused', up);
    await shot('full-player');
    await page.evaluate(() => document.querySelector('#fpClose').click());
    const mid = await page.evaluate(() => getComputedStyle(document.querySelector('#fullPlayer')).visibility);
    check('it stays visible while it slides away', mid === 'visible', mid);
    check('closing it returns focus to where it was', await page.evaluate((q) => document.activeElement === document.querySelector(q), bar));
    await wait(700);

    // ── Escape and Back over floating layers ──
    const flags = () => page.evaluate(() => {
      const { store } = window.__t; const d = document.querySelector('#remoteDevicesPanel');
      const p = document.querySelector('#partyOverlay');
      return { player: store.fullPlayerOpen, menu: !!document.querySelector('.ctx-menu'), devices: d.style.display !== 'none',
        party: store.partyOpen, queue: store.queuePanelOpen, layer: history.state && history.state.layer, p: !!p };
    });
    const openPlayer = async () => { if (!(await flags()).player) { await page.evaluate(() => document.querySelector('#playerImg').click()); await wait(500); } };
    await openPlayer();
    await page.evaluate(() => document.querySelector('#fpDevicesBtn').click());
    await wait(200);
    await page.keyboard.press('Escape'); await wait(400);
    let f = await flags();
    check('Escape closes the Devices popover, not the player', f.player && !f.devices, JSON.stringify(f));
    if (f.devices) await page.evaluate(() => { document.querySelector('#remoteDevicesPanel').style.display = 'none'; });
    await openPlayer();
    await page.evaluate(() => document.querySelector('#fpDevicesBtn').click());
    await page.goBack(); await wait(400);
    f = await flags();
    check('Back closes the Devices popover, not the player', f.player && !f.devices && f.layer === 'fullPlayer', JSON.stringify(f));
    if (f.devices) await page.evaluate(() => { document.querySelector('#remoteDevicesPanel').style.display = 'none'; });
    if (f.player) { await page.goBack(); await wait(500); f = await flags(); check('… and the next Back closes the player', !f.player, JSON.stringify(f)); }
    await openPlayer();
    await page.evaluate(() => document.querySelector('#fpQueueList .kebab-btn, #fullPlayer .kebab-btn, #fpMoreBtn, #fpKebab')?.click());
    if (!(await flags()).menu) await page.evaluate(() => document.querySelector('#queueList .kebab-btn').click());
    await wait(200);
    const had = (await flags()).menu;
    await page.keyboard.press('Escape'); await wait(400);
    f = await flags();
    check('Escape closes the ⋯ menu, not the player', had && f.player && !f.menu, JSON.stringify({ had, ...f }));
    if (f.player) { await page.keyboard.press('Escape'); await wait(500); }
    await page.evaluate(() => document.querySelector('#partyBtn').click());
    await wait(300);
    const party = (await flags()).party;
    await page.keyboard.press('Escape'); await wait(300);
    f = await flags();
    check('Escape closes party recognition', party && !f.party, JSON.stringify({ party, now: f.party }));
    if (f.party) { await page.goBack(); await wait(300); }

    // ── toasts ──
    const under = () => page.evaluate(() => {
      const t = document.querySelector('#toastMsg'); const r = t.getBoundingClientRect();
      const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { taps: !!e && !!e.closest('#toastMsg'), width: Math.round(r.width), opacity: getComputedStyle(t).opacity };
    });
    await page.evaluate(() => window.__t.utils.showToast('A plain message'));
    await wait(500);
    const plain = await under();
    check('a plain toast lets taps through', !plain.taps && plain.opacity === '1', JSON.stringify(plain));
    const undo = await page.evaluate(async () => {
      window.__undo = 0;
      window.__t.utils.showToast('Removed', false, { actionLabel: 'Undo', onAction: () => { window.__undo++; }, duration: 900 });
      await new Promise((r) => setTimeout(r, 500));
      const b = document.querySelector('#toastMsg button');
      const at = () => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b; };
      const live = at();
      await new Promise((r) => setTimeout(r, 1000));
      const dead = !at(); b.click();
      return { live, dead, fired: window.__undo };
    });
    check('Undo can be tapped while shown and is inert after the fade', undo.live && undo.dead && !undo.fired, JSON.stringify(undo));
    await page.evaluate(() => window.__t.utils.showToast('Could not save the playlist because the music server did not answer in time. Try again in a moment.', true));
    await wait(3200);
    const err = await under();
    await shot('toast-error');
    check('an error stays long enough to read', err.opacity === '1', `opacity ${err.opacity} after 3.2 s`);
    if (vp === 'phone') check('a long toast uses the width of the phone', err.width > 300, `${err.width} px`);

    // ── dialogs ──
    const modal = (fn) => page.evaluate((src) => { window.__r = 'open'; (new Function('u', `return ${src}`))(window.__t.utils).then((v) => { window.__r = v; }); }, fn);
    const answer = async () => { await wait(250); return page.evaluate(() => window.__r); };
    const top = '.modal-overlay.open';
    await page.focus(bar);
    await modal("u.showInputModal('Name', 'abc')"); await wait(200);
    const sem = await page.evaluate((q) => { const o = document.querySelector(q); return [o.getAttribute('role'), o.getAttribute('aria-modal'), o.getAttribute('aria-label')].join(' '); }, top);
    check('a dialog says it is one', sem === 'dialog true Name', sem);
    let inside = true;
    for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      inside = inside && await page.evaluate((q) => document.querySelector(q).contains(document.activeElement), top);
    }
    check('Tab stays inside the dialog', inside);
    await shot('dialog');
    await page.focus('.input-modal-cancel'); await page.keyboard.press('Enter');
    check('Enter on Cancel cancels', (await answer()) === null, String(await page.evaluate(() => window.__r)));
    check('closing returns focus to the opener', await page.evaluate((q) => document.activeElement === document.querySelector(q), bar));
    await modal("u.showConfirmModal('Delete?', 'x')"); await wait(200);
    await page.focus('.confirm-ok'); await page.keyboard.press('Enter');
    check('Enter on Delete deletes', (await answer()) === true, String(await page.evaluate(() => window.__r)));
    await modal("u.showConfirmModal('Delete?', 'x')"); await wait(200);
    await page.keyboard.press('Enter');
    check('… and a stray Enter still does not', (await answer()) === false);

    // Name prompt over the playlist picker: Escape belongs to the prompt only.
    await modal('u.showPlaylistPicker([{ id: "x", name: "X", songCount: 1 }])'); await wait(150);
    await page.click('.pl-pick-new'); await wait(200);
    await page.keyboard.press('Escape'); await wait(400);
    const left = await page.evaluate(() => ({ picker: !!document.querySelector('.pl-pick-cancel'), prompt: !!document.querySelector('.input-modal-ok') }));
    check('Escape in the name prompt keeps the picker', left.picker && !left.prompt, JSON.stringify(left));
    if (left.picker) { await page.keyboard.press('Escape'); await wait(300); }

    // Two layers closed in one go must not close a third.
    await page.evaluate(() => window.__t.queue.openQueuePanel()); await wait(300);
    await modal('u.showPlaylistPicker([{ id: "x", name: "X", songCount: 1 }])'); await wait(150);
    await page.click('.pl-pick-new'); await wait(200);
    await page.evaluate(() => { const d = window.__t.store.dialogStack; d[1].cancel(); d[0].cancel(); });
    await wait(600);
    f = await flags();
    check('two dialogs closed at once leave the queue panel open', f.queue && f.layer === 'queuePanel', JSON.stringify(f));
    await shot('queue-panel');
    if (f.queue) { await page.goBack(); await wait(400); f = await flags(); check('… and one Back closes it', !f.queue && f.layer !== 'queuePanel', JSON.stringify(f)); }

    // ── a card from the keyboard ──
    await goPage(page, 'search');
    const card = await page.evaluate(() => {
      const { search, store } = window.__t;
      search.renderResults([{ type: 'album', id: 'ux-1', name: 'UX album', artist: 'UX' }], '#searchResults', 'search');
      const el = document.querySelector('#searchResults .card'); const t = el.querySelector('.card-title');
      window.__clicks = 0;
      el.addEventListener('click', (e) => { window.__clicks++; e.stopImmediatePropagation(); }, true);
      window.__space = 0;
      document.addEventListener('keydown', (e) => { if (e.key === ' ') window.__space++; });
      t.focus();
      return { focused: document.activeElement === t, queue: store.playerQueue.length };
    });
    await page.keyboard.press('Enter'); await page.keyboard.press('Space');
    const act = await page.evaluate(() => ({ clicks: window.__clicks, space: window.__space }));
    check('Enter and Space open a card; Space does not reach the player', card.focused && act.clicks === 2 && act.space === 0, JSON.stringify({ ...card, ...act }));

    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) {
  const t = Date.now();
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e && e.message).split('\n')[0]); }
  console.log(`   ${((Date.now() - t) / 1000).toFixed(0)} s`);
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
