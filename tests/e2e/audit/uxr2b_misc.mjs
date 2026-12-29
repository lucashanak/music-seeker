// UX review 2026-12-29, wave 2B misc: DJ desk rows on phones (DJMIX-16), the desk's tab
// panels (DJMIX-3), Clear History only while there is history (SHELL-6).
//
//   node tests/e2e/audit/uxr2b_misc.mjs [--tree[=/path]] [phone desktop tablet]
//
// Account claude_test. Plays zz-audit-fixture's tracks (read only); the queue save and
// /api/jobs are faked, so nothing is written on the server.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, makeReport, SHOT_DIR } from './helpers.mjs';

const HERE_TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const treeArg = process.argv.find((a) => a.startsWith('--tree'));
const TREE = treeArg ? (treeArg.includes('=') ? treeArg.slice(7) : HERE_TREE) : null;
const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const R = makeReport('uxr2b_misc');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

/** The chips of a row: which ones are cut off by the row or by the chips' own line. */
const chipView = (page, sel) => page.evaluate((sel) => {
  const row = document.querySelector(sel), line = row?.querySelector('.dd-row-tags');
  if (!line) return null;
  const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
  const chips = [...line.querySelectorAll('.dd-chip')];
  // Hit-testing also sees clipping by any ancestor (.dd-row-sub hides its overflow).
  const hit = (c) => { const r = c.getBoundingClientRect(); return document.elementFromPoint(r.right - 3, (r.top + r.bottom) / 2) === c; };
  row.scrollIntoView({ block: 'center' });
  const cut = chips.filter((c) => { const r = c.getBoundingClientRect(); return !hit(c) || !inside(r, line.getBoundingClientRect()) || !inside(r, row.getBoundingClientRect()); });
  return { h: row.getBoundingClientRect().height, texts: chips.map((c) => c.textContent), cut: cut.map((c) => c.textContent) };
}, sel);

/** What is really visible in one row of the shown list. */
const rowView = (page, sel) => page.evaluate((sel) => {
  const row = document.querySelector(sel);
  if (!row) return null;
  const vis = (e) => !!e && e.offsetParent !== null && e.getBoundingClientRect().width > 0;
  const h = row.getBoundingClientRect().height;
  return {
    h, open: row.classList.contains('dd-row-open'),
    acts: [...row.querySelectorAll('[data-act]')].filter(vis).map((b) => b.dataset.act).sort().join(),
    small: [...row.querySelectorAll('[data-act]')].filter(vis).filter((b) => { const r = b.getBoundingClientRect(); return r.width < 40 || r.height < 40; }).map((b) => b.dataset.act),
    title: Math.round(row.querySelector('.dd-row-main').getBoundingClientRect().width),
    key: vis(row.querySelector('.dd-row-key')) && row.querySelector('.dd-row-key').textContent,
    energy: vis(row.querySelector('.energy-badge')), pos: vis(row.querySelector('.dd-row-pos')),
    right: row.getBoundingClientRect().right <= innerWidth && [...row.querySelectorAll('*')].every((e) => !vis(e) || e.getBoundingClientRect().right <= innerWidth + 1),
  };
}, sel);

async function run(vp) {
  const check = (id, ok, d) => R.check(id, vp, ok, d === undefined ? undefined : JSON.stringify(d));
  const s = await open({ viewport: vp, device: `uxr2b-misc-${vp}`, worktree: TREE });
  const { page, context } = s;
  const phone = vp === 'phone';
  const press = (sel) => (s.viewport.hasTouch ? page.tap(sel) : page.click(sel));
  let jobs = [], deleted = 0;
  try {
    await context.route('**/api/player/queue**', (r) => (r.request().method() === 'GET' ? r.continue() : json(r, { ok: true })));
    await context.route('**/api/player/recommendations**', (r) => json(r, { recommendations: [], tracks: [] }));
    await context.route(/\/api\/jobs(\?.*)?$/, (r) => {
      if (r.request().method() === 'DELETE') { deleted++; jobs = jobs.filter((j) => j.status === 'running'); return json(r, { ok: true }); }
      return json(r, { jobs });
    });
    await page.evaluate(() => { for (const [k, v] of Object.entries({ ms_player_engine: 'dj', ms_dj_smart_queue: 'off', ms_cue_mode: 'split', ms_desk_outside: '0' })) localStorage.setItem(k, v); });
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(2500);

    // ── SHELL-6 ──
    const shown = async (list) => { jobs = list; await page.evaluate(async () => { await window.__dl.refreshJobs(); }); return page.isVisible('#clearHistory'); };
    await page.evaluate(async () => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      window.__imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      window.__dl = await window.__imp('downloads');
      window.__dl.openPanel();
    });
    await page.waitForTimeout(500);
    const job = (id, status) => ({ id, status, title: `Job ${id}`, type: 'track', progress: 0, created_at: Date.now() / 1000 });
    check('SHELL-6 hidden on an empty list', !(await shown([])));
    check('SHELL-6 hidden while only a running job exists', !(await shown([job('a', 'running')])));
    check('SHELL-6 shown with a finished job', await shown([job('a', 'running'), job('b', 'failed')]));
    await press('#clearHistory');
    await page.waitForTimeout(800);
    check('SHELL-6 hidden again after clearing', deleted === 1 && !(await page.isVisible('#clearHistory')), { deleted });
    await page.evaluate(() => window.__dl.closePanel());
    await page.waitForTimeout(500);

    // ── the desk ──
    const n = await page.evaluate(async () => {
      const { apiJson } = await window.__imp('api');
      const { store } = await window.__imp('store');
      const eng = await (await window.__imp('player_active')).getPlayerModule();
      const queue = await window.__imp('queue'), bpm = await window.__imp('bpm');
      const all = await apiJson('/api/library/playlists');
      const fx = (all.playlists || all).find((p) => p.name === 'zz-audit-fixture');
      const pl = await apiJson(`/api/library/playlist/${fx.id}`);
      const t = pl.tracks.map((x) => ({ ...x, type: 'track' }));
      window.__m = { store, eng };
      store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
      store.playlistMode = null; store.playerQueue = t; store.playerIndex = 0;
      queue.resetShuffleOrder();
      await Promise.all(t.map((x) => bpm.fetchTrackBpm(x.name, x.artist).catch(() => null)));
      eng.loadAndPlay();
      return t.length;
    });
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => !a.paused && a.currentTime > 0.3), null, { timeout: 40000 });
    await page.evaluate(async () => (await window.__imp('djdesk')).openDesk());
    await page.waitForSelector('#ddQueue .dd-row [data-act="next"]', { timeout: 15000 });
    await page.waitForTimeout(1200);
    const R1 = '#ddQueue .dd-row[data-qi="1"]', R2 = '#ddQueue .dd-row[data-qi="2"]';
    const r = await rowView(page, R1);
    if (phone) {
      check('DJMIX-16 one line: Next, headphones, ⋯', r.acts === 'cue,more,next' && r.h <= 74, r);
      check('DJMIX-16 key and energy are visible', !!r.key && r.energy, r);
      check('DJMIX-16 40 px buttons, readable title, inside the screen', !r.small.length && r.title >= 90 && r.right, r);
      await page.locator(R1).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, 'uxr2b_misc-phone-rows.png') });
      await press(`${R1} [data-act="more"]`);
      let o = await rowView(page, R1);
      check('DJMIX-16 ⋯ shows Load', o.open && o.acts === 'cue,load,more,next' && o.right, o);
      await page.screenshot({ path: path.join(SHOT_DIR, 'uxr2b_misc-phone-open.png') });
      await press(`${R2} [data-act="more"]`);
      check('DJMIX-16 one row open at a time', !(await rowView(page, R1)).open && (await rowView(page, R2)).open);
      await press(`${R2} [data-act="load"]`);
      const name = await page.locator(`${R2} .dd-row-name`).textContent();
      const got = await page.waitForFunction((nm) => { const i = window.__m.eng.deskInfo(); return i.loan && i.items[i.loan]?.name === nm; }, name, { timeout: 30000 }).then(() => true, () => false);
      check('DJMIX-16 Load from ⋯ loads the deck and closes the row', got && !(await rowView(page, R2)).open, { name });
      await press(`${R1} [data-act="next"]`);
      check('DJMIX-16 Next works in one tap', await page.waitForFunction(() => { const i = window.__m.eng.deskInfo(); return (i.deskNext ?? i.next) === 1; }, null, { timeout: 5000 }).then(() => true, () => false));
      // A long artist name must not push the chips out (review of wave 2B).
      const longArtist = (sel) => page.evaluate((q) => { const el = document.querySelector(q); if (el) el.firstChild.textContent = 'An Artist With A Very Long Name Indeed & Friends '; }, `${sel} .dd-row-sub`);
      await longArtist(R1);
      let c = await chipView(page, R1);
      check('DJMIX-16 NEXT is readable next to a long artist name', !!c && c.texts.includes('NEXT') && !c.cut.length, c);
      await press('#ddTabs [data-tab="suggest"]');
      const S1 = '#ddSuggest .dd-row';
      await page.waitForSelector(S1, { timeout: 8000 }).catch(() => {});
      await longArtist(S1);
      c = await chipView(page, S1);
      check('DJMIX-16 every reason of a suggestion is readable', !!c && c.texts.some((t) => /BPM/.test(t)) && !c.cut.length && c.h <= 74, c);
      await page.screenshot({ path: path.join(SHOT_DIR, 'uxr2b_misc-phone-suggest.png') });
      await press('#ddTabs [data-tab="queue"]');
      await press('#ddMode button[data-v="manual"]');
      await page.waitForTimeout(800);
      o = await rowView(page, R1);
      check('DJMIX-16 Manual: Load is the action, on one line', o.acts === 'cue,load,more' && o.h <= 74, o);
      await press('#ddMode button[data-v="auto"]');
      await page.setViewportSize({ width: 360, height: 740 });
      await page.waitForTimeout(500);
      o = await rowView(page, R1);
      check('DJMIX-16 360 px: one line, title readable', o.h <= 74 && o.title >= 80 && o.right && !!o.key && o.energy, o);
      await page.setViewportSize({ width: 390, height: 844 });
    } else {
      check('DJMIX-16 wider than a phone: all buttons, no ⋯', r.acts === 'cue,load,next' && r.pos && r.right, r);
    }

    // ── DJMIX-3 ──
    const bad = [];
    for (const t of ['suggest', 'playlists', 'library', 'search', 'played', 'queue']) {
      await press(`#ddTabs [data-tab="${t}"]`);
      await page.waitForTimeout(250);
      const v = await page.evaluate((t) => {
        const tab = document.querySelector(`#ddTabs [data-tab="${t}"]`), p = document.getElementById(tab.getAttribute('aria-controls'));
        const vis = [...document.querySelectorAll('#ddBrowser [role="tabpanel"]')].filter((e) => e.offsetParent !== null);
        return tab.getAttribute('aria-selected') === 'true' && vis.length === 1 && vis[0] === p && p.getAttribute('aria-labelledby') === tab.id
          && [...p.querySelectorAll('.dd-row')].every((x) => x.closest('[role="list"]'));
      }, t);
      if (!v) bad.push(t);
    }
    check('DJMIX-3 each tab controls the one visible panel, named by it', !bad.length, { bad, n });
    check('no page errors', !s.errors.length, s.errors.slice(0, 3));
  } catch (e) {
    check('scenario ran', false, String(e.message).split('\n')[0]);
  } finally {
    await page.evaluate(() => document.querySelectorAll('audio').forEach((a) => a.pause())).catch(() => {});
    await s.browser.close();
  }
}

for (const vp of (want.length ? want : ['phone', 'desktop', 'tablet'])) await run(vp);
process.exit(R.done() ? 0 : 1);
