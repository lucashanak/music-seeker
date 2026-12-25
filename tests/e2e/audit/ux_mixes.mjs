// Mixes, Discover, the clip editor and the playlist manager after the UX review of 2026-12:
// download buttons that follow their job, one group of sections at a time, the filters in
// Search > Mixes, the tag page's novelty filters and scroll position, "Discard this clip?",
// touch sizes, keyboard rows.
//
//   node tests/e2e/audit/ux_mixes.mjs [phone|small|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_mixes.mjs [phone|small|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device e2e-ux-mixes. Everything the page asks about mixes, clips, tags,
// jobs and playlists is answered here, and every write is swallowed: nothing reaches the server.
// MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];
const SMALL = { width: 360, height: 740, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
};

const mix = (n, o = {}) => ({ source: 'mixcloud', source_label: 'Mixcloud', url: `https://www.mixcloud.com/dj/ux-${n}/`,
  title: `UX set ${n} - a long title of a live recording from the festival`, uploader: 'UX DJ', uploader_id: 'uxdj', uploader_url: 'https://www.mixcloud.com/dj/',
  duration: 3600, kbps: 192, quality_label: 'AAC 192', quality_known: true, thumbnail: '', in_library: false, also: [], date: '2026-12-01', relevance: n, ...o });
const track = (n, o = {}) => ({ name: `UX track ${n}`, artist: 'UX artist', album: 'UX', image: '', type: 'track', url: '', ...o });
const LIB_MIX = { title: 'UX library set', artist: 'UX DJ', dj: 'UX DJ', file: 'UX library set.m4a', quality: 'AAC 160', size: 7e7, duration: 3600, thumbnail: '', url: 'https://www.mixcloud.com/dj/ux-lib/' };
const FOLLOW = { source: 'mixcloud', user_id: 'uxdj', name: 'UX DJ', image: '', url: 'https://www.mixcloud.com/dj/', auto_download: true, min_kbps: 128, min_minutes: 20 };
const PLS = ['UX left', 'UX right'].map((name, i) => ({ id: `ux-pl-${i}`, name, songCount: 30, own: true }));

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp === 'small' ? SMALL : vp, device: 'ux-mixes', worktree });
  const { page } = s;
  page.setDefaultTimeout(5000);
  const touch = vp !== 'desktop';
  const st = { jobs: [], posts: [], library: 0, follows: [], prefs: { auto_download_new: true }, tagCalls: [], clipPosts: [], streams: 0, searches: 0 };
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxmixes-${vp}-${n}.png` }); };
  const wait = (ms) => page.waitForTimeout(ms);
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, String(e.message || e).split('\n')[0]); } };
  const click = (q) => page.evaluate((x) => { const e = document.querySelector(x); if (!e) throw new Error(`missing ${x}`); e.click(); }, q);
  const vis = (q) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.offsetParent !== null; }, q);
  const text = (q) => page.evaluate((x) => (document.querySelector(x)?.innerText || '').replace(/\s+/g, ' ').trim(), q);
  const heights = (list) => page.evaluate((qs) => qs.map((q) => [q, Math.round(document.querySelector(q)?.getBoundingClientRect().height || 0)]), list);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const api = (glob, fn) => page.route(glob, (r) => fn(r, new URL(r.request().url()), r.request().method()));

  try {
    // The last route registered answers first: this one only catches what nothing below does.
    await api('**/api/**', (r, u, m) => (m === 'GET' ? r.continue() : json(r, { status: 'ok' })));
    await api('**/api/jobs', (r) => json(r, { jobs: st.jobs }));
    await api('**/api/download', (r) => { const b = r.request().postDataJSON(); st.posts.push(b); const j = { id: `j${st.posts.length}`, type: 'mix', title: b.title, url: b.url, method: 'yt-dlp', format: 'original', status: 'running', progress: 0, username: 'claude_test' }; st.jobs = [j, ...st.jobs]; return json(r, j); });
    await api('**/api/mixes/search?**', (r, u) => {
      st.searches++;
      // "ux more": never done. Page 1 fills the screen or not (st.first); the rest is hidden, by quality
      // too, so that on a phone the line wraps and its link ends up over "Followed DJs".
      if (u.searchParams.get('q') === 'ux more') {
        const p = Number(u.searchParams.get('page') || 1);
        return json(r, { sources: ['soundcloud', 'youtube', 'mixcloud', 'hearthis'], counts: {}, errors: {}, page: p, done: false, more: { mixcloud: true },
          results: [...Array.from({ length: p === 1 ? st.first : 0 }, (_, i) => mix(100 + i)), ...Array.from({ length: p === 1 ? 20 : 0 }, (_, i) => mix(200 + i, { kbps: 64 })), ...Array.from({ length: 32 }, (_, i) => mix(p * 1000 + i, { duration: 600 }))] });
      }
      return json(r, { sources: ['soundcloud', 'youtube', 'mixcloud', 'hearthis'], counts: {}, errors: {}, page: 1, done: true,
      results: [...Array.from({ length: 12 }, (_, i) => mix(i + 1)), mix(13, { kbps: 64, quality_label: 'AAC 64' }), mix(14, { duration: 600 })] });
    });
    await api('**/api/mixes/djs?**', (r, u) => json(r, { errors: {}, djs: u.searchParams.get('q') !== 'ux more' ? []
      : [['mixcloud', 'Mixcloud'], ['soundcloud', 'SoundCloud'], ['youtube', 'YouTube'], ['hearthis', 'hearthis.at']]
        .map(([source, source_label]) => ({ source, source_label, user_id: 'uxalso', name: 'UX Also', url: `https://example.com/${source}`, image: '', followers: 5, track_count: 4 })) }));
    await api('**/api/mixes/library', (r) => { st.library++; return json(r, { djs: [{ name: 'UX DJ', count: 1, total_size: 7e7, mixes: [LIB_MIX] }], count: 1, total_size: 7e7 }); });
    await api('**/api/mixes/follows', (r) => json(r, { follows: st.follows }));
    await api('**/api/mixes/prefs', (r) => json(r, st.prefs));
    await api('**/api/mixes/feed**', (r) => json(r, { items: [mix(31)], pending: 0, errors: {} }));
    await api('**/api/player/mix-stream?**', (r) => { st.streams++; return r.fulfill({ status: 404, body: '' }); });
    await api('**/api/player/mix-status**', (r) => json(r, { ok: false, status: 404, message: 'faked' }));
    await api('**/api/clips', (r, u, m) => { if (m === 'POST') st.clipPosts.push(r.request().postDataJSON()); return json(r, m === 'POST' ? { name: 'ok' } : { clips: [] }); });
    await api('**/api/clips/waveform?**', (r) => json(r, { duration: 3600, rate: 10, peaks: Buffer.from(Uint8Array.from({ length: 36000 }, (_, i) => 90 + 80 * Math.sin(i / 700) * Math.sin(i / 9))).toString('base64') }));
    await api('**/api/clips/beats?**', (r) => json(r, { beats: [], bpm: 0 }));
    await api('**/api/clips/audio?**', (r) => r.fulfill({ status: 404, body: '' }));
    await api('**/api/library/playlists', (r) => json(r, { playlists: PLS }));
    await api('**/api/library/playlist/ux-pl-*', (r, u) => json(r, { id: u.pathname.split('/').pop(), tracks: Array.from({ length: 30 }, (_, i) => track(i, { id: `s${i}`, duration_ms: 200000 })) }));
    await api('**/api/discover/tags?**', (r) => json(r, { tags: Array.from({ length: 60 }, (_, i) => ({ name: `ux tag ${i}`, count: 100 - i })) }));
    // "ux tag 40": 7 pages. In library: one hit on page 4 and one on page 7. "ux tag 41": none at all.
    await api('**/api/discover/tag/**', async (r, u) => {
      const tag = decodeURIComponent(u.pathname.split('/').pop()); const p = Number(u.searchParams.get('page')); const nov = u.searchParams.get('novelty') || '';
      st.tagCalls.push(`${tag}/${nov}/${p}`);
      if (tag === 'ux tag 42' && !nov) await new Promise((x) => setTimeout(x, 1500));
      const pages = tag === 'ux tag 41' ? 2 : 7;
      const all = p <= pages ? Array.from({ length: 20 }, (_, i) => track(`${p}-${i}`)) : [];
      const owned = (t) => tag === 'ux tag 40' && /track (4|7)-3$/.test(t.name);
      return json(r, { tag, type: 'track', has_more: p < pages, results: nov === 'library' ? all.filter(owned) : nov === 'new' ? all.filter((t) => !owned(t)) : all });
    });
    await api('**/api/library/check**', (r) => json(r, { results: [] }));
    await page.evaluate(() => { for (const k of ['ms_mix_filters', 'ms_mix_show', 'ms_plm_panes', 'ms_plm_mode', 'ms_clip_playlist']) localStorage.removeItem(k); });

    // ── Search > Mixes ──
    await step('Search > Mixes: the filters stand there', async () => {
      await goPage(page, 'search');
      await page.fill('#searchInput', 'ux mix');
      await click('.type-btn[data-type="mix"]');
      await page.waitForSelector('#searchResults .mix-row');
      check('Search > Mixes offers Quality and Length', (await vis('#smixMinKbps')) && (await vis('#smixMinMinutes')));
      await shot('search');
      check('… and hides what they say', (await page.locator('#searchResults .mix-row').count()) === 12, await text('#mixSearchViewStatus'));
      await page.selectOption('#smixMinKbps', '0'); await page.selectOption('#smixMinMinutes', '0');
      check('… changing them shows the rest and is remembered', (await page.locator('#searchResults .mix-row').count()) === 14
        && await page.evaluate(() => JSON.parse(localStorage.getItem('ms_mix_filters')).minKbps === 0));
      await click('.type-btn[data-type="track"]'); await wait(300);
      check('… and they go away with the Mixes type', !(await vis('#smixMinKbps')));
      await click('.type-btn[data-type="mix"]');
      await page.waitForSelector('#searchResults .mix-row');
      check('the link under the count is short and names the DJs', /Followed DJs/.test(await text('#smixOpenLib')) && (await text('#smixOpenLib')).length < 20, await text('#smixOpenLib'));
      await click('#smixOpenLib');
      await wait(1200);
      check('… and opens Library > Mixes at them', (await vis('#mixFollowSection')) && !(await vis('#mixSearchSection')));
    });

    if (touch) await step('Search > Mixes: a finger hits the link it aims at', async () => {
      const aim = (q) => page.evaluate((x) => {
        const e = document.querySelector(x); if (!e) return null;
        e.scrollIntoView({ block: 'center' });
        const g = document.createRange(); g.selectNodeContents(e); const b = g.getBoundingClientRect();
        let own = 0; for (let i = 1; i < 10; i++) for (const f of [0.1, 0.5, 0.9]) own += document.elementFromPoint(b.x + b.width * f, b.y + b.height * i / 10) === e;
        return { own, h: Math.round(e.getBoundingClientRect().height), x: b.x + b.width / 2, y: b.y + b.height / 2 };
      }, q);
      const minutes = () => page.evaluate(() => JSON.parse(localStorage.getItem('ms_mix_filters') || '{}').minMinutes);
      for (const [first, id] of [[20, '#smixShowAll'], [2, '#smixMore']]) {
        st.first = first;
        await goPage(page, 'search');
        await click('.type-btn[data-type="track"]');
        await page.fill('#searchInput', 'ux more');
        await click('.type-btn[data-type="mix"]');
        await page.waitForSelector(`#searchResults .mix-row[data-url="${mix(100).url}"]`);
        await page.selectOption('#smixMinKbps', '128'); await page.selectOption('#smixMinMinutes', '20');
        await page.waitForSelector(id, { timeout: 15000 }); await wait(500);
        const also = [];
        for (let i = 0; i < 3; i++) also.push((await aim(`#mixSearchViewDjs [data-ai="${i}"]`))?.own);
        check('the “Also on” links of a DJ do not cover each other', also.every((x) => x === 27), also);
        const a = await aim(id); const lib = await aim('#smixOpenLib'); const at = await aim(id);
        check(`${id} and Followed DJs: 40 px each, neither covers the other`, a.own === 27 && lib.own === 27 && a.h >= 39 && lib.h >= 39, { a, lib });
        await shot(`status-${id.slice(1)}`);
        const n = st.searches;
        await page.touchscreen.tap(at.x, at.y); await wait(1000);
        check(`… a tap on ${id} does its own thing`, (await vis('#searchResults')) && !(await vis('#pageMixes'))
          && (id === '#smixShowAll' ? (await minutes()) === 0 : st.searches > n), { minutes: await minutes(), asked: st.searches - n });
      }
    });

    // ── Library > Mixes ──
    await step('Library > Mixes: one group at a time', async () => {
      if (!(await vis('#pageMixes'))) { await goPage(page, 'library'); await click('#libraryTabs .sp-tab[data-lib-tab="mixes"]'); await wait(800); }
      check('nobody followed: no switch, no check button', !(await vis('#mixAutoMaster')) && !(await vis('#mixCheckNow')) && !(await vis('#mixAutoMasterHint')));
      await shot('following-empty');
      await page.click('#mixShow [data-mix-show="find"]');
      await page.fill('#mixSearchInput', 'ux mix'); await page.click('#mixSearchBtn');
      await page.waitForSelector('#mixResults .mix-row');
      await shot('find');
      await page.click('#mixShow [data-mix-show="downloaded"]');
      await page.waitForSelector('#mixLibrary .mix-lib-row');
      const y = await page.evaluate(() => Math.round(document.querySelector('#mixLibrary .mix-lib-row').getBoundingClientRect().top + window.scrollY));
      check('Downloaded mixes are reached without passing the results', y < 420 && !(await vis('#mixResults')), `${y} px`);
      await shot('downloaded');
      check('the choice is remembered and announced', await page.evaluate(() => localStorage.getItem('ms_mix_show') === 'downloaded'
        && document.querySelector('[data-mix-show="downloaded"]').getAttribute('aria-pressed') === 'true'));
    });
    await step('with a DJ followed the controls are back', async () => {
      st.follows = [FOLLOW];
      await page.evaluate(async () => {
        const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/mixes\.js/.test(n));
        (await import(`/static/js/mixes.js${new URL(src).search}`)).loadMixesPage();
      });
      if (await page.locator('#mixShow').count()) await page.click('#mixShow [data-mix-show="following"]');
      await page.waitForSelector('#mixFeed .mix-row');
      const t = await text('#mixFollowSection');
      check('the button says that it downloads', /Download new now/.test(t) && !/Check now/.test(t));
      check('the DJ’s own box does not repeat the switch', /Auto-download from this DJ/.test(t) && /“Auto-download from this DJ” ticked/.test(t) && !/Auto-download new mixes/.test(t));
      await shot('following');
      if (touch) {
        const h = await heights(['#mixCheckNow', '#mixFeed [data-act="play"]', '#mixFeed [data-act="download"]', '#mixFollows [data-act="unfollow"]', '#mixFollows select', '#mixFollows .mix-toggle', '#mixShow .mix-chip']);
        check('buttons in Mixes are at least 40 px high', h.every(([, v]) => v >= 40), h);
      }
      const side = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check('no side scroll', side <= 1, `${side}`);
    });

    await step('a mix row', async () => {
      if (await page.locator('#mixShow').count()) await page.click('#mixShow [data-mix-show="find"]');
      else { await page.fill('#mixSearchInput', 'ux mix'); await page.click('#mixSearchBtn'); }
      await page.waitForSelector('#mixResults .mix-row');
      const row = await page.evaluate(() => { const r = document.querySelector('#mixResults .mix-row'); const a = [...r.querySelectorAll('a')]; return { titleLink: !!r.querySelector('.mix-title a'), out: a.map((x) => `${x.textContent.trim()}|${x.getAttribute('aria-label')}|${x.target}`) }; });
      check('the title does not leave the app; the badge does and says so', !row.titleLink && row.out.length === 1 && row.out[0] === 'Mixcloud ↗|Open on Mixcloud|_blank', row);
      await page.evaluate(() => document.querySelector('#mixResults .mix-row .mix-thumb, #mixResults .mix-row .mix-thumb-play').click());
      await page.waitForFunction(() => /UX set 1/.test(document.querySelector('#playerTitle')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      check('the cover plays the mix', /UX set 1/.test(await page.evaluate(() => document.querySelector('#playerTitle')?.textContent || '')));
      await page.evaluate(() => document.querySelectorAll('audio').forEach((a) => a.pause()));
    });

    // ── The Download button follows its job ──
    await step('download state', async () => {
      const btn = (n) => page.evaluate((u) => { const r = document.querySelector(`#mixResults .mix-row[data-url="${u}"]`); const b = r.querySelector('[data-act="download"]'); return { text: b.textContent.trim(), off: b.disabled, owned: !!r.querySelector('.mix-owned') }; }, mix(n).url);
      const press = async (n) => { await page.evaluate((u) => document.querySelector(`#mixResults .mix-row[data-url="${u}"] [data-act="download"]`).click(), mix(n).url); await wait(500); };
      const end = (id, status) => { st.jobs = st.jobs.map((j) => (j.id === id ? { ...j, status, error: status === 'failed' ? 'HTTP 403' : '' } : j)); };
      const until = async (n, fn) => { let b; for (let i = 0; i < 14; i++) { b = await btn(n); if (fn(b)) return b; await wait(500); } return b; };
      await press(2); await press(3);
      let b = await btn(2);
      check('a started download is shown as one', b.off && /Downloading/.test(b.text), b);
      await page.evaluate(() => document.querySelector('#panelClose').click());
      await page.evaluate(() => window.scrollTo(0, 300)); await wait(300);
      const at = await page.evaluate(() => window.scrollY);
      const libs = st.library;
      end('j1', 'failed'); end('j2', 'done');
      b = await until(2, (x) => !x.off);
      check('after a failure the row offers Download again', !b.off && /Download$/.test(b.text), b);
      b = await until(3, (x) => x.owned);
      check('after success the row says In library', b.owned && b.off && !/Downloading/.test(b.text), b);
      await wait(400);
      check('… the page has not moved and Downloaded mixes was read again', st.library > libs && Math.abs(await page.evaluate(() => window.scrollY) - at) <= 2, { reads: st.library - libs, at });
      await shot('jobs');
      st.jobs = [{ ...st.jobs.find((j) => j.id === 'j1'), id: 'j9', status: 'running', error: '' }, ...st.jobs];
      b = await until(2, (x) => x.off);
      check('Retry in the Downloads panel marks the row again', b.off && /Downloading/.test(b.text), b);
      end('j9', 'cancelled'); await until(2, (x) => !x.off);
      st.jobs = [];
      await page.selectOption('#mixSort', 'relevance');
      b = await btn(3);
      check('a re-render keeps In library', b.owned && b.off, b);
      await page.selectOption('#mixSort', 'quality');
      await page.fill('#mixSearchInput', ''); await page.keyboard.press('Enter'); await wait(300);
      check('an empty search clears the results', (await page.locator('#mixResults .mix-row').count()) === 0 && !(await text('#mixSearchStatus')));
    });

    // ── Clip editor ──
    await step('clip editor', async () => {
      if (await page.locator('#mixShow').count()) await page.click('#mixShow [data-mix-show="downloaded"]');
      const T = (r) => page.locator(`.mixcut-overlay [data-r="${r}"]`);
      const up = () => page.evaluate(() => ({ editor: !!document.querySelector('.mixcut-overlay'), ask: document.querySelector('.confirm-ok')?.textContent || '', tab: document.querySelector('#pageMixes').offsetParent !== null }));
      const openIt = async () => { await click('.mix-lib-row [data-act="cut"]'); await page.waitForSelector('.mixcut-overlay canvas'); await wait(500); };
      await openIt();
      await page.goBack(); await wait(400);
      check('nothing selected: Back closes at once', !(await up()).editor && !(await up()).ask);
      await openIt();
      await T('rStart').fill('17:45'); await T('rStart').press('Enter');
      await T('rEnd').fill('22:45'); await T('rEnd').press('Enter');
      await T('rEnd').fill('99:99'); await T('rEnd').press('Enter'); await wait(150);
      const bad = await page.evaluate(() => ({ hint: document.querySelector('[data-r="hint"]').textContent, inv: document.querySelector('[data-r="rEnd"]').getAttribute('aria-invalid') }));
      check('99:99 is explained at the field', /m:ss/.test(bad.hint) && bad.inv === 'true', bad);
      await shot('cut-bad-time');
      await page.evaluate(() => document.activeElement.blur()); await wait(150);
      const back = await page.evaluate(() => ({ v: document.querySelector('[data-r="rEnd"]').value, hint: document.querySelector('[data-r="hint"]').textContent }));
      check('… the last good time is back, the explanation stays', back.v === '22:45.0' && /m:ss/.test(back.hint), back);
      await T('rEnd').fill('22:45'); await T('rEnd').press('Enter'); await wait(150);
      check('… and goes with the next good one', !(await text('[data-r="hint"]')) && !(await T('rEnd').getAttribute('aria-invalid')));
      // A refused time goes away with ANY change of the passage, so the real reason shows.
      const hint = () => page.evaluate(() => ({ hint: document.querySelector('[data-r="hint"]').textContent, end: document.querySelector('[data-r="rEnd"]').value,
        bad: document.querySelectorAll('.mixcut-time--bad, .mixcut-overlay [aria-invalid]').length, off: document.querySelector('[data-r="save"]').disabled }));
      await T('rEnd').fill('99:99'); await T('rEnd').press('Enter');
      await T('setStart').click(); await T('setEnd').click(); await wait(150);
      let h = await hint();
      check('Set start / Set end after 99:99: the hint is about the passage', /^Too short/.test(h.hint) && !h.bad && h.off, h);
      await T('rStart').fill('17:45'); await T('rStart').press('Enter');
      await T('rEnd').fill('22:45'); await T('rEnd').press('Enter');
      await T('rEnd').fill('99:99'); await T('rEnd').press('Enter');
      // The field keeps the focus, as it does under a finger dragging the waveform.
      await page.evaluate(() => document.querySelector('[data-r="nudgeFwd"]').click()); await wait(300);
      h = await hint();
      check('… a nudge drops the refused text too', !h.hint && !h.bad && h.end === '22:45.5', h);
      await page.evaluate(() => document.activeElement.blur()); await wait(150);
      h = await hint();
      check('… and leaving the field does not bring it back', !h.hint && !h.bad && h.end === '22:45.5', h);
      await page.goBack(); await wait(500);
      let u = await up();
      check('Back over an unsaved passage asks', u.editor && u.ask === 'Discard', u);
      await shot('cut-discard');
      if (u.ask) {
        await page.goBack(); await wait(500); u = await up();
        check('Back on the question keeps the editor', u.editor && !u.ask, u);
        await page.keyboard.press('Escape'); await wait(400); u = await up();
        check('Escape asks too', u.editor && !!u.ask, u);
        await page.click('.confirm-cancel'); await wait(400);
        await T('close').click(); await wait(400); u = await up();
        check('✕ asks too', u.editor && !!u.ask, u);
        await page.click('.confirm-ok'); await wait(700); u = await up();
        check('Discard closes the editor and nothing under it', !u.editor && !u.ask && u.tab, u);
        await openIt();
        await T('rStart').fill('10:00'); await T('rStart').press('Enter'); await wait(200);
        await page.waitForFunction(() => !document.querySelector('[data-r="save"]').disabled);
        await T('save').click(); await wait(500);
        await page.goBack(); await wait(400); u = await up();
        check('a saved passage closes without a question', st.clipPosts.length === 1 && !u.editor && !u.ask && u.tab, u);
      }
    });

    // ── Manager ──
    await step('manager', async () => {
      await click('#libraryTabs .sp-tab[data-lib-tab="manager"]');
      await page.waitForSelector('#plmPanes .plm-pane[data-pane="1"] .plm-row'); await wait(800);
      await shot('manager');
      const m = await page.evaluate(() => {
        const r = (q) => document.querySelector(q).getBoundingClientRect();
        const t = document.querySelector('.plm-title'); t.focus();
        return { head: document.querySelector('.plm-head').innerText.replace(/\s+/g, ' ').trim(), headH: Math.round(r('.plm-head').height), focus: document.activeElement === t, role: t.getAttribute('role'),
          more: [Math.round(r('.plm-more').width), Math.round(r('.plm-more').height)], row: Math.round(r('.plm-row').height), list: Math.round(r('.plm-list').height),
          over: Math.round(r('.plm-pane[data-pane="1"]').bottom - Math.min(...['#bottomNav', '#playerBar'].map((q) => document.querySelector(q)?.getBoundingClientRect()).filter((x) => x && x.height).map((x) => x.top), window.innerHeight)) };
      });
      if (vp === 'phone' || vp === 'small') {
        check('the phone’s heading says what Move and Copy do', /Drag ☰ to the other list: Move Copy/.test(m.head) && !/Playlist manager/.test(m.head) && m.headH <= 40, m);
      } else check('the heading stays on a wide screen', /Playlist manager/.test(m.head) && !/to the other list:/.test(m.head), m.head);
      if (touch) check('the ⋯ is 40 px and the row did not grow', m.more[0] >= 40 && m.more[1] >= 40 && m.row <= 56, m);
      check('a track’s title takes the focus', m.focus && m.role === 'button', m);
      await page.evaluate(() => document.querySelector('.plm-pane[data-pane="0"] .plm-row[data-idx="2"] .plm-title').focus());
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /UX track 2/.test(document.querySelector('#playerTitle')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      check('… and Enter plays from it', /UX track 2/.test(await page.evaluate(() => document.querySelector('#playerTitle')?.textContent || '')));
      await page.evaluate(() => document.querySelectorAll('audio').forEach((a) => a.pause()));
      await click('.plm-export'); await page.waitForSelector('.plexport-modal'); await wait(200);
      const h = await heights(['.plexport-copy', '.plexport-close']);
      check('the Share dialog’s buttons are at least 40 px', h.every(([, v]) => v >= 40), h);
      await shot('share');
      await page.keyboard.press('Escape'); await wait(300);
    });

    // ── Discover ──
    await step('discover', async () => {
      await goPage(page, 'discover');
      await page.waitForSelector('#tagCloud .tag-chip');
      check('brazilian zouk is among the picks', /brazilian zouk/.test(await text('#tagPresets')));
      await page.evaluate(() => { document.querySelector('#tagCloud').style.paddingTop = '900px'; window.scrollTo(0, 700); }); await wait(300);
      const from = await page.evaluate(() => window.scrollY);
      const tag = async (n) => { await click(`#tagCloud .tag-chip[data-tag="ux tag ${n}"]`); };
      await tag(40);
      await page.waitForSelector('#tagResults .card'); await wait(300);
      const top = await page.evaluate(() => Math.round(document.querySelector('#tagDetailName').getBoundingClientRect().top));
      check('a tag opens at its heading', top > 0 && top < 300, `${top} px`);
      await shot('tag');
      st.tagCalls.length = 0;
      await click('[data-novelty="library"]'); await wait(1500);
      let n = await page.locator('#tagResults .card').count();
      check('In library looks through later pages', n === 1 && st.tagCalls.length === 5, { n, calls: st.tagCalls });
      await shot('tag-library');
      await page.click('[data-tag-end="more"]'); await wait(1000);
      n = await page.locator('#tagResults .card').count();
      check('… Keep looking goes on where it stopped', n === 2 && st.tagCalls.at(-1) === 'ux tag 40/library/7' && !(await vis('[data-tag-end="more"]')), { n, last: st.tagCalls.at(-1) });
      await page.goBack(); await wait(600);
      const y = await page.evaluate(() => ({ y: window.scrollY, cloud: document.querySelector('#tagCloudView').offsetParent !== null }));
      check('one Back returns to the same place in the cloud', y.cloud && Math.abs(y.y - from) <= 2, { ...y, from });
      await tag(41); await page.waitForSelector('#tagResults .card');
      await click('[data-novelty="library"]'); await wait(1000);
      const msg = await text('#tagDetailView');
      check('really none: says so and offers all', /None of the “ux tag 41” tracks are in your library/.test(msg) && !/No results found/.test(msg), msg.slice(-120));
      await shot('tag-none');
      await page.click('[data-tag-end="all"]'); await page.waitForSelector('#tagResults .card');
      check('… Show all resets the filter', await page.evaluate(() => document.querySelector('[data-novelty=""]').classList.contains('active') && !document.querySelector('#tagMore').offsetParent));
      await page.goBack(); await wait(400);
      // The answer of a filter that has been left (1.5 s late) must not land in the next one.
      await tag(42); await wait(200);
      await click('[data-novelty="library"]'); await wait(2600);
      n = await page.locator('#tagResults .card').count();
      check('a late answer of the previous filter is dropped', n === 0, `${n} cards`);
    });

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
