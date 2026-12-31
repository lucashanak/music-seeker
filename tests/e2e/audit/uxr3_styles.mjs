// UX review 2026-12-29, wave 3 styles: what a finger hits (VISUAL-2, VISUAL-3, SHELL-7,
// SEARCH-10), toasts over dialogs (VISUAL-1), the focus ring (VISUAL-4), the dark page
// (VISUAL-12), preset tags (VISUAL-13), nothing wider than its bar.
//
//   node tests/e2e/audit/uxr3_styles.mjs [--tree[=/path]] [phone desktop tablet]
//
// Account claude_test. Reads only: opens dialogs and cancels them; the queue is put on the
// page by hand and its save is faked. zz-audit-fixture is only read.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, makeReport, SHOT_DIR } from './helpers.mjs';

const HERE_TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const treeArg = process.argv.find((a) => a.startsWith('--tree'));
const TREE = treeArg ? (treeArg.includes('=') ? treeArg.slice(7) : HERE_TREE) : null;
const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const R = makeReport('uxr3_styles');
fs.mkdirSync(SHOT_DIR, { recursive: true });

/** The area that answers to a tap, measured from the centre outwards (hit areas are pseudo-elements). */
const hit = (page, sel) => page.evaluate((sel) => {
  const el = [...document.querySelectorAll(sel)].find((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  if (!el) return null;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
  const mine = (px, py) => { const e = document.elementFromPoint(px, py); return !!e && (e === el || el.contains(e)); };
  const reach = (dx, dy) => { let n = 0; while (n < 200 && mine(x + dx * (n + 1), y + dy * (n + 1))) n++; return n; };
  return { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1, drawn: `${Math.round(r.width)}x${Math.round(r.height)}` };
}, sel);

async function run(vp) {
  const check = (id, ok, d) => R.check(id, vp, ok, d === undefined ? undefined : JSON.stringify(d));
  const s = await open({ viewport: vp, device: `uxr3-styles-${vp}`, worktree: TREE });
  const { page, context } = s;
  const touch = s.viewport.hasTouch, phone = vp === 'phone', min = phone ? 39 : 43;   // 40 and 44, less the pixel the measuring loses
  const go = async (p) => { await page.evaluate((p) => [...document.querySelectorAll(`[data-page="${p}"]`)].find((b) => b.offsetParent)?.click(), p); await page.waitForTimeout(1200); };
  const target = async (id, sel, w = min, h = min) => { const m = await hit(page, sel); check(id, !!m && m.w >= w && m.h >= h, m || 'not on screen'); };
  try {
    await context.route('**/api/player/queue**', (r) => (r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })));

    const root = await page.evaluate(() => { const c = getComputedStyle(document.documentElement); return [c.colorScheme, c.accentColor]; });
    check('VISUAL-12 the page is dark for native controls', root[0] === 'dark' && root[1] === 'rgb(162, 230, 64)', root);

    if (touch && !phone) {
      for (const p of ['search', 'discover', 'library', 'settings']) await target(`SHELL-7 top bar: ${p}`, `nav .nav-btn[data-page="${p}"]`);
      await target('SHELL-7 top bar: Downloads', '#downloadsToggle');
      await target('SHELL-7 top bar: Log out', '#logoutBtn');
    }

    // The player bar and its queue, filled by hand.
    await page.evaluate(async () => {
      const src = [...performance.getEntriesByType('resource')].map((e) => e.name);
      const mod = (f) => import(src.find((u) => u.includes(`/static/js/${f}`)));
      const { store } = await mod('store.js');
      store.playerQueue = Array.from({ length: 6 }, (_, i) => ({ name: `A rather long track title number ${i + 1}`, artist: 'An artist with a name', image: '', duration_ms: 200000 }));
      store.playerIndex = 0;
      document.body.classList.add('player-active');
      document.querySelector('#playerTitle').textContent = 'A rather long track title that has to give way';
      document.querySelector('#playerArtist').textContent = 'An artist with a rather long name';
      (await mod('queue.js')).renderQueue?.();
    });
    if (touch) {
      for (const b of phone ? ['playerPrev', 'playerNext', 'playerLike', 'playerQueueBtn'] : ['playerPrev', 'playerPlayPause', 'playerNext', 'playerLike', 'playerQueueBtn', 'playerDevicesBtn']) await target(`VISUAL-${phone ? 3 : 2} player bar: ${b}`, `#${b}`);
      if (!phone) { await target('VISUAL-2 player bar: seek', '#playerProgressBar', 150, 43); await target('VISUAL-2 player bar: volume', '#playerVolume', 70, 40); }
    }
    const widths = phone ? [360, 390] : vp === 'tablet' ? [768, 1024] : [1280];
    for (const w of widths) {
      await page.setViewportSize({ width: w, height: s.viewport.height });
      await page.waitForTimeout(200);
      const over = await page.evaluate(() => {
        const out = [];
        for (const sel of ['nav', '#bottomNav', '#playerBar']) {
          const box = document.querySelector(sel);
          if (!box || !box.getClientRects().length) continue;
          for (const e of box.querySelectorAll('button, input, .player-text')) { const r = e.getBoundingClientRect(); if (r.width && (r.right > innerWidth + 0.5 || r.left < -0.5)) out.push(`${sel} ${e.id || e.className}`); }
        }
        if (document.documentElement.scrollWidth > innerWidth) out.push(`page ${document.documentElement.scrollWidth}`);
        return { out, title: Math.round(document.querySelector('.player-text').getBoundingClientRect().width) };
      });
      check(`bars fit at ${w} px`, !over.out.length && over.title >= 80, over);
      await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-bar-${w}.png` });
    }
    await page.setViewportSize({ width: s.viewport.width, height: s.viewport.height });
    await page.evaluate(() => document.querySelector('#playerQueueBtn').click());
    await page.waitForTimeout(700);
    if (touch && !phone) await target('VISUAL-2 queue: remove', '#queuePanel .qi-remove', 40, 40);
    if (touch) await target('VISUAL-2 queue: drag handle', '#queuePanel .qi-drag', 24, 36);
    const rows = await page.evaluate(() => [...document.querySelectorAll('#queuePanel .queue-item')].map((e) => Math.round(e.getBoundingClientRect().height)));
    check('queue rows keep their height', rows.length > 0 && Math.max(...rows) <= 64, rows);
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-queue-${vp}.png` });
    await page.evaluate(() => document.querySelector('#queuePanelClose').click());
    await page.waitForTimeout(500);

    // Discover: presets.
    await go('discover');
    await page.waitForSelector('.tag-chip-preset', { timeout: 15000 }).catch(() => {});
    const chip = await page.evaluate(() => { const c = (e) => e && getComputedStyle(e).color; return [c(document.querySelector('.tag-chip-preset')), c(document.querySelector('.tag-chip:not(.tag-chip-preset)'))]; });
    check('VISUAL-13 a preset tag has its accent look', chip[0] === 'rgb(162, 230, 64)' && chip[1] !== chip[0], chip);

    // Search: tiles, rows, cards, the menu.
    await go('search');
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-tiles-${vp}.png` });
    await page.fill('.search-input', 'daft punk');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.song-list .song-row', { timeout: 25000 });
    await page.waitForTimeout(1500);
    if (touch) {
      await target('VISUAL-3 search row: play', '.song-list .song-row .card-play-btn', 39, 39);
      await target('VISUAL-3 search row: add to playlist', '.song-list .song-row .card-addpl-btn', 39, 39);
      await target('VISUAL-3 Show all', '.section-showall', 39, 39);
      await target('SEARCH-10 card: play', '.card:not(.song-row):not(.top-result-card) .card-play-btn', 39, 39);
    }
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-search-${vp}.png` });
    await page.evaluate(() => document.querySelector('.song-list .song-row .kebab-btn').click());
    await page.waitForSelector('.ctx-menu-item');
    await page.waitForTimeout(300);
    if (touch) await target('VISUAL-2 context menu item', '.ctx-menu-item:not(:disabled)', 200, 43);
    const menu = await page.evaluate(() => { const r = document.querySelector('.ctx-menu').getBoundingClientRect(); return [r.top, r.bottom, innerHeight].map(Math.round); });
    check('the menu stays on the screen', menu[0] >= 0 && menu[1] <= menu[2], menu);
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-menu-${vp}.png` });
    await page.keyboard.press('Escape');

    // A dialog: focus ring, danger fill, toast above it, taps through the toast.
    const dlg = await page.evaluate(async () => {
      const u = await import([...performance.getEntriesByType('resource')].map((e) => e.name).find((n) => n.includes('/static/js/utils.js')));
      u.showInputModal('Test name', '');
      const f = document.querySelector('.input-modal-field'); f.focus();
      await new Promise((r) => setTimeout(r, 200));
      u.showToast('A message over a dialog', true);
      await new Promise((r) => setTimeout(r, 400));
      const t = document.querySelector('#toastMsg'), c = getComputedStyle(f);
      t.style.pointerEvents = 'auto';
      const r = t.getBoundingClientRect(), at = () => document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      const top = at() === t; t.style.pointerEvents = '';
      return { border: c.borderTopColor, shadow: c.boxShadow, top, through: at() !== t };
    });
    check('VISUAL-1 a toast is on top of a dialog and lets taps through', dlg.top && dlg.through, dlg);
    check('VISUAL-4 a focused dialog field is marked', dlg.border === 'rgb(162, 230, 64)' && dlg.shadow !== 'none', dlg);
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-dialog-${vp}.png` });
    await page.click('.input-modal-cancel');
    await page.waitForTimeout(400);

    // The playlist manager.
    await go('library');
    await page.evaluate(() => [...document.querySelectorAll('#libraryTabs button')].find((b) => /Manager/.test(b.textContent))?.click());
    await page.waitForTimeout(2500);
    if (touch) {
      await target('VISUAL-3 manager: Move', '[data-plm-mode="move"]', 39, 39);
      await target('VISUAL-3 manager: play', '.plm-play', 39, 39);
      await target('VISUAL-3 manager: share', '.plm-export', 39, 39);
      await target('VISUAL-3 manager: filter', '.plm-filter', 80, 39);
    }
    const lists = await page.evaluate(() => [...document.querySelectorAll('.plm-list')].map((l) => Math.round(l.getBoundingClientRect().height)));
    check('manager lists keep their room', lists.length === 2 && Math.min(...lists) >= 150, lists);
    await page.focus('.plm-filter');
    check('VISUAL-4 the manager filter is marked', await page.evaluate(() => getComputedStyle(document.querySelector('.plm-filter')).boxShadow !== 'none'));
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-manager-${vp}.png` });

    // Rows of an owned playlist: every trailing button in its own slot (the class in-library shifts a card's heart).
    await page.evaluate(() => document.querySelector('#libraryTabs [data-lib-tab="downloaded"]').click());
    await page.locator('#libraryGrid :text("zz-audit-fixture")').first().click();
    await page.waitForSelector('#libraryTracks .song-row.in-library', { timeout: 20000 });
    await page.waitForTimeout(1000);
    const slots = await page.evaluate(() => {
      const out = { hearts: 0, bad: [] }, box = (e) => e.getBoundingClientRect();
      for (const row of document.querySelectorAll('#libraryTracks .song-row.in-library')) {
        for (const b of row.querySelectorAll('.like-btn, .card-play-btn, .card-addpl-btn')) {
          const r = box(b);
          if (!r.width) continue;
          if (b.matches('.like-btn')) out.hearts++;
          for (const e of row.children) {
            const q = box(e);
            if (e === b || e.contains(b) || !q.width || getComputedStyle(e).position === 'absolute') continue;
            if (Math.min(r.right, q.right) - Math.max(r.left, q.left) > 1 && Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 1) out.bad.push(`${b.className} over ${e.className}`);
          }
        }
      }
      return out;
    });
    check('VISUAL-3 owned rows: no button lies over its neighbour', !slots.bad.length && (phone || slots.hearts > 0), slots);
    await page.screenshot({ path: `${SHOT_DIR}/uxr3-styles-playlist-${vp}.png` });
    check('no page error', !s.errors.length, s.errors);
  } catch (e) {
    check('the run got to its end', false, String(e.message || e));
  } finally {
    await s.browser.close();
  }
}

for (const vp of want.length ? want : ['phone', 'tablet', 'desktop']) await run(vp);
process.exit(R.done() ? 0 : 1);
