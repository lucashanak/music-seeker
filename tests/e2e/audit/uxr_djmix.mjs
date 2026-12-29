// UX review 2026-12-29, package djmix: the DJ desk (DJMIX-1, 3, 4, 5, 6, 7, 9, 10), Library >
// Mixes (DJMIX-12, 13, 14) and the clip editor (DJMIX-15). One check per finding and viewport.
//
//   node tests/e2e/audit/uxr_djmix.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device e2e-uxr-djmix-<vp>. The desk plays four owned library tracks from
// the server's BPM cache (local files only: no YouTube lookup); recommendations and radio are
// answered empty, so nothing joins the queue by itself. Headphone output is off (ms_cue_mode).
// The Mixes and clip-editor checks answer every /api/mixes, /api/clips request here and swallow
// every write: nothing is downloaded, followed or saved.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage, URL as BASE, USER, PASS } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
};

// ── four owned, analysed tracks with a library file ──
async function api(p, body, tok) {
  const h = { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json' };
  if (tok) h.Authorization = 'Bearer ' + tok;
  const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const tok = (await api('/api/auth/login', { username: USER, password: PASS })).token;
let lib = await api('/api/bpm/cache', null, tok);
lib = (Array.isArray(lib) ? lib : Object.values(lib.tracks || lib))
  .filter((t) => t && t.name && t.artist && t.bpm && !/[&<>"']/.test(t.name + t.artist));
const TRACKS = [];
for (const t of lib) {
  if (TRACKS.length >= 4) break;
  if (TRACKS.some((x) => x.artist === t.artist)) continue;
  const src = await api(`/api/player/resolve-source?${new URLSearchParams({ name: t.name, artist: t.artist })}`, null, tok).catch(() => ({}));
  if (src.source === 'local') TRACKS.push({ name: t.name, artist: t.artist, type: 'track' });
}
if (TRACKS.length < 4) throw new Error(`only ${TRACKS.length} local tracks found`);
console.log(`# ${worktree ? 'working tree ' + worktree : 'DEPLOYED'} · tracks: ${TRACKS.map((t) => t.name).join(' | ')}`);

const mix = (n, o = {}) => ({ source: 'mixcloud', source_label: 'Mixcloud', url: `https://www.mixcloud.com/dj/uxr-${n}/`,
  title: `UXR set ${n}`, uploader: 'UXR DJ', uploader_id: 'uxrdj', uploader_url: 'https://www.mixcloud.com/dj/',
  duration: 3600, kbps: 192, quality_label: 'AAC 192', quality_known: true, thumbnail: '', in_library: false, also: [], date: '2026-12-01', relevance: n, ...o });
const LIB_MIX = { title: 'UXR library set', artist: 'UXR DJ', dj: 'UXR DJ', file: 'UXR library set.m4a', quality: 'AAC 160', size: 7e7, duration: 3600, thumbnail: '', url: 'https://www.mixcloud.com/dj/uxr-lib/' };
const FOLLOW = { source: 'mixcloud', user_id: 'uxrdj', name: 'UXR DJ', image: '', url: 'https://www.mixcloud.com/dj/', auto_download: false, min_kbps: 128, min_minutes: 20 };

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr-djmix-${vp}`, worktree });
  const { page, context } = s;
  page.setDefaultTimeout(8000);
  const touch = vp !== 'desktop';
  const phone = vp === 'phone';
  const wait = (ms) => page.waitForTimeout(ms);
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, String(e.message || e).split('\n')[0]); } };
  const click = (q) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) throw new Error(`missing ${x}`); e.click(); }, q);
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'; }, q);
  const box = (q) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: Math.round(r.width), h: Math.round(r.height), b: r.bottom, vh: innerHeight }; }, q);
  const minH = (q) => page.evaluate((x) => { const hs = [...document.querySelectorAll(x)].filter((e) => e.getClientRects().length).map((e) => Math.round(e.getBoundingClientRect().height)); return hs.length ? Math.min(...hs) : null; }, q);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  try {
    await context.route('**/api/player/recommendations**', (r) => json(r, { recommendations: [], tracks: [] }));
    await context.route('**/api/radio**', (r) => json(r, { tracks: [] }));
    await context.route('**/api/download', (r) => json(r, { status: 'ok' }));

    // ── the desk ──
    await page.evaluate(() => { localStorage.setItem('ms_player_engine', 'dj'); localStorage.setItem('ms_cue_mode', 'off'); localStorage.setItem('ms_dj_smart_queue', 'off'); });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => { const l = document.querySelector('#loginScreen'); return l && getComputedStyle(l).display === 'none'; }, null, { timeout: 25000 });
    await wait(1500);
    if (touch) await page.touchscreen.tap(s.viewport.width / 2, 10); else await page.mouse.click(s.viewport.width / 2, 10);
    const started = await page.evaluate(async (tracks) => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      const { store } = await imp('store');
      const eng = await (await imp('player_active')).getPlayerModule();
      window.__m = { store, eng, desk: await imp('djdesk'), queue: await imp('queue') };
      if (typeof eng.deskInfo !== 'function') return 'no desk API';
      store.playlistMode = null; store.radioMode = false; store.repeatMode = 'off'; store.shuffleEnabled = false;
      window.__m.queue.resetShuffleOrder();
      store.playerQueue = tracks.map((t) => ({ ...t })); store.playerIndex = 0;
      eng.loadAndPlay();
      for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 250)); const a = eng.deskInfo(); if (a.playing) break; }
      await window.__m.desk.openDesk({ here: true });
      await new Promise((r) => setTimeout(r, 800));
      return eng.deskInfo().playing ? 'ok' : 'not playing';
    }, TRACKS);
    if (started !== 'ok') check('desk: the queue plays and the desk opens', false, started);
    const info = () => page.evaluate(() => { const i = window.__m.eng.deskInfo(); return { active: i.active, loan: i.loan, next: i.next, deskNext: i.deskNext, index: i.index, mixing: !!i.mixing, crossfading: !!i.crossfading }; });

    await step('DJMIX-10 cue off is one row', async () => {
      check('DJMIX-10 headphones off: one "Set up" row, no live sliders or meters',
        (await vis('#ddCueOff')) && (await vis('#ddCueOffSetup')) && !(await vis('#ddCueVol')) && !(await vis('#ddMeterCue')),
        { off: await vis('#ddCueOff'), vol: await vis('#ddCueVol') });
    });

    await step('DJMIX-1 Load binds next', async () => {
      await page.evaluate(() => document.querySelector('#ddTabs [data-tab="queue"]')?.click());
      await wait(300);
      await page.evaluate(() => { const b = document.querySelector('#ddQueue .dd-row[data-qi="2"] [data-act="load"]'); if (!b) throw new Error('no Load on row 2'); b.scrollIntoView({ block: 'center' }); b.click(); });
      await page.waitForFunction(() => { const i = window.__m.eng.deskInfo(); return i.loan && i.items[i.loan]; }, null, { timeout: 20000 });
      await wait(800);
      const i = await info();
      const nextTxt = await page.evaluate(() => document.querySelector('#ddNext')?.textContent || '');
      const chip = await page.evaluate(() => [...document.querySelectorAll('#ddQueue .dd-row')].filter((r) => r.querySelector('.dd-chip-next')).map((r) => r.dataset.qi));
      check('DJMIX-1 Load in Auto makes the loaded row the next track (engine, mixer line, NEXT chip agree)',
        i.deskNext === 2 && /^Ready on [AB]:/.test(nextTxt) && chip.length === 1 && chip[0] === '2', { ...i, nextTxt, chip });
      const badge = await page.evaluate((k) => document.querySelector(`#ddDeck${k} .dd-badge`)?.textContent || '', i.loan);
      check('DJMIX-10 a loaded deck with headphones off reads READY, not CUE', badge === 'READY', badge);
    });

    if (phone) await step('DJMIX-4 sticky mix bar', async () => {
      const m = await box('#ddMixNow'), x = await box('#ddXfader');
      check('DJMIX-4 phone: after Load, Mix now and the crossfader are on screen', m && x && m.y >= 0 && m.b <= m.vh && x.y >= 0 && x.b <= x.vh, { m, x });
    });

    if (vp === 'tablet') await step('DJMIX-5 tablet mixer', async () => {
      const x = await box('#ddXfader');
      const small = await minH('#djDesk .dd-ctrls .dd-btn, #djDesk .dd-pitch .dd-btn, #ddMode button, #ddQueue .dd-row-acts .dd-btn');
      check('DJMIX-5 touch tablet: the crossfader spans the mixer and the deck controls are ≥ 40 px', x && x.w >= 400 && x.h >= 40 && small >= 40, { x, small });
    });

    if (phone) await step('DJMIX-7 phone sizes', async () => {
      const small = await minH('#djDesk .dd-pitch .dd-mini, #ddMode button, #ddTabs button, #ddQueue .dd-row-acts .dd-btn');
      check('DJMIX-7 phone: pitch 0/±8/KEY, Auto/Manual, tabs and row actions are ≥ 40 px', small >= 40, small);
    });

    if (touch) await step('DJMIX-6 tap on the fader track', async () => {
      const before = await info();
      const x = await box('#ddXfader');
      await page.evaluate(() => document.querySelector('#ddXfader').scrollIntoView({ block: 'center' }));
      const r = await box('#ddXfader');
      const side = before.active === 'A' ? 0.85 : 0.15;
      await page.touchscreen.tap(r.x + r.w * side, r.y + r.h / 2);
      await wait(700);
      const after = await info();
      const val = await page.evaluate(() => Number(document.querySelector('#ddXfader').value));
      check('DJMIX-6 a tap on the crossfader track away from the thumb starts no mix', after.active === before.active && !after.mixing && (before.active === 'A' ? val === 0 : val === 1000),
        { before: before.active, after, val, x });
    });

    await step('DJMIX-9 status readable', async () => {
      await page.evaluate(() => document.querySelector('#ddMode [data-v="manual"]').click());
      await wait(300);
      const st = await page.evaluate(() => { const e = document.querySelector('#ddStatus'); return { t: e.textContent, sw: e.scrollWidth, cw: e.clientWidth }; });
      check('DJMIX-9 the Manual explanation is shown whole', /goes on to the next one/.test(st.t) && st.sw <= st.cw + 1, st);
      if (phone) {
        await wait(4200);
        check('DJMIX-9 phone: it is still there after 4 s', /Manual/.test(await page.evaluate(() => document.querySelector('#ddStatus').textContent)));
      }
      await page.evaluate(() => document.querySelector('#ddMode [data-v="auto"]').click());
    });

    if (!touch) await step('DJMIX-3 Tab stays in the desk', async () => {
      await page.focus('#ddClose');
      let out = 0; const where = new Set();
      for (let i = 0; i < 70; i++) {
        await page.keyboard.press('Tab');
        const o = await page.evaluate(() => { const a = document.activeElement; return document.querySelector('#djDesk').contains(a) ? null : (a.id || a.tagName); });
        if (o) { out++; where.add(o); }
      }
      check('DJMIX-3 70 Tab presses never leave the desk', out === 0, [...where].join(','));
    });

    // Leave the desk and stop playback before the Mixes part.
    await page.evaluate(() => { window.__m.desk.closeDesk(); try { window.__m.eng.togglePlay?.(); } catch {} document.querySelectorAll('audio').forEach((a) => a.pause()); });
    await wait(600);

    // ── Library > Mixes, all answered here ──
    const st = { follows: [], feed: [] };
    const route = (glob, fn) => page.route(glob, (r) => fn(r, new URL(r.request().url()), r.request().method()));
    await route('**/api/mixes/**', (r, u, m) => (m === 'GET' ? json(r, {}) : json(r, { status: 'ok' })));
    await route('**/api/mixes/search?**', (r) => json(r, { sources: ['soundcloud', 'youtube', 'mixcloud', 'hearthis'], counts: {}, errors: {}, page: 1, done: true, results: Array.from({ length: 8 }, (_, i) => mix(i + 1)) }));
    await route('**/api/mixes/djs?**', (r) => json(r, { errors: {}, djs: [] }));
    await route('**/api/mixes/library', (r) => json(r, { djs: [{ name: 'UXR DJ', count: 1, total_size: 7e7, mixes: [LIB_MIX] }], count: 1, total_size: 7e7 }));
    await route('**/api/mixes/follows', (r) => json(r, { follows: st.follows }));
    await route('**/api/mixes/prefs', (r) => json(r, { auto_download_new: false }));
    await route('**/api/mixes/feed**', (r) => json(r, { items: st.feed, pending: 0, errors: {} }));
    await route('**/api/clips', (r, u, m) => json(r, m === 'POST' ? { name: 'ok' } : { clips: [] }));
    await route('**/api/clips/waveform?**', (r) => json(r, { duration: 3600, rate: 10, peaks: Buffer.from(Uint8Array.from({ length: 36000 }, (_, i) => 90 + 80 * Math.sin(i / 700))).toString('base64') }));
    await route('**/api/clips/beats?**', (r) => json(r, { beats: [], bpm: 0 }));
    await route('**/api/clips/audio?**', (r) => r.fulfill({ status: 404, body: '' }));
    await route('**/api/clips/source?**', (r) => json(r, { ok: false }));
    await page.evaluate(() => { for (const k of ['ms_mix_filters', 'ms_mix_show']) localStorage.removeItem(k); });

    await step('Mixes Find', async () => {
      await goPage(page, 'library');
      await page.evaluate(() => [...document.querySelectorAll('[data-lib-tab="mixes"], [data-tab="mixes"]')].find((b) => b.offsetParent)?.click());
      await wait(1200);
      await page.fill('#mixSearchInput', 'uxr zouk');
      await page.evaluate(() => document.querySelector('#mixSearchForm').requestSubmit());
      await page.waitForSelector('#mixResults .mix-row');
      await wait(400);
      if (phone) {
        const btn = await page.evaluate(() => document.querySelector('#mixFiltersBtn')?.textContent || '');
        const first = await box('#mixResults .mix-row');
        check('DJMIX-12 phone: filters fold behind one summary button and the first result is on the first screen',
          (await vis('#mixFiltersBtn')) && !(await vis('#mixFilters')) && /Filters/.test(btn) && /128 kbps/.test(btn) && first && first.b <= first.vh - 120, { btn, first });
        await click('#mixFiltersBtn');
        check('DJMIX-12 … and the button opens them', (await vis('#mixFilters')) && (await page.getAttribute('#mixFiltersBtn', 'aria-expanded')) === 'true');
        await click('#mixFiltersBtn');
      } else {
        check('DJMIX-12 wider screens keep the filters open, no summary button', (await vis('#mixFilters')) && !(await vis('#mixFiltersBtn')));
      }
      const chk = await page.evaluate(() => getComputedStyle(document.querySelector('#mixFilters .mix-chip.active[data-mix-source]'), '::before').content);
      check('DJMIX-12 a source chip that is on carries a check mark', /\u2713/.test(chk), chk);
      if (touch) {
        const hit = await page.evaluate(() => {
          const e = document.querySelector('#mixResults .mix-dj-link'); if (!e) return null;
          e.scrollIntoView({ block: 'center' });
          const r = e.getBoundingClientRect(); const x = r.x + Math.min(r.width / 2, 10);
          let top = r.y + r.height / 2, bot = top;
          while (top > r.y - 30 && e.contains(document.elementFromPoint(x, top - 1))) top--;
          while (bot < r.bottom + 30 && e.contains(document.elementFromPoint(x, bot + 1))) bot++;
          return { visual: Math.round(r.height), hit: Math.round(bot - top) };
        });
        check('DJMIX-13 touch: the DJ-name link in a result row is about 40 px to the finger', hit && hit.hit >= 36, hit);
      }
    });

    await step('Mixes Following', async () => {
      await click('#mixShow [data-mix-show="following"]');
      await wait(800);
      check('DJMIX-14 an empty Following offers "Find DJs"', await vis('#pageMixes [data-act="find-djs"]'));
      await click('#pageMixes [data-act="find-djs"]');
      await wait(300);
      const r = await page.evaluate(() => ({ show: document.querySelector('#pageMixes').dataset.show, focus: document.activeElement?.id }));
      check('DJMIX-14 … which opens Find with the search box focused', r.show === 'find' && r.focus === 'mixSearchInput', r);
      st.follows = [FOLLOW];
      await page.evaluate(async () => { const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1]; (await import(`/static/js/mixes.js?v=${v}`)).loadMixesPage(); });
      await wait(800);
      await click('#mixShow [data-mix-show="following"]');
      await wait(1200);
      const msg = await page.evaluate(() => document.querySelector('#mixFeed')?.innerText || '');
      check('DJMIX-14 an empty feed says it is the last 30 days and where older sets are', /30 days/.test(msg) && /Latest mixes/.test(msg), msg);
      st.follows = [];
    });

    await step('clip editor', async () => {
      await click('#mixShow [data-mix-show="downloaded"]');
      await wait(800);
      await click('.mix-lib-row [data-act="cut"]');
      await page.waitForSelector('.mixcut-overlay canvas');
      await wait(500);
      const t = await page.evaluate(() => { const q = (r) => document.querySelector(`.mixcut-overlay [data-r="${r}"]`); return { ps: q('playStart').textContent.trim(), pe: q('playEnd').textContent.trim(), es: q('edgeStart').textContent.trim(), ee: q('edgeEnd').textContent.trim(), lbl: document.querySelector('.mixcut-detailbar .mixcut-label').textContent, ph: q('title').placeholder }; });
      check('DJMIX-15 one meaning per Start/End: Play from start / Play to end / Start edge / End edge, "Zoom:", a Title placeholder',
        t.ps.includes('Play from start') && t.pe.includes('Play to end') && t.es === 'Start edge' && t.ee === 'End edge' && /^Zoom:/.test(t.lbl) && !!t.ph, t);
      const z = await minH('.mixcut-overlay [data-r="zoomOut"], .mixcut-overlay [data-r="zoomIn"]');
      const tf = await minH('.mixcut-overlay .mixcut-time');
      check(`DJMIX-15 zoom buttons ≥ 40 px${touch ? ' and time fields ≥ 40 px on touch' : ''}`, z >= 40 && (!touch || tf >= 40), { z, tf });
      await page.keyboard.press('Escape');
      await wait(400);
    });
  } finally {
    await page.evaluate(() => { try { window.__m?.desk?.closeDesk(); } catch {} document.querySelectorAll('audio').forEach((a) => a.pause()); for (const k of ['ms_player_engine', 'ms_cue_mode', 'ms_dj_smart_queue']) localStorage.removeItem(k); }).catch(() => {});
    if (s.errors.length) console.log('page errors:', s.errors.slice(0, 5).join(' | '));
    await s.browser.close();
  }
}

for (const vp of viewports) await run(vp);
const pass = results.filter(Boolean).length;
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
