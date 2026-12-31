// The Android app's window is already clear of the system bars; a WebView that reports them as
// safe area too must not add the space a second time. The browser keeps its safe area.
//   node tests/e2e/audit/android_insets.mjs [--tree]     (MS_TREE = the tree to serve)
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TREE = process.argv.includes('--tree') && (process.env.MS_TREE || join(dirname(fileURLToPath(import.meta.url)), '../../..'));
const URL_ = process.env.MS_URL || 'http://192.168.1.25:8090';
const UA = 'Mozilla/5.0 (Linux; Android 16; Pixel; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36';
let ok = 0, bad = 0;
const check = (n, v, x) => { v ? ok++ : bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${n}${v ? '' : '  ' + JSON.stringify(x)}`); };
const browser = await chromium.launch();
for (const app of [true, false]) {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 900 }, ...(app ? { userAgent: UA } : {}) });
  if (app) await ctx.addInitScript(() => { window.AndroidBridge = {}; });
  const page = await ctx.newPage();
  if (TREE) await page.route(/\/$|\/static\/css\//, (r) => {
    const p = new URL(r.request().url()).pathname;
    return r.fulfill({ body: readFileSync(join(TREE, p === '/' ? 'static/index.html' : p)), contentType: p === '/' ? 'text/html' : 'text/css' });
  });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 40, bottom: 48 } });
  await page.goto(URL_ + '/');
  const m = await page.evaluate(() => {
    document.body.classList.add('player-active');
    document.querySelector('#appContainer').style.display = 'block';
    const h = (s) => document.querySelector(s).getBoundingClientRect();
    return { bar: h('#playerBar').height, gap: h('#playerBar').top - h('#bottomNav').bottom, pad: getComputedStyle(document.querySelector('#bottomNav')).paddingBottom };
  });
  if (app) check('app: bar 68 px, no space under the tabs', m.bar === 68 && m.pad === '0px' && Math.abs(m.gap) <= 1, m);
  else check('browser: the safe area is kept', m.bar === 116 && m.pad === '48px', m);
  if (process.env.MS_SHOTS) await page.screenshot({ path: join(process.env.MS_SHOTS, `insets-${app ? 'app' : 'web'}.png`) });
  await ctx.close();
}
await browser.close();
console.log(`${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
