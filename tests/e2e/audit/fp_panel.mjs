// Side panel of the full player (Queue | Search | Library), in a real browser.
//
//   node tests/e2e/audit/fp_panel.mjs [--tree] [three three125 tabs tablet stack low dj phone]
//
// --tree puts the working tree's FRONTEND in front of production. Always faked:
// /api/library/tracks (its own tests: tests/test_own_tracks.py) and /api/search, so no run
// asks a provider; MS_REAL_TRACKS=1 leaves the first one to the backend. The size of the
// panel is the full player's business: when it sets no data-fp-layout, a stand-in style and
// attribute are used here. Reads zz-audit-fixture; its Up Next is deleted at the end.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, makeReport, URL as BASE, USER, PASS, SHOT_DIR } from './helpers.mjs';

const HERE_TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TREE = process.argv.includes('--tree') ? (process.env.MS_TREE || HERE_TREE) : null;
const VPS = {
  three: { width: 1920, height: 1200, layout: 'three' },
  three125: { width: 1536, height: 820, deviceScaleFactor: 1.25, layout: 'three', hasTouch: true },
  tabs: { width: 1280, height: 800, layout: 'tabs' },
  tablet: { width: 1024, height: 768, layout: 'tabs', hasTouch: true },
  stack: { width: 768, height: 1024, layout: 'stack', hasTouch: true },
  low: { width: 844, height: 390, layout: 'tabs', hasTouch: true },
  dj: { width: 1920, height: 1200, layout: 'three', dj: true },
  phone: { width: 390, height: 844, layout: 'phone', hasTouch: true, isMobile: true },
};
const STAND_IN = `@media (min-width:641px){
  .fp-player-side{max-width:none!important;min-width:0;min-height:0}
  .fp-queue-side{max-width:none!important;min-width:0!important;flex:0 0 clamp(340px,32vw,480px)!important}
  [data-fp-layout=three] .fp-queue-side{flex-basis:calc(clamp(360px,25vw,480px) + clamp(340px,22vw,420px))!important}
  [data-fp-layout=stack]{flex-direction:column!important} [data-fp-layout=stack] .fp-queue-side{flex-basis:45%!important}}`;
const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const R = makeReport('fp_panel');
fs.mkdirSync(SHOT_DIR, { recursive: true });

let tok = '';
async function api(p, body, method) {
  const r = await fetch(BASE + p, { method: method || (body ? 'POST' : 'GET'), body: body ? JSON.stringify(body) : undefined,
    headers: { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } });
  return r.json().catch(() => ({}));
}
tok = (await api('/api/auth/login', { username: USER, password: PASS })).token;
const fixture = (await api('/api/library/playlists')).playlists.find((p) => p.name === 'zz-audit-fixture');
const tracks = (await api(`/api/library/playlist/${fixture.id}`)).tracks;
const OWN = Array.from({ length: 130 }, (_, i) => ({ ...tracks[i % 4], id: `own${i}`, name: `Own track number ${i} with a long title`, artist: 'Some Artist' }));

async function run(name) {
  const vp = VPS[name];
  const check = (id, ok, detail = '') => R.check(id, name, !!ok, typeof detail === 'string' ? detail : JSON.stringify(detail));
  const s = await open({ viewport: vp, device: `fppanel-${name}`, worktree: TREE });
  const { page } = s;
  const asked = { tracks: 0, search: 0 };
  try {
    page.on('request', (r) => { const u = r.url(); if (u.includes('/api/library/tracks')) asked.tracks++; if (/\/api\/search\?/.test(u)) asked.search++; });
    if (!process.env.MS_REAL_TRACKS) await page.route('**/api/library/tracks?*', (route) => {
      const u = new URL(route.request().url()), q = u.searchParams.get('q'), o = +u.searchParams.get('offset');
      const hits = OWN.filter((t) => t.name.toLowerCase().includes(q));
      return route.fulfill({ json: { tracks: hits.slice(o, o + 50), total: hits.length, next_offset: o + 50 < hits.length ? o + 50 : null } });
    });
    await page.route('**/api/search?*', (route) => route.fulfill({ json: { results: [{ id: 'x1', name: 'Online hit', artist: 'Somebody', duration_ms: 200000 }] } }));
    if (vp.dj) {
      // The engine is chosen as the page starts, so the choice is stored and the page reloaded.
      await page.evaluate(() => { localStorage.setItem('ms_player_engine', 'dj'); localStorage.setItem('ms_dj_smart_queue', 'bpm'); });
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(4000);
    }
    // Opens the player with the four fixture tracks, the second one playing.
    await page.evaluate(async ({ tracks, layout, css }) => {
      const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
      const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
      const [st, up, q, act, fp, panel] = await Promise.all(['store', 'upnext', 'queue', 'player_active', 'fullplayer', 'fppanel'].map(imp));
      const eng = await act.getPlayerModule();
      const box = document.querySelector('#fullPlayer');
      window.T = { store: st.store, q, eng, fp, panel, own: 'fpLayout' in box.dataset };
      await up.playTracks(tracks, 1);
      if (!T.own) {
        document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
        T.set = (l) => { box.dataset.fpLayout = l; window.dispatchEvent(new Event('fplayout')); };
        panel.init();
      } else T.set = () => {};
      T.set(layout);
      fp.openFullPlayer();
      if (!T.own) panel.onOpen();
      T.names = () => st.store.playerQueue.map((t) => t.name);
      T.idx = () => st.store.playerIndex;
    }, { tracks, layout: vp.layout, css: STAND_IN });
    await page.waitForTimeout(2500);
    const T = (fn, a) => page.evaluate(fn, a);
    const shot = (n) => page.screenshot({ path: `${SHOT_DIR}/fp_panel-${name}-${n}.png` });
    const press = (sel) => page.locator(sel).click();

    if (name === 'phone') {
      check('phone-untouched', await T(() => getComputedStyle(document.querySelector('#fpQueueSide')).display === 'none') && asked.tracks === 0, asked);
      check('phone-list-empty', await T(() => !document.querySelector('#fpQueueList [data-qp]')));
      await page.setViewportSize({ width: 844, height: 390 });
      await T(() => T.set('tabs'));
      await page.waitForTimeout(500);
      check('rotated-queue-filled', await T(() => document.querySelectorAll('#fpQueueList [data-qp]').length === 4));
      return;
    }
    const three = vp.layout === 'three';
    check('open-shows-queue', await T(() => !!document.querySelector('#fpQueueList .now-playing')?.getBoundingClientRect().height));
    check('open-asks-nothing', asked.tracks === 0 && asked.search === 0, asked);
    const fits = () => T(() => {
      const side = document.querySelector('#fpQueueSide').getBoundingClientRect(), bad = [];
      for (const el of document.querySelectorAll('#fpQueueSide button, #fpQueueSide input')) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.left < side.left - 1 || r.right > side.right + 1)) bad.push(el.id || el.className);
      }
      const titles = [...document.querySelectorAll('#fpQueueSide .qi-title, #fpQueueSide .fpp-title')].map((t) => t.clientWidth).filter(Boolean);
      return { bad, title: Math.min(...titles) };
    });
    let f = await fits();
    check('queue-fits', !f.bad.length && f.title >= 110, f);
    await shot('queue');
    if (three) check('two-columns', await T(() => {
      const r = (x) => document.querySelector(x).getBoundingClientRect();
      return r('#fppQueue').right <= r('#fppSearch').left + 1 && r('#fppQueue').width >= 360 && r('#fppSearch').width >= 330 && document.querySelector('#fppTabQueue').hidden;
    }));

    // Keys: `/` finds this search, not the page's; arrows on the tabs do not seek.
    await page.keyboard.press('/');
    check('slash', await T(() => document.activeElement.id === 'fppInput' && T.store.fullPlayerOpen && T.store.currentPage === 'search'));
    const before = asked.tracks;
    await page.keyboard.type('own track', { delay: 40 });
    if (process.env.MS_REAL_TRACKS) await page.fill('#fppInput', 'a');
    await page.waitForSelector('#fppSearchList .fpp-row');
    check('one-request-per-pause', asked.tracks - before <= 2, String(asked.tracks - before));
    await page.waitForTimeout(700);
    f = await fits();
    check('results-fit', !f.bad.length && f.title >= 110, f);
    await shot('search');
    await T(() => { const l = document.querySelector('#fppSearchList'); l.scrollTop = l.scrollHeight; });
    await page.waitForFunction(() => document.querySelectorAll('#fppSearchList .fpp-row').length >= 100, null, { timeout: 5000 }).catch(() => {});
    check('pages-on-scroll', await page.locator('#fppSearchList .fpp-row').count() >= 100);
    await T(() => { document.querySelector('#fppSearchList').scrollTop = 0; });

    // Adding never moves the playing track.
    const row = '#fppSearchList .fpp-row >> nth=0';
    const first = await T(() => document.querySelector('#fppSearchList .fpp-title').textContent);
    await page.locator(`${row} >> .fpp-next`).dblclick();
    await page.waitForTimeout(400);
    let q = await T(() => ({ n: T.names(), i: T.idx() }));
    check('next-once', q.n.length === 5 && q.n[2] === first && q.i === 1, q);
    await page.waitForTimeout(900);
    await press(`${row} >> .fpp-add`);
    await page.waitForTimeout(400);
    q = await T(() => ({ n: T.names(), i: T.idx(), same: T.store.playerQueue[2] === T.store.playerQueue[5] }));
    check('add-at-end-as-copy', q.n.length === 6 && q.n[5] === first && !q.same && q.i === 1, q);
    await press(`${row} >> .fpp-title`);
    check('row-opens-menu', await page.locator('.ctx-menu').count() === 1 && (await T(() => T.idx())) === 1);
    await page.waitForTimeout(100);   // the menu starts listening a task after it is drawn
    await page.keyboard.press('Escape');
    check('menu-escape-keeps-player', await T(() => !document.querySelector('.ctx-menu') && T.store.fullPlayerOpen));

    if (three) {
      const src = page.locator('#fppSearchList .fpp-row >> nth=2'), target = page.locator('#fpQueueList [data-qp="4"]');
      const dragged = await src.locator('.fpp-title').textContent();
      const t = await target.boundingBox();
      if (!vp.hasTouch) await src.dragTo(target, { sourcePosition: { x: 120, y: 20 }, targetPosition: { x: 100, y: 5 } });
      else {
        const g = await src.locator('.fpp-grip').boundingBox();
        const cdp = await s.context.newCDPSession(page);
        const at = (x, y) => [{ x, y, id: 1 }];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(g.x + 10, g.y + 15) });
        for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(g.x + 10 + (t.x + 100 - g.x) * i / 8, g.y + 15 + (t.y + 8 - g.y - 15) * i / 8) });
        await shot('drag');
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
      await page.waitForTimeout(400);
      q = await T(() => ({ n: T.names(), i: T.idx(), left: document.querySelectorAll('.fpp-ghost, .fpp-drop').length }));
      check('drag-to-place', q.n.length === 7 && q.n[4] === dragged && q.i === 1 && !q.left, q);
      const top = await page.locator('#fpQueueList [data-qp="0"]').boundingBox();
      if (name === 'three') {
        await page.locator('#fppSearchList .fpp-row >> nth=3').dragTo(page.locator('#fpQueueList [data-qp="0"]'), { sourcePosition: { x: 120, y: 20 }, targetPosition: { x: 100, y: 5 } });
        await page.waitForTimeout(400);
        q = await T(() => ({ n: T.names(), i: T.idx() }));
        check('drop-above-playing-lands-after-it', !!top && q.i === 1 && q.n.length === 8 && q.n[2].includes('number 3'), q);
      }
    }

    if (vp.dj) {
      // Its tempo is the worst match in the queue, so by score it would never be picked.
      await T(async () => {
        const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
        const bpm = await import(`/static/js/bpm.js?v=${v}`);
        const entry = (t, n) => ({ name: t.name, artist: t.artist, bpm: n, tempo_feel: n, confidence: 0.9, key_confidence: 0.9, camelot: '8A', energy: 0.5, feature_version: 5, duration: 300, beat_grid: Array.from({ length: 200 }, (_, i) => i * 60 / n) });
        bpm.primeBpmCache(T.store.playerQueue.map((t) => entry(t, 90)));
        bpm.primeBpmCache([entry({ name: 'Own track number 1 with a long title', artist: 'Some Artist' }, 118)]);
      });
      await page.waitForTimeout(900);
      await press('#fppSearchList .fpp-row >> nth=1 >> .fpp-next');
      await page.waitForTimeout(600);
      await T(() => T.eng.repickNext());   // the engine's own pick, by score
      await page.waitForTimeout(400);
      const next = await T(() => ({ next: T.eng.getRemoteState().next?.name, dj: !!T.eng.deskSetNext }));
      check('smart-queue-obeys-next', next.dj && next.next === 'Own track number 1 with a long title', next);
      return;
    }

    if (name === 'three') {
      // Controlling another device: its queue takes a drop right after the playing row only.
      await page.route('**/api/remote/command*', (route) => route.fulfill({ json: { ok: true } }));
      const out = await T(async (tracks) => {
        const sent = [], n = T.names().length;
        document.addEventListener('remote:cmd', (e) => sent.push(e.detail.value));
        Object.assign(T.store, { remoteTarget: 'zz', remoteDevices: { zz: { name: 'Kitchen', index: 1, track: tracks[1] } }, remoteQueue: { queue: tracks, current_index: 1 } });
        T.q.renderQueue();
        const drop = (to) => {
          const row = document.querySelector('#fppSearchList .fpp-row'), dt = new DataTransfer();
          const at = document.querySelector(`#fpQueueList [data-qp="${to}"]`), clientY = at.getBoundingClientRect().top + 3;
          row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
          at.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY }));
        };
        drop(3);
        await new Promise((r) => setTimeout(r, 300));
        const refused = sent.length === 0 && document.body.textContent.includes('only be dropped right after');
        drop(2);
        await new Promise((r) => setTimeout(r, 300));
        const res = { refused, op: sent.map((v) => v.op), n, after: T.names().length };
        Object.assign(T.store, { remoteTarget: null, remoteDevices: {}, remoteQueue: null });
        T.q.renderQueue();
        return res;
      }, tracks);
      check('remote-drop', out.refused && out.op.join() === 'insert_next' && out.n === out.after, out);
    }

    // Online: never while typing.
    await press('#fppChips [data-src="online"]');
    await page.waitForTimeout(300);
    const online = asked.search;
    await page.locator('#fppInput').focus();
    await page.keyboard.type(' abc', { delay: 30 });
    await page.waitForTimeout(700);
    check('online-not-while-typing', online === 1 && asked.search === 1, `${online}/${asked.search}`);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    check('online-on-enter', asked.search === 2 && await page.locator('#fppSearchList .fpp-row').count() === 1);
    await page.keyboard.press('Escape');
    const e1 = await T(() => document.querySelector('#fppInput').value === '' && document.activeElement.id === 'fppInput');
    await page.keyboard.press('Escape');
    check('escape-clears-then-leaves', e1 && await T(() => document.activeElement.id !== 'fppInput' && T.store.fullPlayerOpen));

    await press('#fppTabLibrary');
    await page.waitForSelector('#fppLibraryList .fpp-row');
    await page.waitForTimeout(500);
    const names = await page.locator('#fppLibraryList .fpp-title').allTextContents();
    check('library', names[0] === 'Liked Songs' && names[1] === 'Downloaded tracks' && names.includes('zz-audit-fixture') && !names.some((n) => n.startsWith('__')), names.slice(0, 5));
    await shot('library');
    await page.locator('#fppLibraryList .fpp-title', { hasText: 'zz-audit-fixture' }).click();
    await page.waitForFunction(() => document.querySelectorAll('#fppLibraryList .fpp-add').length === 4, null, { timeout: 8000 }).catch(() => {});
    check('playlist-inside', await page.locator('#fppLibraryList .fpp-add').count() === 4 && await page.locator('#fppLibrarySub').isVisible());
    await page.waitForTimeout(700);
    await shot('playlist');
    await press('#fppLibrarySub .fpp-back');
    await page.waitForFunction(() => document.querySelectorAll('#fppLibraryList .fpp-coll').length > 2);
    check('back-arrow', !(await page.locator('#fppLibrarySub').isVisible()) && await T(() => T.store.fullPlayerOpen));

    const pos = await T(() => T.eng.localPosition ? T.eng.localPosition() : 0);
    await page.locator('#fppTabLibrary').focus();
    await page.keyboard.press('ArrowLeft');
    const moved = await T(() => (T.eng.localPosition ? T.eng.localPosition() : 0));
    check('tab-arrows', await T(() => document.activeElement.id === 'fppTabSearch' && !document.querySelector('#fppSearch').hidden) && moved >= pos && moved - pos < 4, `${pos} ${moved}`);
    if (!three) {
      await press('#fppTabQueue');
      check('queue-tab-at-playing', await T(() => {
        const l = document.querySelector('#fpQueueList').getBoundingClientRect(), n = document.querySelector('#fpQueueList .now-playing').getBoundingClientRect();
        return n.height > 0 && n.top >= l.top - 1 && n.bottom <= l.bottom + 1;
      }));
    }
    check('one-queue-list', await T(() => document.querySelectorAll('#fpQueueList').length === 1));
    check('still-playing', await T(() => T.idx() === 1));
    check('no-errors', !s.errors.length, s.errors.slice(0, 3));
  } finally {
    await page.evaluate(async () => { try { await T.q.clearQueueAction(); } catch {} }).catch(() => {});
    await page.waitForTimeout(900);
    await s.browser.close();
  }
}

for (const name of Object.keys(VPS)) {
  if (want.length && !want.includes(name)) continue;
  try { await run(name); } catch (e) { R.check('run', name, false, String(e.message).split('\n')[0]); }
}
for (const p of (await api('/api/library/playlists')).playlists || []) {
  if (/^__(upnext|radio)_.*e2e-fppanel-/.test(p.name)) await api(`/api/library/playlist/${p.id}`, null, 'DELETE');
}
process.exit(R.done() ? 0 : 1);
