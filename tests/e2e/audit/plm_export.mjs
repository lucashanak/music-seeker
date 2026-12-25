// Přejímka: Manager ukazuje u skladeb tempo a energii; playlist jde vyexportovat
// pro někoho na Spotify (CSV / text), z Manageru i z menu playlistu v Knihovně.
//
//   node tests/e2e/audit/plm_export.mjs            # produkce, tři rozlišení
//   node tests/e2e/audit/plm_export.mjs --tree     # stránka ze stromu (backend produkce)
//   MS_VIEWPORTS=phone node tests/e2e/audit/plm_export.mjs
//
// Účet claude_test; jen ČTE fixturu zz-audit-fixture, nic nezapisuje.
import { open } from './helpers.mjs';
import fs from 'node:fs';

const args = new Set(process.argv.slice(2));
const worktree = args.has('--tree') ? process.cwd() : null;
const vps = (process.env.MS_VIEWPORTS || 'phone,tablet,desktop').split(',');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
  return !!ok;
};

const api = (page, path) => page.evaluate(async (path) => {
  const r = await fetch(path, { headers: { Authorization: 'Bearer ' + localStorage.getItem('ms_token') } });
  return { status: r.status, body: await r.json().catch(() => null) };
}, path);

const norm = (s) => (s || '').toLowerCase().trim();

async function run(vpName) {
  const { browser, context, page, errors } = await open({ viewport: vpName, device: `plmx-${vpName}`, worktree });
  const tag = (s) => `[${vpName}] ${s}`;
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    const pls = (await api(page, '/api/library/playlists')).body.playlists;
    const fix = pls.find(p => p.name === 'zz-audit-fixture');
    if (!fix) throw new Error('fixtura zz-audit-fixture chybí');
    const pl = (await api(page, `/api/library/playlist/${fix.id}`)).body;
    const bpm = (await api(page, `/api/bpm/playlist/${fix.id}`)).body || {};
    const known = new Set((bpm.tracks || []).filter(t => t.bpm).map(t => `${norm(t.artist)}::${norm(t.name)}`));
    const withBpm = pl.tracks.filter(t => known.has(`${norm(t.artist)}::${norm(t.name)}`)).length;

    // The server half: every track carries an isrc field (empty or a real code).
    check(tag('server: playlist tracks carry an isrc field'),
      pl.tracks.length > 0 && pl.tracks.every(t => 'isrc' in t && (t.isrc === '' || /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(t.isrc))),
      pl.tracks.map(t => JSON.stringify(t.isrc)).join(','));

    // ── Manager: tempo + energy on the rows ──
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.bnav-btn[data-page="library"], .nav-btn[data-page="library"]')].find(x => x.offsetParent !== null);
      b.click();
    });
    await page.waitForTimeout(1500);
    await page.click('#libraryTabs .sp-tab[data-lib-tab="manager"]');
    await page.waitForSelector('#plmPanes .plm-pane[data-pane="0"] .plm-select', { timeout: 15000 });
    await page.selectOption('#plmPanes .plm-pane[data-pane="0"] .plm-select', String(fix.id));
    await page.waitForFunction((n) => document.querySelectorAll('#plmPanes .plm-pane[data-pane="0"] .plm-row').length === n,
      pl.tracks.length, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('#plmPanes .plm-pane[data-pane="0"] .plm-meta .bpm-badge'), null, { timeout: 10000 }).catch(() => {});
    const rows = await page.$$eval('#plmPanes .plm-pane[data-pane="0"] .plm-row', rs => rs.map(r => {
      const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
      const b = r.querySelector('.plm-meta .bpm-badge'), e = r.querySelector('.plm-meta .energy-badge');
      return { bpm: vis(b) ? b.textContent : null, energy: vis(e) ? e.dataset.level : null,
        dur: vis(r.querySelector('.plm-dur')), overflow: r.scrollWidth > r.clientWidth + 1 };
    }));
    const shown = rows.filter(r => r.bpm && /^\d+ BPM$/.test(r.bpm)).length;
    check(tag('manager rows show BPM where the cache has it'), withBpm > 0 && shown === withBpm,
      `shown=${shown} cache=${withBpm} rows=${rows.length}`);
    check(tag('manager rows show the energy meter'), rows.filter(r => r.energy).length >= 1,
      rows.map(r => r.energy).join(','));
    check(tag('rows do not overflow'), rows.every(r => !r.overflow));
    if (vpName === 'phone') check(tag('phone: tempo takes the duration\'s place'), rows.filter(r => r.bpm).every(r => !r.dur));

    // ── Export from the manager ──
    await page.click('#plmPanes .plm-pane[data-pane="0"] .plm-export');
    await page.waitForSelector('.plexport-modal', { timeout: 10000 });
    const stats = await page.textContent('.plexport-stats');
    check(tag('export dialog counts the tracks'), new RegExp(`\\b${pl.tracks.length} track`).test(stats), stats.trim());
    await page.click('.plexport-copy');
    await page.waitForTimeout(400);
    const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(e => 'ERR ' + e.message);
    const toastOnTop = await page.evaluate(() => {
      const t = document.getElementById('toastMsg');
      if (!t || !t.getClientRects().length) return 'no toast';
      const r = t.getBoundingClientRect();
      t.style.pointerEvents = 'auto';   // a toast lets taps through; the question here is only what is painted on top
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      t.style.pointerEvents = '';
      return t.contains(hit) ? 'ok' : (hit && hit.className) || 'nothing';
    });
    check(tag('the "copied" toast shows above the dialog'), toastOnTop === 'ok', toastOnTop);
    const expectLines = pl.tracks.map(t => `${t.artist} - ${t.name}`);
    check(tag('copied list = "Artist - Title" per track, in order'),
      JSON.stringify(clip.trim().split('\n')) === JSON.stringify(expectLines), clip.slice(0, 120));
    if (vpName !== 'phone') {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('.plexport-csv')]);
      const text = fs.readFileSync(await dl.path(), 'utf8');
      const lines = text.split('\r\n').filter(Boolean);
      check(tag('CSV download: header + one row per track'),
        lines[0] === 'Track name,Artist name,Album,ISRC,Duration' && lines.length === pl.tracks.length + 1
        && dl.suggestedFilename() === 'zz-audit-fixture.csv', `${dl.suggestedFilename()} lines=${lines.length}`);
    }
    // Back closes the dialog (it is a history layer) and leaves the manager open.
    await page.goBack();
    await page.waitForTimeout(500);
    check(tag('Back closes the export dialog, manager stays'),
      !(await page.$('.plexport-modal')) && await page.evaluate(() => !!document.querySelector('#plmPanes')?.offsetParent));

    // ── Export from the playlist menu in Library ──
    await page.click('#libraryTabs .sp-tab[data-lib-tab="downloaded"]');
    await page.waitForTimeout(1200);
    await page.waitForFunction(() => document.querySelector('#libraryGrid .coll-row'), null, { timeout: 15000 }).catch(() => {});
    const opened = await page.evaluate((n) => {
      const row = [...document.querySelectorAll('#libraryGrid .coll-row')].find(r => r.querySelector('.coll-title')?.textContent === n);
      if (!row) return false;
      row.click();
      return true;
    }, fix.name);
    if (opened) {
      await page.waitForSelector('#libHeroActions .kebab-hero', { timeout: 15000 });
      await page.click('#libHeroActions .kebab-hero');
      await page.waitForTimeout(400);
      const item = page.locator('text=Share for Spotify…').first();
      await item.click();
      await page.waitForSelector('.plexport-modal', { timeout: 10000 });
      const s2 = await page.textContent('.plexport-stats');
      check(tag('Library playlist menu → Share for Spotify opens the dialog'), new RegExp(`\\b${pl.tracks.length} track`).test(s2), s2.trim());
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      check(tag('Escape closes it'), !(await page.$('.plexport-modal')));
    } else {
      check(tag('Library: fixture card found'), false);
    }
    check(tag('no page errors'), errors.length === 0, errors.join(' | '));
  } catch (e) {
    check(tag('run'), false, e.message);
  } finally {
    await browser.close();
  }
}

for (const vp of vps) await run(vp);
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
