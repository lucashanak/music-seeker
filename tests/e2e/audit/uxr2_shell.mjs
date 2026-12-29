// UX review 2026-12-29, shell package, wave 2: checks per fixed finding.
//
//   node tests/e2e/audit/uxr2_shell.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device e2e-uxr2-shell-<vp>. Nothing is written: queue saves,
// settings, downloads and job changes are answered here, and the job list is faked.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage, URL as BASE } from './helpers.mjs';

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const worktree = args.includes('--tree') ? (process.env.MS_TREE || root) : null;
const named = args.filter((a) => !a.startsWith('--'));
const viewports = named.length ? named : ['phone', 'tablet', 'desktop'];

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  — ' + detail : ''}`);
};
const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const now = () => Date.now() / 1000;

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr2-shell-${vp}`, worktree, login: false });
  const { page } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const wide = vp !== 'phone';
  const at = () => page.evaluate(() => {
    const vis = (q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null; };
    return {
      page: ['Search', 'Discover', 'Library', 'Settings'].filter((p) => vis(`#page${p}`)).join('+').toLowerCase(),
      tab: document.querySelector('#libraryTabs [aria-current="page"]')?.dataset.libTab || null,
      hash: location.hash, title: document.title, state: history.state, len: history.length,
      nav: [...document.querySelectorAll('.nav-btn[aria-current], .bnav-btn[aria-current]')].map((b) => b.dataset.page).join(','),
    };
  });
  const J = (o) => JSON.stringify(o);
  const started = async () => {
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 30000 });
    await wait(3000);
  };
  const jobs = [
    { id: 'u2-a', type: 'mix', title: 'UXR2 DJ - A very long set title that repeats and repeats until it is cut somewhere at the end, part one', method: 'yt-dlp', format: 'original', status: 'done', started_at: now() - 400, finished_at: now() - 300, username: 'claude_test' },
    { id: 'u2-b', type: 'mix', title: 'UXR2 DJ - A very long set title that repeats and repeats until it is cut somewhere at the end, part one', method: 'yt-dlp', format: 'original', status: 'done', started_at: now() - 7600, finished_at: now() - 7500, username: 'claude_test' },
    { id: 'u2-c', type: 'track', title: 'Kassav - Siwo', method: 'slskd', format: 'flac', status: 'done', started_at: now() - 90000, finished_at: now() - 89000, username: 'claude_test' },
    { id: 'u2-d', type: 'track', title: 'UXR2 - Failed', method: 'yt-dlp', format: 'mp3', status: 'failed', error: 'x', started_at: now() - 50, finished_at: now() - 40, username: 'claude_test' },
    { id: 'u2-e', type: 'track', title: 'UXR2 - Quoted "Live" x" data-uxr2="hit', method: 'yt-dlp', format: 'mp3', status: 'done', started_at: now() - 50, finished_at: now() - 40, username: 'claude_test' },
    { id: 'u2-f', type: 'playlist', title: 'UXR2 playlist', method: 'yt-dlp', format: 'mp3', status: 'done', started_at: now() - 50, finished_at: now() - 40, username: 'claude_test' },
  ];
  try {
    const guard = (r) => (r.request().method() === 'GET' ? r.fallback() : json(r, { status: 'ok' }));
    for (const u of ['**/api/player/queue', '**/api/settings', '**/api/user/settings', '**/api/download', '**/api/feedback**']) await page.route(u, guard);
    await page.route(/\/api\/jobs(\/|$|\?)/, (r) => (r.request().method() === 'GET' ? json(r, { jobs }) : json(r, { status: 'ok' })));
    // Coming from another site, so that leaving is observable.
    await page.goto('about:blank');
    await page.goto(BASE, { waitUntil: 'load' });
    await page.waitForSelector('#loginUser'); await wait(2500);
    await page.fill('#loginUser', 'claude_test'); await page.fill('#loginPass', 'TestPass2026!');
    await page.click('#loginBtn');
    await started();

    // ── SHELL-2 / SHELL-13 ──
    let a = await at();
    check('SHELL-2 a plain address opens Search', a.page === 'search' && a.hash === '#/search', J(a));
    await goPage(page, 'library');
    await page.click('#libraryTabs [data-lib-tab="mixes"]'); await wait(1000);
    a = await at();
    check('SHELL-2 the address names the page and the Library sub-tab', a.hash === '#/library/mixes', a.hash);
    check('SHELL-13 aria-current marks the page in both navs, and only it', a.nav === 'library,library', a.nav);
    check('SHELL-13 the tab title names the page', a.title === 'Library · MusicSeeker', a.title);
    const lm = await page.evaluate(() => {
      const vis = (e) => e.offsetParent !== null || getComputedStyle(e).position === 'fixed' && getComputedStyle(e).display !== 'none' || e.getBoundingClientRect().height > 0;
      return { mains: [...document.querySelectorAll('main')].filter(vis).length,
        navs: [...document.querySelectorAll('nav, [role="navigation"]')].filter(vis).map((n) => n.getAttribute('aria-label')).join('|') };
    });
    check('SHELL-13 one <main> and a labelled Main navigation are exposed', lm.mains === 1 && lm.navs.split('|').filter((x) => x === 'Main').length === 1, J(lm));
    const len0 = a.len;
    await page.reload({ waitUntil: 'load' }); await started();
    a = await at();
    check('SHELL-2 a reload restores the page and the sub-tab', a.page === 'library' && a.tab === 'mixes' && a.hash === '#/library/mixes', J(a));
    check('SHELL-2 a reload adds no history entries', a.len === len0, `${len0} → ${a.len}`);
    await page.goBack(); await wait(1200);
    a = await at();
    check('SHELL-2 Back after the reload goes to the page before', a.page === 'search' && a.hash === '#/search' && a.nav === 'search,search', J(a));
    await goPage(page, 'settings');
    await page.evaluate(() => { location.hash = '#/library/manager'; }); await wait(2500);
    a = await at();
    check('SHELL-2 an address typed in opens its page', a.page === 'library' && a.tab === 'manager', J(a));
    await page.goBack(); await wait(1200);
    a = await at();
    check('SHELL-2 … and Back returns from it', a.page === 'settings' && a.hash === '#/settings', J(a));
    const title = await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
      const { store } = await import(`/static/js/store.js${new URL(src).search}`);
      const t = document.querySelector('#playerTitle'), ar = document.querySelector('#playerArtist'), ic = document.querySelector('#playPauseIcon');
      const old = [t.textContent, ar.textContent, store.playerPlaying];
      const tick = () => new Promise((r) => setTimeout(r, 60));
      store.playerPlaying = true; t.textContent = 'Siwo'; ar.textContent = 'Kassav'; await tick();
      const on = document.title;
      store.playerPlaying = false; ic.innerHTML = ic.innerHTML; await tick();
      const off = document.title;
      [t.textContent, ar.textContent, store.playerPlaying] = old;
      return { on, off };
    });
    check('SHELL-13 the tab title says what plays, and the page when paused', title.on === '▶ Siwo – Kassav · MusicSeeker' && title.off === 'Settings · MusicSeeker', J(title));

    // ── SHELL-16 ──
    const set = await page.evaluate(() => {
      const d = document.querySelector('#downloadsSection'); d.open = true;
      const groups = [...document.querySelectorAll('.settings-group')].filter((g) => g.offsetParent);
      return {
        groups: groups.map((g) => `${g.querySelector('.settings-group-label').textContent}: ${[...g.querySelectorAll(':scope > .setting-section > summary .setting-section-label')].filter((x) => x.offsetParent).map((x) => x.textContent).join(', ')}`),
        x: groups.map((g) => Math.round(g.getBoundingClientRect().left)), right: Math.max(...groups.map((g) => g.getBoundingClientRect().right)), w: innerWidth,
        overflow: document.documentElement.scrollWidth > innerWidth,
        note: d.querySelector('.setting-admin-note').textContent, fields: [...d.querySelectorAll('.setting-input, .setting-select')].filter((e) => e.offsetParent).length,
      };
    });
    check('SHELL-16 device and casting settings sit with playback', /^Playback & Devices: Playback, This Device, Casting$/.test(set.groups[0]), set.groups.join(' / '));
    check(wide ? 'SHELL-16 two columns use the width' : 'SHELL-16 one column on a phone',
      !set.overflow && (wide ? new Set(set.x).size === 2 && set.right > set.w * 0.85 : new Set(set.x).size === 1), `x ${set.x.join(',')} right ${Math.round(set.right)} of ${set.w}`);
    check('SHELL-16 a non-admin reads the download settings as a sentence, not greyed fields', !set.fields && /^Downloads use .+ at a time\..+Set by the server admin\.$/.test(set.note), `${set.fields} fields; ${set.note}`);
    if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxr2-shell-settings-${vp}.png` });

    // ── SHELL-10 ──
    const toggle = wide ? '#downloadsToggle' : '#bnavDownloads';
    await page.click(toggle); await wait(2600);
    const rows = await page.evaluate(() => [...document.querySelectorAll('#jobsList .job-item')].map((r) => ({
      when: r.querySelector('.job-when').textContent, title: r.querySelector('.job-title').title, btn: r.querySelector('.job-open')?.textContent || null,
      h: Math.round(r.querySelector('.job-open')?.getBoundingClientRect().height || 0) })));
    const by = (re) => rows.filter((r) => re.test(r.title));
    const mixes = by(/very long set/);
    check('SHELL-10 two downloads of one title differ by their time', mixes.length === 2 && mixes[0].when !== mixes[1].when && /ago/.test(mixes[0].when), mixes.map((m) => m.when).join(' / '));
    check('SHELL-10 methods are user words and the full title is in title=', /^Soulseek · FLAC · yesterday$/.test(by(/Siwo/)[0].when) && /^YouTube · /.test(mixes[0].when), by(/Siwo/)[0].when);
    check('SHELL-10 finished rows lead somewhere, a failed one does not', mixes[0].btn === 'Show in Library' && by(/Siwo/)[0].btn === 'Find' && !by(/Failed/)[0].btn && mixes[0].h >= 40, J(rows.map((r) => [r.btn, r.h])));

    const quoted = by(/Quoted/)[0];
    check('SHELL-10 a title with double quotes stays whole and adds no attribute', quoted?.title === jobs[4].title && !(await page.$('[data-uxr2]')), quoted?.title);

    // ── SHELL-11 ──
    const box = await page.evaluate(() => {
      const r = (q) => { const e = document.querySelector(q); const b = e && e.getBoundingClientRect(); return b && b.height ? { t: b.top, b: b.bottom, l: b.left } : null; };
      document.body.classList.add('player-active');
      const o = { panel: r('#downloadsPanel'), nav: r('#appContainer > nav'), bar: innerHeight - 68, toggle: (() => { const e = document.querySelector('#downloadsToggle'), b = e.getBoundingClientRect(); return b.height ? e.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)) : null; })() };
      return o;
    });
    if (wide) {
      check('SHELL-11 the panel stands between the top bar and the player bar', box.panel.t >= box.nav.b - 1 && box.panel.b <= box.bar + 1 && box.toggle, J(box));
      const st = () => page.evaluate(() => ({ open: document.querySelector('#downloadsPanel').classList.contains('open'), layer: history.state && history.state.layer }));
      await page.mouse.click(300, 700); await wait(900);
      let p = await st();
      check('SHELL-11 a press outside closes it and leaves no spent entry', !p.open && !p.layer, J(p));
      await page.click(toggle); await wait(700);
      await page.click(toggle); await wait(700);
      p = await st();
      check('SHELL-11 its own toggle still toggles', !p.open && !p.layer, J(p));
      await page.click(toggle); await wait(700);
      await page.click('.nav-btn[data-page="discover"]'); await wait(1500);
      a = await at();
      check('SHELL-11 a nav press with the panel open closes it and opens the page', a.page === 'discover' && a.state?.page === 'discover' && !(await st()).open, J(a));
      await page.goBack(); await wait(1000);
      a = await at();
      check('SHELL-11 … and Back goes to the page before', a.page === 'settings', J(a));
      await page.click(toggle); await wait(700);
    }
    await page.evaluate(() => { if (!document.querySelector('#playerTitle').textContent) document.body.classList.remove('player-active'); });
    await page.click('.job-open[data-job-id="u2-a"]'); await wait(2000);
    a = await at();
    check('SHELL-10 "Show in Library" opens Library › Mixes', a.page === 'library' && a.tab === 'mixes' && a.hash === '#/library/mixes', J(a));
    await page.goBack(); await wait(1000);
    a = await at();
    check('SHELL-10 … and Back returns', a.page === 'settings', J(a));
    await page.click(toggle); await wait(1000);
    await page.click('.job-open[data-job-id="u2-c"]'); await wait(2500);
    const q = await page.inputValue('#searchInput');
    check('SHELL-10 "Find" searches for the track', (await at()).page === 'search' && q === 'Kassav Siwo', q);

    await goPage(page, 'library');
    await page.click('#libraryTabs [data-lib-tab="downloaded"]'); await wait(2500);
    await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/library\.js/.test(n));
      await (await import(`/static/js/library.js${new URL(src).search}`)).openLikedSongs();
    });
    await wait(1500);
    const vis = (q) => page.evaluate((x) => document.querySelector(x).offsetParent !== null, q);
    const likedUp = await vis('#likedSongsDetail');
    await page.click(toggle); await wait(1000);
    await page.click('.job-open[data-job-id="u2-f"]'); await wait(1500);
    a = await at();
    check('SHELL-10 "Show in Library" closes Liked Songs over the list', likedUp && await vis('#libraryList') && !(await vis('#likedSongsDetail')) && !a.state?.layer, `was up ${likedUp}; ${J(a.state)}`);

    // ── SHELL-18 ──
    // Back to the guard, then a press in the app: the page entry is above the guard again.
    for (let i = 0; i < 14 && !(await page.evaluate(() => !!history.state?.guard)); i++) { await page.evaluate(() => history.back()); await wait(900); }
    const onGuard = await page.evaluate(() => !!history.state?.guard);
    await page.mouse.click(4, 400); await wait(400);
    a = await at();
    check('SHELL-18 a press after the warning arms it again', onGuard && !!a.state?.page && !a.state?.guard, J(a.state));
    let left = false, toast = '', hops = 0;
    for (; hops < 14 && !left; hops++) {
      const inGuard = await page.evaluate(() => !!(history.state && history.state.guard)).catch(() => false);
      await page.evaluate(() => history.back()).catch(() => {});
      await wait(900);
      left = page.url() === 'about:blank' || !page.url().startsWith(BASE);
      if (left) { left = inGuard ? 'after the guard' : 'without a warning'; break; }
      if (await page.evaluate(() => !!(history.state && history.state.guard))) toast = await page.evaluate(() => document.querySelector('#toastMsg')?.textContent || document.body.innerText.match(/Press Back again[^\n]*/)?.[0] || '');
    }
    check('SHELL-18 Back at the root warns once, the next one leaves the site', left === 'after the guard' && /Press Back again/.test(toast), `${left || 'never left'} after ${hops + 1} presses; toast "${toast}"`);

    // ── the native shells: root URL, no way out by Back, the last place restored ──
    const n = await s.context.newPage();
    await n.addInitScript(() => { window.AndroidBridge = {}; localStorage.setItem('ms_route', '#/library/favorites'); });
    await n.route('**/api/player/queue', guard);
    await n.goto('about:blank');
    await n.goto(BASE, { waitUntil: 'load' });
    await n.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 30000 });
    await wait(2500);
    const nat = () => n.evaluate(() => ({ lib: document.querySelector('#pageLibrary').offsetParent !== null, tab: document.querySelector('#libraryTabs [aria-current="page"]')?.dataset.libTab, state: history.state, hash: location.hash }));
    const n1 = await nat();
    check('SHELL-2 a native shell reopens where the user was', n1.lib && n1.tab === 'favorites', J(n1));
    for (let i = 0; i < 3; i++) { await n.evaluate(() => history.back()); await wait(700); }
    const n2 = n.url().startsWith(BASE) ? await nat() : { left: n.url() };
    check('SHELL-18 Back never leaves a native shell', n2.lib && n2.state?.page === 'library' && n2.hash === '#/library/favorites', J(n2));
    await n.close();

    // The harness's init script sets localStorage, which about:blank refuses (this script's
    // own two visits to it); not the app's error.
    const errs = s.errors.filter((e) => !/'localStorage' property from 'Window': Access is denied/.test(e));
    check('no page errors', !errs.length, errs.slice(0, 3).join(' | '));
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e.message).split('\n')[0]); }
}
const failed = results.filter((r) => !r).length;
console.log(`\nuxr2_shell: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
