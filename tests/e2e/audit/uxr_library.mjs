// UX review 2026-12-29, Library package (wave 1): one check per fixed finding.
//
//   flock /tmp/ms-browser.lock node tests/e2e/audit/uxr_library.mjs --tree [phone|tablet|desktop]
//
// Account claude_test, device e2e-uxr-library-<vp>. Every playlist here is fake: all
// /api/library/playlist* calls (the manager's transfer included) and the BPM answers
// are fulfilled by page.route, so nothing is written on the server. Spotify is faked
// as a revoked connection (409). MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath, URL as WebURL } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const A = 'zz-uxr-library-a', B = 'zz-uxr-library-b', E = 'zz-uxr-library-empty';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};

// A: 60 tracks, every fifth without BPM; the rest 60–119 on the stored (folded) scale,
// every third of those with a halved felt tempo. B: 3 tracks. E: empty.
function fake(page) {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, name: `UXR ${p} ${i}`, artist: `UXR artist ${i % 5}`, album: 'UXR', duration_ms: 200000, image: '', type: 'track' }));
  const st = { lists: { mA: mk('a', 60), mB: mk('b', 3), mE: [] }, transfers: [], removes: [] };
  const names = { mA: A, mB: B, mE: E };
  const head = (id) => ({ id, name: names[id], songCount: st.lists[id].length, duration: 600, image: '', own: true });
  const bpmOf = (t) => {
    const i = Number(t.id.slice(1));
    if (t.id.startsWith('a') && i % 5 === 0) return null;
    const bpm = 60 + (i * 7) % 60;
    return { name: t.name, artist: t.artist, bpm, tempo_feel: (i % 3 === 0 && bpm >= 96) ? bpm / 2 : null, confidence: 0.9, energy: (i % 10) / 10, feature_version: 5 };
  };
  const handler = (r) => {
    const q = r.request(); const u = new WebURL(q.url()).pathname; const m = q.method();
    if (m === 'GET' && u.endsWith('/playlists')) return r.fulfill({ json: { playlists: Object.keys(names).map(head) } });
    if (m === 'GET') { const id = Object.keys(names).find((k) => u.endsWith('/' + k)); return r.fulfill({ json: { ...head(id || 'mE'), description: '', tracks: st.lists[id || 'mE'] } }); }
    let b = {}; try { b = q.postDataJSON() || {}; } catch {}
    if (u.endsWith('/playlist-transfer')) {
      st.transfers.push(b);
      const from = st.lists[b.from_id].slice(), to = st.lists[b.to_id].slice();
      const [t] = from.splice(b.from_index, 1);
      const already = to.some((x) => x.id === t.id);
      if (!already) to.splice(b.to_index == null ? to.length : b.to_index, 0, t);
      if (b.mode === 'move') st.lists[b.from_id] = from;
      st.lists[b.to_id] = to;
      return r.fulfill({ json: { status: already ? 'already' : (b.mode === 'move' ? 'moved' : 'copied'), placed: true, removed: b.mode === 'move', from: st.lists[b.from_id], to: st.lists[b.to_id] } });
    }
    if (u.endsWith('/playlist-remove')) {
      st.removes.push(b);
      st.lists[b.playlist_id] = st.lists[b.playlist_id].filter((_, i) => i !== b.index);
      return r.fulfill({ json: { tracks: st.lists[b.playlist_id] } });
    }
    return r.fulfill({ json: { status: 'ok' } });
  };
  return (async () => {
    await page.route('**/api/library/playlist*/**', handler);
    await page.route('**/api/library/playlist*', handler);
    await page.route('**/api/bpm/playlist/**', (r) => { const id = /playlist\/(\w+)/.exec(r.request().url())[1]; return r.fulfill({ json: { tracks: (st.lists[id] || []).map(bpmOf).filter(Boolean) } }); });
    await page.route('**/api/bpm/lookup-by-name', (r) => { const b = r.request().postDataJSON(); return r.fulfill({ json: { tracks: (b.tracks || []).map((t) => bpmOf({ ...t, id: 'b1' })) } }); });
    await page.route('**/api/bpm/track**', (r) => r.fulfill({ json: { owned: false } }));
    await page.route('**/api/spotify/**', (r) => r.fulfill({ status: 409, json: { detail: 'Your Spotify connection was revoked — reconnect Spotify in Settings' } }));
    await page.route('**/api/download', (r) => r.fulfill({ status: 403, json: { detail: 'no downloads in this test' } }));
    await page.route('**/api/player/queue', (r) => (r.request().method() === 'PUT' ? r.fulfill({ json: { status: 'ok' } }) : r.continue()));
    return st;
  })();
}

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr-library-${vp}`, worktree });
  const { page } = s;
  const phone = vp === 'phone', desktop = vp === 'desktop';
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxrlib-${vp}-${n}.png` }); };
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.offsetParent !== null; }, q);
  const js = (q) => page.evaluate((x) => document.querySelector(x)?.click(), q);
  const rect = (q) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) return null; const r = e.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), h: Math.round(r.height), w: Math.round(r.width) }; }, q);
  const openList = async () => { if (!(await vis('#libraryList'))) { await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(500); } };
  const openPl = async (n) => {
    await openList();
    await page.evaluate((x) => [...document.querySelectorAll('#libraryGrid .coll-row')].find((r) => r.textContent.includes(x)).click(), n);
    await wait(1500);
  };
  const tools = async (on) => { if (await vis('#libToolsBtn') && (await vis('#libraryDetail .bpm-filter')) !== on) { await js('#libToolsBtn'); await wait(200); } };

  try {
    const st = await fake(page);
    await page.evaluate(() => localStorage.setItem('ms_plm_panes', JSON.stringify(['mA', 'mE'])));
    await goPage(page, 'library');
    await page.waitForSelector('#libraryGrid .coll-row', { timeout: 20000 });

    // ── LIBRARY-1 / SHELL-17: the tab strip ──
    const strip = await page.evaluate(() => { const s = document.querySelector('#libraryTabs'); return { cw: s.clientWidth, sw: s.scrollWidth, cls: s.className }; });
    if (strip.sw > strip.cw + 2) {
      check('LIBRARY-1 a strip wider than the screen fades at the edge with more tabs', /fade-right/.test(strip.cls) && !/fade-left/.test(strip.cls), JSON.stringify(strip));
      // A swipe must stay put: the fade class it adds must not re-reveal the active tab.
      await page.evaluate(() => { const s = document.querySelector('#libraryTabs'); s.scrollLeft = s.scrollWidth; });
      await wait(400);
      const swiped = await page.evaluate(() => { const s = document.querySelector('#libraryTabs'); return { left: s.scrollLeft, max: s.scrollWidth - s.clientWidth, cls: s.className }; });
      check('LIBRARY-1 the strip can be swiped to its end and stays there', swiped.left >= swiped.max - 2 && /fade-left/.test(swiped.cls) && !/fade-right/.test(swiped.cls), JSON.stringify(swiped));
      await page.evaluate(() => { document.querySelector('#libraryTabs').scrollLeft = 0; });
      await wait(300);
      await js('#libraryTabs [data-lib-tab="favorites"]'); await wait(700);
      const after = await page.evaluate(() => { const s = document.querySelector('#libraryTabs'), a = s.querySelector('[data-lib-tab="favorites"]'); const sr = s.getBoundingClientRect(), ar = a.getBoundingClientRect(); return { inside: ar.left >= sr.left - 1 && ar.right <= sr.right + 1, left: s.scrollLeft, cls: s.className, y: Math.round(window.scrollY) }; });
      check('LIBRARY-1 the active tab is scrolled into view, and the faded edge follows', after.inside && after.left > 0 && /fade-left/.test(after.cls), JSON.stringify(after));
      await js('#libraryTabs [data-lib-tab="downloaded"]'); await wait(700);
    } else {
      check('LIBRARY-1 a strip that fits has no fade', !/fade-/.test(strip.cls), JSON.stringify(strip));
    }
    if (!desktop) {
      const th = await rect('#libraryTabs .sp-tab');
      check('LIBRARY-1 the Library tabs are 40 px to a finger', th && th.h >= 40, JSON.stringify(th));
    }
    await shot('list');

    // ── LIBRARY-2 / 12 / 3 / 4 / 7: an open playlist ──
    await page.evaluate(() => document.body.classList.add('player-active'));
    await openPl(A);
    await page.waitForSelector('#libraryTracks .song-row .energy-badge', { state: 'attached', timeout: 15000 }).catch(() => {});
    await wait(300);
    const first = await page.evaluate(() => {
      const row = document.querySelector('#libraryTracks .song-row');
      const bar = document.querySelector('#playerBar');
      const nav = document.querySelector('.bottom-nav');
      const lim = Math.min(innerHeight, ...[bar, nav].filter((x) => x && x.offsetParent !== null && getComputedStyle(x).display !== 'none').map((x) => x.getBoundingClientRect().top), innerHeight - (parseFloat(getComputedStyle(document.body).getPropertyValue('--player-height')) || 0));
      return { rowBottom: Math.round(row.getBoundingClientRect().bottom), limit: Math.round(lim) };
    });
    check('LIBRARY-2 the first track row is on the first screen above the player bar', first.rowBottom <= first.limit, JSON.stringify(first));
    if (!desktop) check('LIBRARY-2 the tools are folded behind Filter & order', await vis('#libToolsBtn') && !(await vis('#libraryDetail .bpm-filter')));
    if (vp === 'tablet') check('LIBRARY-2 bulk select stays on the tablet', await vis('#libraryDetail .lib-select-all'));
    if (!desktop) {
      const cap = await page.evaluate(() => { const e = document.querySelector('#libraryDetail .pes-short'); return e && e.offsetParent !== null ? e.textContent : null; });
      check('LIBRARY-12 the folded bars carry a caption', /^Energy ~\d\/5 · \d+(–\d+)? BPM$/.test(cap || ''), String(cap));
      await tools(true);
      const capOpen = await page.evaluate(() => ({ short: document.querySelector('#libraryDetail .pes-short')?.offsetParent !== null, full: document.querySelector('#libraryDetail .pes-energy')?.offsetParent !== null }));
      check('LIBRARY-12 open tools show the full numbers instead', !capOpen.short && capOpen.full, JSON.stringify(capOpen));
    } else {
      check('LIBRARY-12 desktop shows the full summary, no short caption', await vis('#libraryDetail .pes-energy') && !(await vis('#libraryDetail .pes-short')));
    }
    await shot('detail');

    const presets = await page.evaluate(() => [...document.querySelectorAll('#libraryDetail .bpm-preset[data-min]')].map((b) => ({ t: b.textContent.trim(), p: b.getAttribute('aria-pressed') })));
    check('LIBRARY-3 presets are on the shown scale', presets.map((x) => x.t).join('|') === 'All|Slow <75|Mid 75–95|Fast 95+', JSON.stringify(presets));
    check('LIBRARY-4 presets carry aria-pressed', presets[0].p === 'true' && presets.slice(1).every((x) => x.p === 'false'));
    const shownRows = () => page.evaluate(() => [...document.querySelectorAll('#libraryTracks .song-row')].filter((r) => r.offsetParent).length);
    await js('#libraryDetail .bpm-preset[data-min="95"]'); await wait(200);
    const fast = { rows: await shownRows(), pressed: await page.evaluate(() => document.querySelector('#libraryDetail .bpm-preset[data-min="95"]').getAttribute('aria-pressed')), cov: await page.evaluate(() => document.querySelector('#bpmCoverage').textContent) };
    const badges = await page.evaluate(() => [...document.querySelectorAll('#libraryTracks .song-row')].filter((r) => r.offsetParent).map((r) => Number((r.querySelector('.bpm-badge')?.textContent || '').replace(/\D/g, ''))));
    check('LIBRARY-3 Fast finds the fast tracks, and only badges ≥ 95', fast.rows > 0 && badges.every((b) => !b || b >= 95) && fast.pressed === 'true', JSON.stringify({ ...fast, badges: badges.slice(0, 6) }));
    await js('#libraryDetail .bpm-preset[data-max="999"]'); await wait(200);
    const lc = await page.evaluate(() => { const l = document.querySelector('#libraryDetail .bpm-lowconf-label'); return { t: l.textContent.trim(), accent: getComputedStyle(l.querySelector('input')).accentColor, cov: document.querySelector('#bpmCoverage').textContent }; });
    check('LIBRARY-4 the checkbox says what it does, in the accent colour', lc.t === 'Include uncertain BPM' && lc.accent !== 'auto', JSON.stringify(lc));
    check('LIBRARY-4 the coverage reads "BPM for N of M tracks"', /^BPM for \d+ of 60 tracks/.test(lc.cov), lc.cov);
    await js('#libraryDetail .es-btn[data-mode="asc"]'); await wait(300);
    const live = await page.evaluate(() => document.querySelector('#libraryDetail .es-live')?.textContent || '');
    check('LIBRARY-7 an order change is announced', /calm first/.test(live), live);
    await js('#libraryDetail .es-btn[data-mode="playlist"]'); await wait(200);

    // ── LIBRARY-6: the bulk bar stays in reach (bulk select is not on phones) ──
    if (!phone) {
      await page.evaluate(() => { const rows = [...document.querySelectorAll('#libraryTracks .song-row')]; rows[rows.length - 1].scrollIntoView({ block: 'center' }); });
      await wait(300);
      await page.evaluate(() => { const rows = [...document.querySelectorAll('#libraryTracks .song-row')]; rows[rows.length - 1].querySelector('.lib-bulk-cb').click(); });
      await wait(300);
      const bar = await page.evaluate(() => { const b = document.querySelector('#libBulkActions'); const r = b.getBoundingClientRect(); return { pos: getComputedStyle(b).position, shown: b.offsetParent !== null, bottom: Math.round(r.bottom), top: Math.round(r.top), limit: Math.round(innerHeight - (parseFloat(getComputedStyle(document.body).getPropertyValue('--player-height')) || 0)), text: b.textContent.replace(/\s+/g, ' ').trim() }; });
      check('LIBRARY-6 a selection far down keeps its actions on screen above the player bar', bar.shown && bar.pos === 'sticky' && bar.top >= 0 && bar.bottom <= bar.limit && /1 selected/.test(bar.text), JSON.stringify(bar));
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(() => { const t = document.querySelector('#libBulkToggle'); t.click(); if (t.checked || t.indeterminate) t.click(); });
      await wait(200);
      await shot('bulk');
    }

    // ── LIBRARY-8: an empty playlist ──
    await openPl(E);
    const empty = await page.evaluate(() => ({ tools: ['.bpm-filter', '.energy-sort', '.lib-tools-btn', '.lib-select-all'].map((q) => document.querySelector('#libraryDetail ' + q)).filter((e) => e && e.offsetParent !== null).length, tile: document.querySelector('#libraryDetail .hero-img-empty')?.offsetParent !== null, img: document.querySelector('#libDetailImg')?.offsetParent !== null, text: document.querySelector('#libraryTracks .empty-state')?.textContent.trim() }));
    check('LIBRARY-8 an empty playlist hides its tools and shows the ♫ tile', empty.tools === 0 && empty.tile && !empty.img && /^This playlist is empty/.test(empty.text), JSON.stringify(empty));
    await shot('empty');

    // ── LIBRARY-13 / 14: the manager ──
    await openList();
    await js('#libraryTabs [data-lib-tab="manager"]');
    await page.waitForSelector('#pagePlManager .plm-pane[data-pane="0"] .plm-row', { timeout: 15000 });
    await wait(500);
    const lab = await page.evaluate(() => { const l = document.querySelector('#pagePlManager .plm-mode-label'), g = document.querySelector('#pagePlManager .plm-mode'); return { label: l && l.offsetParent !== null ? l.textContent : null, by: g.getAttribute('aria-labelledby'), phoneHint: document.querySelector('#pagePlManager .plm-hint-phone')?.offsetParent !== null }; });
    if (phone) check('LIBRARY-13 the phone keeps its own hint line', lab.phoneHint && lab.by === 'plmModeLabel', JSON.stringify(lab));
    else check('LIBRARY-13 Move/Copy are labelled on wide screens', lab.label === 'Dropping into the other list:' && lab.by === 'plmModeLabel', JSON.stringify(lab));
    if (vp === 'tablet') {
      const chip = await rect('#pagePlManager [data-plm-mode="copy"]');
      check('LIBRARY-13 the chips are 40 px on a touch tablet', chip && chip.h >= 40, JSON.stringify(chip));
    }
    const exp = await page.evaluate(() => [0, 1].map((i) => document.querySelector(`#pagePlManager .plm-pane[data-pane="${i}"] .plm-export`).getAttribute('aria-disabled')));
    check('LIBRARY-14 ↗ is disabled on the empty pane only', exp[0] === 'false' && exp[1] === 'true', JSON.stringify(exp));
    await js('#pagePlManager .plm-pane[data-pane="0"] .plm-export'); await wait(800);
    const dlg = await page.evaluate(() => { const m = document.querySelector('.plexport-modal'); if (!m) return null; const a = m.querySelector('a[href*="tunemymusic"]'); return { link: a && a.target === '_blank' && /noopener/.test(a.rel), copy: m.querySelector('.plexport-copy')?.textContent, csv: m.querySelector('.plexport-csv')?.textContent || '' }; });
    check('LIBRARY-14 tunemymusic.com is a link and each action names its import source', !!dlg && dlg.link && /Free text/.test(dlg.copy) && (!dlg.csv || /Upload file/.test(dlg.csv)), JSON.stringify(dlg));
    await shot('export');
    await page.keyboard.press('Escape'); await wait(400);

    // Move a row into the other pane through the row menu, then Undo.
    const before = await page.evaluate(() => [...document.querySelectorAll('#pagePlManager .plm-pane[data-pane="0"] .plm-row')].slice(0, 3).map((r) => r.dataset.id));
    await page.evaluate(() => { const r = document.querySelector('#pagePlManager .plm-pane[data-pane="0"] .plm-row[data-idx="1"]'); const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 40, clientY: b.top + 10 })); });
    await wait(400);
    const moved = await page.evaluate((n) => { const it = [...document.querySelectorAll('.ctx-menu .ctx-menu-item')].find((x) => x.textContent.includes(`Move to ${n}`)); if (it) it.click(); return !!it; }, E);
    await wait(1200);
    const toast = await page.evaluate(() => document.querySelector('#toastMsg')?.textContent || '');
    check('LIBRARY-13 a move into the other playlist says so and offers Undo', moved && /Moved to/.test(toast) && /Undo/.test(toast) && st.transfers.length === 1, JSON.stringify({ moved, toast, n: st.transfers.length }));
    await page.evaluate(() => [...document.querySelectorAll('#toastMsg button')].find((b) => /Undo/.test(b.textContent))?.click());
    await wait(1500);
    const back = st.transfers[1] || {};
    const now = await page.evaluate(() => [...document.querySelectorAll('#pagePlManager .plm-pane[data-pane="0"] .plm-row')].slice(0, 3).map((r) => r.dataset.id));
    check('LIBRARY-13 Undo moves it back by (index, song id) to its old place', back.from_id === 'mE' && back.to_id === 'mA' && back.song_id === before[1] && back.from_index === 0 && back.to_index === 1 && back.mode === 'move' && JSON.stringify(now) === JSON.stringify(before), JSON.stringify({ back, before, now }));
    await shot('undo');

    // ── LIBRARY-5: a revoked Spotify connection ──
    await page.evaluate(async () => {
      const src = (re) => performance.getEntriesByType('resource').map((e) => e.name).find((n) => re.test(n));
      const { store } = await import(src(/js\/store\.js/));
      store.spCache = {};
      (await import(src(/js\/spotify\.js/))).loadPlaylists();
    });
    await wait(1200);
    const sp = await page.evaluate(() => { const e = document.querySelector('#playlistsGrid .empty-state'); return e && { text: e.textContent.replace(/\s+/g, ' ').trim(), btn: [...e.querySelectorAll('button')].map((b) => b.textContent).join() }; });
    check('LIBRARY-5 a revoked connection says so and points to Settings, not Try again', !!sp && /revoked/.test(sp.text) && sp.btn === 'Import playlist,Open Settings', JSON.stringify(sp));
    if (worktree) console.log('SKIP  LIBRARY-5 server side (409 for invalid_grant) — the tree runs against the production backend; covered by tests/test_spotify_revoked.py');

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
