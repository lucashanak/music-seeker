// A Spotify link pasted into the full player's search opens as a list to add from.
//   node tests/e2e/audit/fp_import.mjs [--tree]      (one real, short playlist; nothing is downloaded or saved)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, makeReport } from './helpers.mjs';

const tree = process.argv.includes('--tree') ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..') : null;
const LINK = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=e2e';
const R = makeReport('fp_import');
for (const [name, vp] of Object.entries({ monitor: { width: 1920, height: 1200 }, tablet: { width: 1024, height: 768, hasTouch: true } })) {
  const s = await open({ viewport: vp, device: 'fp-import', worktree: tree });
  const { page } = s, check = (id, ok, d = '') => R.check(id, name, !!ok, typeof d === 'string' ? d : JSON.stringify(d));
  const writes = [];
  page.on('request', (r) => { if (r.method() !== 'GET' && /download|playlist|import/.test(r.url())) writes.push(new URL(r.url()).pathname); });
  try {
    await page.waitForFunction(() => document.querySelector('#playerBar')?.offsetHeight > 0, null, { timeout: 15000 });
    await page.click('#playerImg');
    await page.waitForTimeout(900);
    await page.click('#fppTabSearch');
    await page.fill('#fppInput', LINK);
    await page.waitForFunction(() => document.querySelectorAll('#fppSearchList .fpp-row').length > 10, null, { timeout: 15000 });
    const g = await page.evaluate(() => { const r = [...document.querySelectorAll('#fppSearchList .fpp-row')], b = document.querySelector('#fppSearch').getBoundingClientRect();
      return { sub: document.querySelector('#fppSearchSub').textContent, input: document.querySelector('#fppInput').value, first: r[0].textContent, len: r.filter((x) => /\d:\d\d/.test(x.textContent)).length,
        rows: r.length, over: r.filter((x) => x.getBoundingClientRect().right > b.right + 1).length }; });
    check('opens', /50 tracks/.test(g.sub) && !g.input && !g.over, g);
    check('lengths', g.len === g.rows, `${g.len}/${g.rows}`);
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/import-${name}.png` });
    await page.click('#fppTabLibrary');
    await page.waitForFunction(() => /Top Hits/.test(document.querySelector('#fppLibraryList').textContent), null, { timeout: 8000 }).catch(() => {});
    check('listed-in-library', await page.evaluate(() => /Top Hits/.test(document.querySelector('#fppLibraryList').textContent)));
    check('only-the-import-was-asked', writes.every((w) => /import\/playlist|bpm/.test(w)), writes);
    check('no-page-errors', !s.errors?.length, s.errors || '');
  } catch (e) { check('ran', false, e.message.slice(0, 200)); }
  await s.browser.close();
}
process.exit(R.done() ? 0 : 1);
