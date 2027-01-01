// Updates of the installed app: the strip at the top and Settings → App, with the native side
// (Tauri commands, Android bridge) and GitHub faked. Writes nothing on the server.
//   node tests/e2e/audit/app_update.mjs [--tree]
import pw from '/home/lucas/music-seeker/node_modules/playwright/index.js';
import { serveWorktree, URL as BASE } from '/home/lucas/music-seeker/tests/e2e/audit/helpers.mjs';
const TREE = process.argv.includes('--tree') ? (process.env.MS_TREE || '/home/lucas/music-seeker') : null;
const SHOTS = process.env.MS_SHOTS || null;
const SHA = 'a'.repeat(64);
const DL = 'https://github.com/lucashanak/music-seeker/releases/download/v9.9.9/';
const FILES = ['MusicSeeker.dmg', 'MusicSeeker.apk', 'MusicSeeker-linux', 'MusicSeeker-manjaro-x86_64.pkg.tar.zst'];
const release = (files = FILES, tag = 'v9.9.9') => ({ tag_name: tag, assets: files.map((name) => ({ name, size: 3672099, digest: 'sha256:' + SHA, browser_download_url: DL + name })) });
const UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 17; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0 Mobile Safari/537.36',
};
let passed = 0, failed = 0;
const check = (name, ok, got = '') => { ok ? passed++ : failed++; console.log(ok ? 'PASS ' : 'FAIL ', name, ok ? '' : '— ' + JSON.stringify(got)); };
const b = await pw.chromium.launch();

// shell: 'tauri' | 'android' | 'android-old' | null (a browser)
async function start(ua, shell, rel = release(), vp = { width: 1280, height: 800 }) {
  const c = await b.newContext({ viewport: vp, userAgent: UA[ua] });
  if (TREE) await serveWorktree(c, TREE);
  const p = await c.newPage();
  p.gh = { body: rel, status: 200, n: 0 };
  await p.route('https://api.github.com/**', (r) => { p.gh.n++; return r.fulfill({ status: p.gh.status, json: p.gh.body, headers: { 'access-control-allow-origin': '*' } }); });
  await p.addInitScript((shell) => {
    window.__calls = [];
    if (shell === 'tauri') {
      window.__TAURI__ = { core: { invoke: (cmd, args) => {
        window.__calls.push([cmd, args]);
        if (!/^install_/.test(cmd)) return Promise.resolve('https://server');
        return new Promise((res, rej) => { window.__done = res; window.__fail = rej; });
      } } };
    } else if (shell) {
      window.AndroidBridge = { installApk: (u) => window.__calls.push(['installApk', u]) };
      if (shell === 'android') window.AndroidBridge.installApkChecked = (u, s) => window.__calls.push(['installApkChecked', u, s]);
    }
  }, shell);
  await p.goto(BASE + (shell ? '/?app_version=1.12.23' : '/'), { waitUntil: 'load' });
  await p.waitForFunction(() => window.__msBooted, null, { timeout: 40000 });
  // The strip lives in the signed-in app; its content does not depend on the account.
  await p.evaluate(() => { document.querySelector('#loginScreen').style.display = 'none'; document.querySelector('#appContainer').style.display = ''; });
  await p.waitForTimeout(500);
  return p;
}
const bar = (p) => p.evaluate(() => {
  const h = document.querySelector('#appUpdateBar'); const r = h.getBoundingClientRect();
  return { shown: r.height > 0, text: h.querySelector('.app-update-text')?.textContent || '', buttons: [...h.querySelectorAll('button')].map((x) => x.textContent),
    pct: h.querySelector('.app-update-fill')?.style.width, track: (h.querySelector('.app-update-track')?.getBoundingClientRect().height || 0) > 0,
    fits: document.documentElement.scrollWidth <= innerWidth, line: document.querySelector('#appCurrentVersion').textContent };
});
const press = (p, label) => p.click(`#appUpdateBar button:text-is("${label}")`);
const calls = (p) => p.evaluate(() => window.__calls.filter((c) => /install|open_ext/.test(c[0])));
const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: `${SHOTS}/upd-${n}.png` }); };

async function mac() {
  const p = await start('mac', 'tauri'); let s = await bar(p);
  check('mac: offered at start with the size', s.shown && s.text === 'Update v9.9.9 available (3.5 MB)' && s.buttons.join() === 'Install,✕', s);
  await shot(p, 'mac-offer');
  await press(p, 'Install');
  await p.evaluate(() => window._appUpdateProgress(42, 'Downloading 1.5 / 3.5 MB')); s = await bar(p);
  check('mac: progress is shown and nothing else can be pressed', s.text === 'Downloading 1.5 / 3.5 MB' && s.pct === '42%' && s.track && !s.buttons.length, s);
  await shot(p, 'mac-progress');
  check('mac: the command is called once, with the address older apps need', JSON.stringify(await calls(p)) === JSON.stringify([['install_macos_update', { url: DL + 'MusicSeeker.dmg' }]]), await calls(p));
  await p.evaluate(() => window.__fail('The download is damaged (checksum mismatch)')); await p.waitForTimeout(100); s = await bar(p);
  check('mac: a failure says why and offers Retry and the browser', /damaged/.test(s.text) && s.buttons.join() === 'Open in browser,Retry,✕', s);
  await shot(p, 'mac-error');
  await press(p, 'Open in browser'); await press(p, 'Retry'); const all = await calls(p);
  check('mac: both buttons work', all[1]?.[0] === 'open_external' && /latest\/download\/MusicSeeker\.dmg$/.test(all[1][1].url) && all[2]?.[0] === 'install_macos_update', all);
  await p.context().close();
}
async function linux() {
  const p = await start('linux', 'tauri'); let s = await bar(p);
  check('linux: offered without a size', s.shown && s.text === 'Update v9.9.9 available', s);
  await press(p, 'Install'); await p.evaluate(() => window.__done('installer')); await p.waitForTimeout(100); s = await bar(p);
  check('linux: the package installer is announced and can be opened again', /restart the app/.test(s.text) && s.buttons.join() === 'Retry,✕', s);
  await p.context().close();
}
async function android(shell, vp) {
  const p = await start('android', shell, release(), vp); let s = await bar(p);
  check(`${shell}: offered, nothing sticks out`, s.shown && s.fits && /3\.5 MB/.test(s.text), s);
  await shot(p, shell);
  await press(p, 'Install'); const c = (await calls(p))[0];
  check(`${shell}: the APK goes to the app` + (shell === 'android' ? ' with its checksum' : ''), JSON.stringify(c) === JSON.stringify(shell === 'android' ? ['installApkChecked', DL + 'MusicSeeker.apk', SHA] : ['installApk', DL + 'MusicSeeker.apk']), c);
  await p.evaluate(() => window._apkProgress(100, 'Installing...')); s = await bar(p);
  check(`${shell}: a closed installer can be opened again`, /Try again/.test(s.text) && s.buttons.includes('Retry'), s);
  await press(p, 'Retry'); await p.evaluate(() => window._apkProgress(-1, 'Failed: no network')); s = await bar(p);
  check(`${shell}: a failure is said`, s.text === 'Update failed: no network', s);
  await p.context().close();
}
async function dismissAndCheck() {
  const p = await start('mac', 'tauri'); await press(p, '✕');
  check('✕ hides the strip', !(await bar(p)).shown);
  await p.reload({ waitUntil: 'load' }); await p.waitForFunction(() => window.__msBooted);
  await p.evaluate(() => { document.querySelector('#loginScreen').style.display = 'none'; document.querySelector('#appContainer').style.display = ''; }); await p.waitForTimeout(500);
  check('…also after a reload', !(await bar(p)).shown);
  const ask = async () => { await p.evaluate(() => document.querySelector('#appCheckUpdateBtn').click()); await p.waitForTimeout(400); return bar(p); };
  let s = await ask(); check('Check for updates brings it back', s.shown, s);
  await press(p, '✕'); p.gh.body = release(FILES, 'v1.12.23'); s = await ask();
  check('the latest version is said', !s.shown && /App v1\.12\.23 · this is the latest version/.test(s.line), s);
  p.gh.status = 403; s = await ask(); check('a failed check is said, not "up to date"', /check failed: GitHub is limiting/.test(s.line), s);
  p.gh.status = 200; p.gh.body = release(['MusicSeeker-linux']); s = await ask();
  check('a release still being built is said and not offered', !s.shown && /still being built/.test(s.line), s);
  p.gh.status = 403; await p.evaluate(() => document.querySelector('#appDownloadButtons button').click()); await p.waitForTimeout(400); s = await bar(p);
  check('installing from Settings without GitHub says why', /Update failed: GitHub is limiting/.test(s.text), s);
  p.gh.status = 200; p.gh.body = release(); await press(p, 'Retry'); await p.waitForTimeout(400);
  check('…and Retry then installs', (await calls(p)).some((c) => c[0] === 'install_macos_update'), await calls(p));
  await p.context().close();
}
async function reloaded() {
  const p = await start('mac', 'tauri'); await p.evaluate(() => window._appUpdateProgress(30, 'Downloading 1.0 / 3.5 MB')); const s = await bar(p);
  check('a page reloaded during an update shows it instead of offering it again', s.track && !s.buttons.length, s);
  await p.context().close();
}
async function comeBack() {
  const p = await start('android', 'android', release(FILES, 'v1.12.23'), { width: 390, height: 844 });
  const back = async (hours) => { await p.evaluate((h) => { const now = Date.now; Date.now = () => now() + h * 3600_000; document.dispatchEvent(new Event('visibilitychange')); }, hours); await p.waitForTimeout(400); return bar(p); };
  p.gh.body = release(); const n = p.gh.n;
  let s = await back(5); check('coming back after 5 hours does not ask', p.gh.n === n && !s.shown, [p.gh.n, s]);
  p.gh.status = 500; s = await back(2); check('coming back after 7 hours asks', p.gh.n === n + 1 && !s.shown, [p.gh.n, s]);
  await back(0.1); check('a failed check is not repeated within 10 minutes', p.gh.n === n + 1, p.gh.n);
  p.gh.status = 200; s = await back(0.1); check('...but is after them, and the update is offered', p.gh.n === n + 2 && s.shown, [p.gh.n, s]);
  await p.context().close();
}
async function browser() {
  const p = await start('linux', null); const s = await bar(p);
  check('a browser is never offered an update', !s.shown && /latest app v9\.9\.9/.test(s.line) && await p.evaluate(() => document.querySelector('#appCheckUpdateBtn').hidden && document.querySelectorAll('#appDownloadButtons button').length === 4), s);
  await p.context().close();
}
await Promise.all([mac(), linux(), android('android', { width: 390, height: 844 }), android('android-old', { width: 320, height: 640 }), dismissAndCheck(), reloaded(), comeBack(), browser()]);
await b.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
