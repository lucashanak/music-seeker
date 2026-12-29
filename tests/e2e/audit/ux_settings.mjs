// Login, start with the server down, Settings, Downloads panel, track dialog, feedback
// form, the phone's bottom nav.
//
//   node tests/e2e/audit/ux_settings.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_settings.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device e2e-ux-settings. Nothing is written: every save, cancel,
// clear and delete is answered here, and the admin view is a faked /api/auth/me.
// MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage, USER, PASS } from './helpers.mjs';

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
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const LONG = 'a_very_long_user_directory_name_that_does_not_fit_on_one_line_of_a_phone';

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: 'ux-settings', worktree, login: false });
  const { page } = s;
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxset-${vp}-${n}.png` }); };
  const wait = (ms) => page.waitForTimeout(ms);
  const text = (q) => page.evaluate((x) => (document.querySelector(x)?.textContent || '').trim(), q);
  const toast = () => page.evaluate(() => { const t = document.querySelector('#toastMsg'); return t && t.style.opacity === '1' ? t.textContent : ''; });
  const signedIn = () => page.waitForFunction(() => {
    const l = document.querySelector('#loginScreen'); return l && getComputedStyle(l).display === 'none';
  }, null, { timeout: 30000 });
  const login = async () => {
    await page.fill('#loginUser', USER); await page.fill('#loginPass', PASS);
    await page.click('#loginBtn'); await signedIn();
  };
  // The page's own module instances: same cache-bust stamp, or there would be two stores.
  const modules = () => page.evaluate(async () => {
    const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
    const q = new URL(src).search;
    const [store, downloads] = await Promise.all(['store', 'downloads'].map((n) => import(`/static/js/${n}.js${q}`)));
    window.__t = { store: store.store, downloads };
  });
  // Every write this script could cause, answered here.
  let answer = 200;
  const saves = [];
  const guard = (r) => {
    if (r.request().method() === 'GET') return r.fallback();
    saves.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`);
    return answer === 200 ? json(r, {}) : json(r, { detail: 'faked failure' }, answer);
  };
  let jobs = [];
  try {
    for (const u of ['**/api/player/queue', '**/api/settings', '**/api/user/settings', '**/api/user/spotify', '**/api/admin/**', '**/api/feedback', '**/api/download', '**/api/library/track/**']) await page.route(u, guard);
    await page.route(/\/api\/jobs(\/|$|\?)/, (r) => (r.request().method() === 'GET' ? json(r, { jobs }) : guard(r)));

    // ── login form ──
    await wait(2500);
    await page.click('#loginBtn');
    check('an empty login says what is missing', /username and password/i.test(await text('#loginError')), await text('#loginError'));
    await page.fill('#loginUser', 'x'); await page.fill('#loginPass', 'x');
    await page.route('**/api/auth/login', async (r) => { await new Promise((f) => setTimeout(f, 1200)); await r.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>Bad gateway</body></html>' }); });
    await page.click('#loginBtn'); await wait(300);
    const busy = await text('#loginBtn');
    check('the button says it is working', /signing in/i.test(busy), busy);
    await page.waitForFunction(() => document.querySelector('#loginError').textContent, null, { timeout: 8000 });
    check('a 502 page reads as a sentence', /server is not responding/i.test(await text('#loginError')), await text('#loginError'));
    await shot('login-502');
    await page.unroute('**/api/auth/login');
    await page.route('**/api/auth/login', (r) => r.abort());
    await page.click('#loginBtn'); await wait(700);
    check('no network reads as a sentence', /can't reach the server/i.test(await text('#loginError')), await text('#loginError'));
    await page.unroute('**/api/auth/login');
    const a11y = await page.evaluate(() => [document.querySelector('#loginError').getAttribute('role'),
      document.querySelector('#loginUser').getAttribute('aria-label'), document.querySelector('#loginUser').getAttribute('autocapitalize'), document.querySelector('#loginPass').getAttribute('aria-label')]);
    check('the form is labelled and its error announced', a11y.every(Boolean), a11y.join(' / '));
    await login(); await wait(800);
    await modules();

    // ── Settings, not an admin ──
    let spotify = { connected: true, spotify_client_id: 'x' };
    await page.route('**/api/user/spotify', (r) => (r.request().method() === 'GET' ? json(r, spotify) : guard(r)));
    await goPage(page, 'settings');
    await page.evaluate(() => document.querySelectorAll('#pageSettings details.setting-section').forEach((d) => { d.open = true; }));
    await wait(1200);
    const ro = await page.evaluate(() => {
      const vis = (q) => document.querySelector(q).offsetParent !== null;
      return {
        hidden: !vis('#librarySection') && !vis('#downloadSourcesSection'),
        off: ['settingFormat', 'settingMethod', 'settingMaxConcurrent', 'settingSearchProvider', 'settingRecommendation', 'settingDlnaDevice', 'settingDlnaUrl', 'dlnaScanBtn'].filter((i) => !document.getElementById(i).disabled),
        own: !document.querySelector('#settingDeviceName').disabled && !document.querySelector('#settingOutputMode').disabled,
        notes: [...document.querySelectorAll('.setting-admin-note')].filter((e) => e.offsetParent).length,
      };
    });
    check('sections with nothing to show are hidden for a non-admin', ro.hidden);
    check('server settings are read-only for a non-admin, with the reason', !ro.off.length && ro.notes === 3, `still enabled: ${ro.off.join(', ') || 'none'}; notes ${ro.notes}`);
    check('… and the device settings are not', ro.own);
    const geo = await page.evaluate(() => {
      const w = [...document.querySelectorAll('#pageSettings .settings-group > .setting-section')].filter((e) => e.offsetParent).map((e) => Math.round(e.getBoundingClientRect().width));
      const g = [...document.querySelectorAll('#pageSettings .settings-group')].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect());
      return { w: [...new Set(w)], gaps: g.slice(1).map((r, i) => Math.round(r.top - g[i].bottom)) };
    });
    check('all settings cards have one width', geo.w.length === 1, geo.w.join(', '));
    check('all groups are spaced alike', geo.gaps.length === 2 && geo.gaps.every((g) => g === 28), geo.gaps.join(', '));
    const labels = await page.evaluate(() => {
      const all = [...document.querySelectorAll('#pageSettings .setting-input, #pageSettings .setting-select, #pageSettings .setting-range')];
      return { n: all.length, bare: all.filter((e) => !e.labels.length && !e.getAttribute('aria-label')).length };
    });
    check('every settings field has a label', labels.n > 40 && !labels.bare, `${labels.bare} of ${labels.n} without`);
    const ring = await page.evaluate(async () => {
      const i = document.querySelector('#settingHideSpotify'); i.focus({ focusVisible: true });
      await new Promise((f) => setTimeout(f, 300));
      return getComputedStyle(i.nextElementSibling).boxShadow;
    });
    check('a focused switch shows it', ring.includes('162, 230, 64'), ring);
    const dis = await page.evaluate(() => {
      const b = document.querySelector('#spotifyDisconnect'); return { shown: !!b.offsetParent, color: getComputedStyle(b).color, x: b.getBoundingClientRect().left - document.querySelector('#spotifyOAuth').getBoundingClientRect().left };
    });
    check('Disconnect is readable', dis.shown && dis.color === 'rgb(238, 238, 245)', dis.color);
    const words = await page.evaluate(() => ({
      hide: document.querySelector('#settingHideSpotify').closest('label').textContent.trim(),
      rec: [...document.querySelectorAll('#settingRecommendation option')].map((o) => o.value + '=' + o.textContent).join(' | '),
      ipc: document.querySelector('#appIpcStatus').offsetParent !== null,
      filled: [...document.querySelectorAll('#appDownloadButtons button')].filter((b) => getComputedStyle(b).backgroundColor === 'rgb(162, 230, 64)').length,
    }));
    check('the Spotify switch names what it hides', /spotify tab in library/i.test(words.hide), words.hide);
    check('recommendation sources name no dead service', !/last\.fm/i.test(words.rec) && /^combined=.*deezer=.*lastfm=/.test(words.rec), words.rec);
    check('no developer text outside the app', !words.ipc);
    check('one download button stands out', words.filled <= 1, `${words.filled} filled`);
    await page.locator('#spotifySection').scrollIntoViewIfNeeded(); await shot('settings-spotify');
    await page.evaluate(() => document.querySelector('#desktopAppSection').scrollIntoView()); await shot('settings-app');
    await page.evaluate(() => document.querySelector('#downloadsSection').scrollIntoView()); await shot('settings-downloads');

    answer = 500;
    const flip = await page.evaluate(() => { const c = document.querySelector('#settingHideSpotify'); const was = c.checked; c.click(); return was; });
    await wait(600);
    check('a switch that was not saved goes back and says so', (await page.isChecked('#settingHideSpotify')) === flip && /not saved/i.test(await toast()), await toast());
    answer = 200;

    // ── Downloads panel ──
    jobs = [{ id: 'j1', title: 'UX - Running', method: 'yt-dlp', format: 'flac', status: 'running', progress: 20 },
      { id: 'j2', title: 'UX - Failed', method: 'yt-dlp', format: 'flac', status: 'failed', error: 'HTTP 403' }];
    const openPanel = () => page.evaluate(() => [...document.querySelectorAll('#downloadsToggle, #bnavDownloads')].find((b) => b.offsetParent).click());
    await openPanel();
    await page.waitForSelector('.job-cancel', { timeout: 8000 });
    const size = await page.evaluate(() => ['.job-cancel', '.job-retry', '#clearHistory', '#panelClose'].map((q) => Math.round(document.querySelector(q).getBoundingClientRect().height)));
    check('the panel buttons are big enough to hit', size.every((h) => h >= 40), size.join(', '));
    await shot('downloads');
    await page.evaluate(() => { window.__c = document.querySelector('.job-cancel'); window.__c.focus(); });
    await wait(2800);
    check('an unchanged list is left alone', await page.evaluate(() => window.__c.isConnected && document.activeElement === window.__c));
    jobs = [{ ...jobs[0], progress: 40 }, jobs[1]];
    await wait(2800);
    check('a progress step keeps the focus on the job', await page.evaluate(() => !window.__c.isConnected && document.activeElement?.className === 'job-cancel'));
    await page.focus('.job-cancel');
    jobs = [{ ...jobs[0], status: 'cancelled' }, jobs[1]];
    await page.waitForFunction(() => !document.querySelector('.job-cancel'), null, { timeout: 8000 });
    const writes = saves.length;
    const at = await page.evaluate(() => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName);
    await page.keyboard.press('Enter'); await wait(400);
    check('Enter after a cancel does not restart the job', at === 'jobsList' && saves.length === writes, `focus ${at}; ${saves.slice(writes).join(', ') || 'no write'}`);
    await shot('downloads-cancelled');
    jobs = [{ ...jobs[0], status: 'running' }, jobs[1]];
    await page.waitForSelector('.job-cancel', { timeout: 8000 });
    answer = 500;
    await page.click('.job-cancel'); await wait(500);
    check('a failed cancel says so', /could not cancel/i.test(await toast()), await toast());
    await page.click('#clearHistory'); await wait(300);
    await page.click('.confirm-ok').catch(() => {}); await wait(500);   // Clear History asks first since uxr-shell (SHELL-6)
    check('a failed clear says so', /could not clear/i.test(await toast()), await toast());
    answer = 200;
    await page.click('#panelClose'); await wait(600);
    const st1 = await page.evaluate(() => history.state?.layer || '');
    check('✕ of the panel leaves no dead Back', st1 !== 'panel', `state ${st1 || 'none'}`);
    jobs = [];

    // ── track dialog ──
    await page.route('**/api/discover/resolve', (r) => json(r, { detail: 'nope' }, 404));
    const openItem = (item) => page.evaluate((i) => window.__t.downloads.openModal(i), item);
    await openItem({ name: 'Me Porto Bonito (Extended Mix)', artist: 'Bad Bunny', type: 'track', inLibrary: true });
    await page.waitForFunction(() => document.querySelector('#downloadModal').contains(document.activeElement), null, { timeout: 2500 }).catch(() => {});
    await page.waitForFunction(() => document.querySelector('#toastMsg')?.style.opacity !== '1', null, { timeout: 7000 }).catch(() => {});
    await wait(400);
    const own = await page.evaluate(() => {
      const q = (x) => document.querySelector(x); const cs = getComputedStyle(q('#modalDeleteTrack'));
      const t = q('#modalTitle'); const x = q('#modalClose').getBoundingClientRect(); const row = q('#modalAddQueue').getBoundingClientRect();
      return { form: !!q('.modal-download-panel').offsetParent, del: cs.backgroundColor, cover: q('#modalImg').getAttribute('src') || '',
        title: t.scrollHeight <= t.clientHeight + 1 && t.scrollWidth <= t.clientWidth + 1, clear: t.getBoundingClientRect().right <= x.left + 1,
        queue: Math.round(row.height), rows: new Set([...document.querySelectorAll('.modal-quick-row > *')].filter((e) => e.offsetParent).map((e) => { const r = e.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2); })).size, focus: q('#downloadModal').contains(document.activeElement), role: q('#downloadModal').getAttribute('role'), name: q('#downloadModal').getAttribute('aria-labelledby') };
    });
    check('an owned track offers no download form', !own.form);
    check('Delete is not the loudest button', own.del === 'rgba(0, 0, 0, 0)', own.del);
    check('no artwork shows the placeholder', own.cover.startsWith('data:image/'), own.cover.slice(0, 20) || 'no src');
    check('a long title is readable and clear of ✕', own.title && own.clear, JSON.stringify([own.title, own.clear]));
    check('Add to Queue stays on one line', own.queue <= 50 && own.rows <= (vp === 'phone' ? 2 : 1), `${own.queue} px, ${own.rows} rows`);
    check('it is a dialog and has the focus', own.role === 'dialog' && own.name === 'modalTitle' && own.focus, JSON.stringify([own.role, own.focus]));
    await shot('modal-owned');
    const held = await page.evaluate(() => !document.querySelector('#modalPlay').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })));
    check('the held Enter that opened it cannot press Play', held);
    await page.click('#modalClose'); await wait(600);
    const st2 = await page.evaluate(() => history.state?.layer || '');
    check('✕ of the dialog leaves no dead Back', st2 !== 'modal', `state ${st2 || 'none'}`);
    await openItem({ name: 'Nowhere', artist: 'Nobody', type: 'track' });
    await wait(900);
    check('nothing to download is not blamed on Spotify', /no download source/i.test(await text('#modalDownload')), await text('#modalDownload'));
    check('the form is back for a track not owned', await page.evaluate(() => !!document.querySelector('.modal-download-panel').offsetParent));
    await shot('modal-new');
    await page.keyboard.press('Escape'); await wait(600);

    // ── bottom nav on a narrow phone ──
    if (vp === 'phone') {
      for (const width of [320, 360]) {
        await page.setViewportSize({ width, height: 740 });
        const nav = await page.evaluate(() => {
          document.querySelector('#bnavNowPlaying').style.display = '';
          const bs = [...document.querySelectorAll('#bottomNav .bnav-btn')].filter((b) => b.offsetParent);
          const box = bs.map((b) => { const r = document.createRange(); r.selectNodeContents([...b.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())); const t = r.getBoundingClientRect(); return [t.left, t.right]; });
          return { n: bs.length, gap: Math.round(Math.min(...box.slice(1).map((b, i) => b[0] - box[i][1]))), right: Math.round(innerWidth - bs[bs.length - 1].getBoundingClientRect().right) };
        });
        check(`six nav entries fit at ${width}px`, nav.n === 6 && nav.gap >= (width === 320 ? 7 : 12) && nav.right >= 0, JSON.stringify(nav));
      }
      await shot('nav-360');
      await page.evaluate(() => { document.querySelector('#bnavNowPlaying').style.display = 'none'; });
      await page.setViewportSize({ width: 390, height: 844 });
    }

    // ── feedback, with a capture that never ends ──
    await page.route('**/vendor/snapdom.mjs*', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'export const snapdom = () => new Promise(() => {});' }));
    // Since uxr-shell the floating button exists only on a wide mouse-driven window; elsewhere
    // the report starts from Settings › Account and goes without a screenshot.
    const fabShown = await page.evaluate(() => { const f = document.querySelector('#feedbackFab'); return !!f && getComputedStyle(f).display !== 'none'; });
    if (fabShown) {
      await page.focus('#feedbackFab');
      await page.evaluate(() => document.querySelector('#feedbackFab').click());
      await wait(400);
      const lab = await page.evaluate(() => getComputedStyle(document.querySelector('#feedbackFab'), '::before').content);
      check('the feedback button says it is preparing', /preparing/i.test(lab), lab);
      await shot('feedback-busy');
    } else {
      await page.evaluate(() => { const b = document.querySelector('#accountFeedbackBtn'); b.focus(); b.click(); });
    }
    const up = await page.waitForSelector('.fb-submit', { timeout: 9000 }).then(() => true, () => false);
    check('the form opens although the capture hangs', up);
    if (up) {
      await page.click('.fb-submit'); await wait(200);
      check('an empty summary is pointed at', /add a short summary/i.test(await page.getAttribute('input.fb-title', 'placeholder')));
      await shot('feedback-empty');
      await page.fill('input.fb-title', 'draft');
      await page.mouse.click(5, 5); await wait(300);
      check('a tap outside keeps the draft', await page.evaluate(() => document.querySelector('input.fb-title')?.value === 'draft'));
      await page.click('.fb-cancel').catch(() => {}); await wait(500);
      check('focus returns to the feedback button', await page.evaluate((id) => document.activeElement?.id === id, fabShown ? 'feedbackFab' : 'accountFeedbackBtn'));
    }

    // ── the admin view, faked ──
    await page.route('**/api/auth/me', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...(await res.json()), is_admin: true } }); });
    await page.route('**/api/users', (r) => json(r, { users: [] }));
    await page.route('**/api/admin/disk-usage', (r) => json(r, { usage: [{ name: LONG, size_bytes: 5e10, file_count: 1234 }, { name: 'ux', size_bytes: 1e9, file_count: 3 }] }));
    await page.route('**/api/feedback', (r) => (r.request().method() === 'GET' ? json(r, { reports: [] }) : guard(r)));
    spotify = { connected: false };
    await page.reload({ waitUntil: 'load' }); await signedIn(); await wait(1500);
    await goPage(page, 'settings');
    await page.evaluate(() => ['librarySection', 'downloadsSection', 'diskUsageSection'].forEach((i) => { document.getElementById(i).open = true; }));
    await wait(1200);
    check('an admin still has every section and field', await page.evaluate(() => !!document.querySelector('#librarySection').offsetParent && !document.querySelector('#settingFormat').disabled && ![...document.querySelectorAll('.setting-admin-note')].some((e) => e.offsetParent)));
    const du = await page.evaluate(() => {
      const box = document.querySelector('#diskUsageList').getBoundingClientRect();
      return [...document.querySelectorAll('#diskUsageList .btn-delete-dir')].map((b) => Math.round(box.right - b.getBoundingClientRect().right));
    });
    check('a long folder name leaves Delete in reach', du.length === 2 && du.every((d) => d >= 0), du.join(', '));
    await page.evaluate(() => document.querySelector('#diskUsageSection').scrollIntoView()); await shot('disk-usage');
    answer = 500;
    await page.fill('#settingMaxConcurrent', '7'); await wait(900);
    check('a rejected save raises an error toast', /not saved/i.test(await toast()), await toast());
    await page.fill('#settingNavidromeUser', 'x');
    const pill = await page.waitForFunction(() => { const p = document.querySelector('#navidromeConnStatus'); return p.offsetParent && /err/.test(p.className) && p.textContent; }, null, { timeout: 2500 }).then((h) => h.jsonValue(), () => '');
    check('the Navidrome fields show their result', !!pill, pill);
    await wait(1800);
    check('… and the empty pill goes away', await page.evaluate(() => { const p = document.querySelector('#navidromeConnStatus'); return !p.offsetParent && !!p.className.match(/err|ok/); }));
    answer = 200;
    await page.unroute('**/api/auth/me');

    // ── reset asks first ──
    await page.evaluate(() => { document.querySelector('#desktopAppSection').open = true; localStorage.setItem('ms_dj_uxprobe', '1'); });
    await page.click('#clearCacheBtn'); await wait(1500);
    const asked = await page.evaluate(() => !!document.querySelector('.confirm-ok') && localStorage.getItem('ms_dj_uxprobe') === '1');
    check('resetting the device asks first', asked);
    if (asked) { await shot('reset'); await page.click('.confirm-cancel'); await wait(500); }
    check('… and Cancel keeps everything', await page.evaluate(() => localStorage.getItem('ms_dj_uxprobe') === '1' && !!localStorage.getItem('ms_token')));
    if (!asked) { await wait(2500); await login(); }

    // ── start while the server is down, then a real 401 ──
    let me = 502, asks = 0;
    await page.route('**/api/auth/me', (r) => { asks++; return me === 200 ? r.fallback() : r.fulfill({ status: me, contentType: 'text/html', body: '<html></html>' }); });
    await page.reload({ waitUntil: 'load' }); await wait(2500);
    const down = await page.evaluate(() => ({ token: !!localStorage.getItem('ms_token'), msg: document.querySelector('#loginDown')?.offsetParent ? document.querySelector('#loginDown').textContent.replace(/\s+/g, ' ').trim() : '', form: !!document.querySelector('#loginForm').offsetParent }));
    check('a 502 at start keeps the session', down.token);
    check('… and says the server is unreachable', /can't reach the server/i.test(down.msg) && !down.form, down.msg);
    await shot('server-down');
    if (down.token) {
      await page.focus('#loginRetry');
      const before = asks; await wait(8000);
      check('the automatic retry leaves the focus on the button', asks > before && await page.evaluate(() => document.activeElement?.id === 'loginRetry'), `${asks - before} retries`);
      me = 200;
      const back = await signedIn().then(() => true, () => false);
      check('the app opens by itself once the server answers', back, `${asks} requests`);
      const n = asks; await wait(6000);
      check('… and stops asking', asks === n, `${asks - n} more`);
      // A server that takes its time: a retry says so, a fresh start offers no login form.
      let release, held;
      const hold = () => { held = new Promise((f) => { release = f; }); };
      const slow = async (r) => { await held; await r.fallback().catch(() => {}); };
      me = 502;
      await page.reload({ waitUntil: 'load' }); await page.waitForSelector('#loginRetry', { timeout: 15000 });
      hold(); await page.route('**/api/auth/me', slow); me = 200;
      await page.click('#loginRetry'); await wait(300);
      const trying = await page.evaluate(() => { const x = document.querySelector('#loginRetry'); return [x.textContent, x.getAttribute('aria-busy'), document.activeElement === x].join(); });
      check('a retry the user asked for says it is running', trying === 'Trying…,true,true', trying);
      release(); await signedIn();
      hold();
      await page.reload({ waitUntil: 'load' }); await wait(3000);
      const start = await page.evaluate(() => ({ form: !!document.querySelector('#loginForm').offsetParent, lead: document.querySelector('#loginLead').offsetParent ? document.querySelector('#loginLead').textContent : '' }));
      check('a slow start says it is connecting and offers no login', !start.form && /connecting/i.test(start.lead), JSON.stringify(start));
      await shot('connecting');
      release();
      check('… and the app opens when the answer comes', await signedIn().then(() => true, () => false));
      await page.unroute('**/api/auth/me', slow);
      me = 401;
      await page.reload({ waitUntil: 'load' }); await wait(4000);
      check('a real 401 still signs out', await page.evaluate(() => !localStorage.getItem('ms_token') && !!document.querySelector('#loginForm').offsetParent));
    }
    check('no page errors', !s.errors.length, s.errors.slice(0, 3).join(' | '));
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e.message).split('\n')[0]); }
}
const failed = results.filter((r) => !r).length;
console.log(`\nux_settings: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
