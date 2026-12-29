// UX review 2026-12-29, shell package: one check (or a few) per fixed finding.
//
//   node tests/e2e/audit/uxr_shell.mjs [phone|tablet|desktop] [--tree]
//
// Account claude_test, device e2e-uxr-shell-<vp>. Nothing is written: every write this
// script could cause is answered here (password change, Clear History, user delete, the
// admin view is a faked /api/auth/me). The wrong-password login is faked too, so the run
// spends none of the login rate limit. Backend halves (SHELL-4 current password, SHELL-5
// error text, SHELL-6 scope) are pytest: tests/test_uxr_shell.py.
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
const skip = (name, why) => console.log(`SKIP  ${name}  — ${why}`);
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: `uxr-shell-${vp}`, worktree, login: false });
  const { page } = s;
  const wait = (ms) => page.waitForTimeout(ms);
  const text = (q) => page.evaluate((x) => (document.querySelector(x)?.textContent || '').trim(), q);
  const nativeDialogs = [];
  page.on('dialog', (d) => { nativeDialogs.push(d.message()); d.dismiss().catch(() => {}); });
  const writes = [];
  const guard = (r) => {
    if (r.request().method() === 'GET') return r.fallback();
    writes.push({ m: r.request().method(), p: new URL(r.request().url()).pathname, body: r.request().postData() });
    return json(r, { status: 'ok' });
  };
  let jobs = [];
  let jobsStatus = 200;
  let pwAnswer = 200;
  try {
    for (const u of ['**/api/player/queue', '**/api/settings', '**/api/user/settings', '**/api/admin/**', '**/api/feedback', '**/api/download', '**/api/feedback/**']) await page.route(u, guard);
    await page.route(/\/api\/jobs(\/|$|\?)/, (r) => (r.request().method() === 'GET'
      ? (jobsStatus === 200 ? json(r, { jobs }) : r.fulfill({ status: jobsStatus, contentType: 'text/plain', body: 'Bad Gateway' }))
      : guard(r)));
    // The admin view, faked: claude_test is not an admin and nothing admin-only is written.
    await page.route('**/api/auth/me', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...(await res.json()), is_admin: true } }); });
    await page.route('**/api/users', (r) => json(r, { users: [
      { username: USER, is_admin: true, allowed_formats: ['mp3'], allowed_methods: ['yt-dlp'] },
      { username: 'zz-uxr-shell-other', is_admin: false, allowed_formats: ['mp3', 'flac'], allowed_methods: ['yt-dlp', 'slskd', 'lidarr'] },
    ] }));
    await page.route(/\/api\/users\/[^/]+(\/.*)?$/, (r) => {
      const req = r.request();
      writes.push({ m: req.method(), p: new URL(req.url()).pathname, body: req.postData() });
      if (/\/password$/.test(req.url())) return pwAnswer === 200 ? json(r, { status: 'updated' }) : json(r, { detail: 'Current password is incorrect' }, pwAnswer);
      return json(r, { status: 'ok' });
    });

    // ── SHELL-12: a wrong password keeps the focus in the password field ──
    await page.waitForSelector('#loginUser'); await wait(2500);
    await page.route('**/api/auth/login', (r) => json(r, { detail: 'Invalid username or password' }, 401));
    await page.fill('#loginUser', USER); await page.fill('#loginPass', 'wrong-password');
    await page.click('#loginBtn');
    await page.waitForFunction(() => document.querySelector('#loginError').textContent, null, { timeout: 8000 });
    const foc = await page.evaluate(() => {
      const a = document.activeElement;
      return { id: a?.id || a?.tagName, sel: a && a.selectionStart === 0 && a.selectionEnd === a.value.length && a.value.length > 0 };
    });
    check('SHELL-12 a tapped Sign In with a wrong password leaves focus in the password field, selected', foc.id === 'loginPass' && foc.sel, JSON.stringify(foc));
    await page.unroute('**/api/auth/login');
    await page.fill('#loginPass', PASS);
    await page.click('#loginBtn');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#loginScreen')).display === 'none', null, { timeout: 30000 });
    await wait(1500);

    // ── SHELL-15: Log out / server version ──
    check('SHELL-15 the top bar says "Log out"', (await text('#logoutBtn')) === 'Log out', await text('#logoutBtn'));

    // ── SHELL-1: a nav switch opens the page at its top ──
    await page.evaluate(() => {
      const pad = document.createElement('div'); pad.id = 'uxrPad'; pad.style.height = '3000px';
      document.querySelector('#pageSearch').appendChild(pad);
      window.scrollTo(0, 900);
    });
    await wait(300);
    const before = await page.evaluate(() => Math.round(window.scrollY));
    await goPage(page, 'settings');
    const st = await page.evaluate(() => ({ y: Math.round(window.scrollY), top: Math.round(document.querySelector('#pageSettings .page-title').getBoundingClientRect().top) }));
    check('SHELL-1 Settings opened from a scrolled Search starts at its top', before > 300 && st.y === 0 && st.top >= 0, `search ${before} → settings scrollY ${st.y}, title at ${st.top}`);
    await page.goBack(); await wait(1200);
    const back = await page.evaluate(() => ({ page: document.querySelector('#pageSearch').style.display !== 'none', y: Math.round(window.scrollY) }));
    check('SHELL-1 Back returns to Search at its old place', back.page && back.y > 300, JSON.stringify(back));
    await page.evaluate(() => document.querySelector('#uxrPad')?.remove());
    await goPage(page, 'settings');

    const sv = await text('#serverVersion');
    check('SHELL-15 Account shows the server version', /^MusicSeeker \d+\.\d+(\.\d+)? \(server\)$/.test(sv), sv);
    const appVer = await text('#appCurrentVersion');
    check('SHELL-15 the App card shows no "Latest: v…" or "Update check failed" in a browser', !/^Latest: v|update check failed/i.test(appVer), appVer);

    // ── SHELL-4: change your own password ──
    await page.evaluate(() => { document.querySelector('#accountPasswordBox').open = true; });
    await page.fill('#accountPwCurrent', 'TestPass2026!');
    await page.fill('#accountPwNew', 'brand-new-pass');
    await page.fill('#accountPwRepeat', 'brand-new-typo');
    const n0 = writes.length;
    await page.click('#accountPwSave'); await wait(400);
    check('SHELL-4 two different new passwords are refused before any request', writes.length === n0 && /differ/i.test(await text('#accountPwStatus')), await text('#accountPwStatus'));
    await page.fill('#accountPwRepeat', 'brand-new-pass');
    pwAnswer = 403;
    await page.click('#accountPwSave'); await wait(1500);
    check('SHELL-4 a wrong current password is said and the session stays', /current password is wrong/i.test(await text('#accountPwStatus'))
      && await page.evaluate(() => !!localStorage.getItem('ms_token')), await text('#accountPwStatus'));
    pwAnswer = 200;
    await page.click('#accountPwSave'); await wait(1500);
    const pw = writes.filter((w) => /\/password$/.test(w.p)).pop();
    const body = pw ? JSON.parse(pw.body || '{}') : {};
    check('SHELL-4 the change sends the current and the new password for the signed-in user', pw && pw.p === `/api/users/${USER}/password`
      && body.current_password === 'TestPass2026!' && body.new_password === 'brand-new-pass', pw ? `${pw.p} ${Object.keys(body).join(',')}` : 'no request');
    check('SHELL-4 success is said and the fields are emptied', /password changed/i.test(await text('#accountPwStatus'))
      && await page.evaluate(() => !document.querySelector('#accountPwCurrent').value), await text('#accountPwStatus'));

    // ── SHELL-14: admin user management ──
    await page.evaluate(() => { const d = document.querySelector('#usersSection'); d.open = true; d.scrollIntoView(); });
    await page.waitForSelector('#usersList .user-row', { timeout: 8000 });
    await wait(500);
    const um = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#usersList .user-row')].find((r) => r.textContent.includes('zz-uxr-shell-other'));
      const btns = [...row.querySelectorAll('button')].map((b) => ({ t: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) }));
      const box = document.querySelector('#newIsAdmin').getBoundingClientRect();
      return { btns, adminBox: Math.round(box.width), tags: row.textContent, coarse: matchMedia('(pointer: coarse)').matches };
    });
    const touch = vp !== 'desktop';
    check('SHELL-14 Edit / Reset password / Delete are labelled buttons', ['Edit', 'Reset password', 'Delete'].every((t) => um.btns.some((b) => b.t === t)), um.btns.map((b) => b.t).join(', '));
    check('SHELL-14 … of at least 40 px on a touch screen', !touch || um.btns.every((b) => b.h >= 40), `${um.btns.map((b) => b.h).join(', ')}; pointer coarse=${um.coarse}`);
    check('SHELL-14 the Admin checkbox sits by its label', um.adminBox < 40, `${um.adminBox} px wide`);
    check('SHELL-14 Lidarr is named as such', /Lidarr \(torrents\)/.test(um.tags) && !/Torrent/.test(um.tags), um.tags.replace(/\s+/g, ' ').slice(0, 120));
    await page.evaluate(() => [...document.querySelectorAll('#usersList .user-perm-edit')].find((b) => b.textContent.trim() === 'Edit' && b.dataset.username === 'zz-uxr-shell-other').click());
    await page.waitForSelector('#epSave', { timeout: 8000 });
    const dlg = await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
      const { store } = await import(`/static/js/store.js${new URL(src).search}`);
      const tips = [...document.querySelectorAll('.modal .perm-check')].map((l) => l.title).join(' | ');
      return { stack: store.dialogStack.length, tips };
    });
    check('SHELL-14 the permissions dialog is on the dialog stack', dlg.stack === 1, `dialogStack ${dlg.stack}`);
    check('SHELL-14 the method tooltips are English', !/[ěščřžýáíéůú]/i.test(dlg.tips) && /YouTube/.test(dlg.tips), dlg.tips);
    await page.keyboard.press('Escape'); await wait(600);
    check('SHELL-14 Escape closes the permissions dialog', !(await page.$('#epSave')));
    await page.evaluate(() => [...document.querySelectorAll('#usersList .btn-delete-user')][0].click());
    const conf = await page.waitForSelector('.confirm-cancel', { timeout: 5000 }).then(() => true, () => false);
    const confText = conf ? await page.evaluate(() => document.querySelector('.confirm-cancel').closest('.modal-overlay').textContent) : '';
    check('SHELL-14 Delete user asks in the app confirm and says what is lost', conf && !nativeDialogs.length && /likes/i.test(confText), confText.slice(0, 100));
    if (conf) { await page.click('.confirm-cancel'); await wait(500); }
    check('SHELL-14 … and Cancel deletes nothing', !writes.some((w) => w.m === 'DELETE' && /\/api\/users\//.test(w.p)));
    await page.evaluate(() => [...document.querySelectorAll('#usersList .user-pw-reset')][0].click());
    await page.waitForSelector('.input-modal-field', { timeout: 5000 });
    await page.fill('.input-modal-field', 'reset-pass-123');
    await page.click('.input-modal-ok'); await wait(1200);
    const rs = writes.filter((w) => /\/password$/.test(w.p)).pop();
    const rb = rs ? JSON.parse(rs.body || '{}') : {};
    check('SHELL-4 an admin resets another user\u2019s password without theirs', rs && rs.p === '/api/users/zz-uxr-shell-other/password' && rb.new_password === 'reset-pass-123' && !('current_password' in rb), rs ? rs.p : 'no request');

    // ── Feedback button (SEARCH-5 / LIBRARY-15 / VISUAL-17 / SHELL-19) ──
    const fab = await page.evaluate(() => { const f = document.querySelector('#feedbackFab'); return !!f && getComputedStyle(f).display !== 'none'; });
    check(`feedback: the floating button is ${touch ? 'hidden on a touch screen' : 'kept on a wide mouse window'}`, touch ? !fab : fab);
    await page.evaluate(() => { const b = document.querySelector('#accountFeedbackBtn'); b.scrollIntoView(); b.click(); });
    const fb = await page.waitForSelector('.fb-submit', { timeout: 5000 }).then(() => true, () => false);
    const where = fb ? await text('.fb-where') : '';
    check('feedback: Settings › Account opens the report form, which says where it goes', fb && /GitHub/.test(where), where);
    if (fb) { await page.click('.fb-cancel'); await wait(500); }
    check('feedback: nothing was sent', !writes.some((w) => /\/api\/feedback/.test(w.p)));

    // ── SHELL-6: Clear History ──
    jobs = [{ id: 'uxr-j1', title: 'UXR - Mine', method: 'yt-dlp', format: 'mp3', status: 'failed', error: 'x', username: USER },
      { id: 'uxr-j2', title: 'UXR - Theirs', method: 'yt-dlp', format: 'mp3', status: 'done', username: 'zz-uxr-shell-other' }];
    await page.evaluate(() => [...document.querySelectorAll('#downloadsToggle, #bnavDownloads')].find((b) => b.offsetParent).click());
    await page.waitForSelector('.job-retry', { timeout: 8000 });
    await wait(500);
    check('SHELL-6 Clear History shows when you have finished downloads', await page.evaluate(() => getComputedStyle(document.querySelector('#clearHistory')).display !== 'none'));
    await page.click('#clearHistory');
    const cc = await page.waitForSelector('.confirm-cancel', { timeout: 5000 }).then(() => true, () => false);
    const ccText = cc ? await page.evaluate(() => document.querySelector('.confirm-cancel').closest('.modal-overlay').textContent) : '';
    check('SHELL-6 it asks first, counting only your own, and tells an admin others stay', cc && /Remove 1 finished download\b/.test(ccText) && /other users/i.test(ccText), ccText.slice(0, 140));
    if (cc) { await page.click('.confirm-cancel'); await wait(500); }
    check('SHELL-6 Cancel clears nothing', !writes.some((w) => w.m === 'DELETE' && w.p === '/api/jobs'));
    jobs = [jobs[1]];
    await wait(2800);
    check('SHELL-6 with nothing of yours finished, the button hides', await page.evaluate(() => getComputedStyle(document.querySelector('#clearHistory')).display === 'none'));

    // ── SHELL-9: load errors say why and offer Try again ──
    jobsStatus = 502;
    await page.waitForSelector('#jobsList .jobs-error', { timeout: 8000 }).catch(() => {});
    const je = await page.evaluate(() => { const b = document.querySelector('#jobsList .jobs-error'); return b ? { t: b.textContent, btn: !!b.querySelector('button') } : null; });
    check('SHELL-9 a failing downloads list says why in a sentence, with Try again', je && !/Bad Gateway/.test(je.t) && /not answering/.test(je.t) && je.btn, je ? je.t : 'no box');
    jobsStatus = 200;
    await page.click('#panelClose'); await wait(600);
    await page.route('**/api/discover/tags**', (r) => r.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' }));
    await goPage(page, 'discover');
    await page.waitForSelector('#tagCloud .error-state', { timeout: 8000 }).catch(() => {});
    const de = await page.evaluate(() => { const b = document.querySelector('#tagCloud .error-state'); return b ? { t: b.textContent, btn: !!b.querySelector('button') } : null; });
    check('SHELL-9 Discover genres: a sentence, not "Bad Gateway", and Try again', de && !/Bad Gateway/.test(de.t) && de.btn, de ? de.t : 'no error state');
    await page.unroute('**/api/discover/tags**');
    if (de && de.btn) {
      await page.click('#tagCloud .error-state button');
      const ok = await page.waitForSelector('#tagCloud .tag-chip', { timeout: 20000 }).then(() => true, () => false);
      check('SHELL-9 … and Try again loads them', ok);
    }

    if (worktree) skip('SHELL-5 a failed job reads as a sentence', 'server-side text; --tree talks to the deployed backend — tests/test_uxr_shell.py covers it');

    check('no native alert/confirm was used', !nativeDialogs.length, nativeDialogs.join(' | '));
    check('no page errors', !s.errors.length, s.errors.slice(0, 3).join(' | '));
  } finally {
    await s.browser.close();
  }
}

for (const vp of viewports) {
  try { await run(vp); } catch (e) { check(`${vp}: the run finished`, false, String(e.message).split('\n')[0]); }
}
const failed = results.filter((r) => !r).length;
console.log(`\nuxr_shell: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
