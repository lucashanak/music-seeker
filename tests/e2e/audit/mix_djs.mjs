// Přejímka: DJs ve vyhledávání mixů, stránka DJe a "New from DJs you follow".
// DJ search → DJ page → ▶ na řádku → zpět, feed ve Library › Mixes, hlavní přepínač
// automatického stahování. Tři viewporty (phone 390x844, tablet 1024x768, desktop 1280x900).
//
//   node tests/e2e/audit/mix_djs.mjs [--tree] [--vp=phone,tablet,desktop]
//        # sítě mixů (/api/mixes/djs, /dj/…/uploads, /feed, /prefs, /search, /follows) jsou
//        # FALŠOVANÉ přes page.route; s --tree se stránce servírují soubory ze stromu
//        # (proti produkci musí PADAT: nezná tlačítka ani endpointy).
//   MS_URL=http://127.0.0.1:18094 node tests/e2e/audit/mix_djs.mjs --real
//        # SKUTEČNÝ backend stromu (remote_backend.sh start) a skutečné weby: DJ search, DJ page,
//        # stránkování, follow, feed. Nic se nepřehrává ani nestahuje; follow se na konci zruší.
import { open, makeReport } from './helpers.mjs';

const args = process.argv.slice(2);
const worktree = args.includes('--tree') ? (process.env.MS_TREE || process.cwd()) : null;
const real = args.includes('--real');
const vpArg = args.find((a) => a.startsWith('--vp='));
const VPS = vpArg ? vpArg.slice(5).split(',') : ['phone', 'tablet', 'desktop'];
const rep = makeReport(real ? 'mix_djs (real backend)' : 'mix_djs');
const check = (name, ok, detail) => rep.check(name, '', ok, detail);

const R = (o) => ({ source: 'mixcloud', source_label: 'Mixcloud', duration: 3600, kbps: 192, quality_label: 'AAC 192', quality_known: true,
  uploader: 'DJ Alexy', uploader_id: 'alexy', uploader_url: 'https://www.mixcloud.com/alexy/', thumbnail: '', in_library: false, also: [], date: '2026-11-20', ...o });
const SEARCH = {
  sources: ['soundcloud', 'youtube', 'mixcloud', 'hearthis'], counts: {}, errors: {}, page: 1, done: true,
  results: [
    R({ title: 'Alpha set', url: 'https://www.mixcloud.com/alexy/alpha/' }),
    R({ title: 'Beta from sc', url: 'https://soundcloud.com/scdj/beta', source: 'soundcloud', source_label: 'SoundCloud', uploader: 'SC Zouker', uploader_id: 'scdj', uploader_url: 'https://soundcloud.com/scdj' }),
    R({ title: 'Gamma yt', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', source: 'youtube', source_label: 'YouTube', uploader: 'Chan', uploader_id: 'UC' + 'a'.repeat(22), uploader_url: '' }),
  ],
};
const DJS = { djs: [
  { source: 'mixcloud', source_label: 'Mixcloud', user_id: 'alexy', name: 'DJ Alexy', image: '', url: 'https://www.mixcloud.com/alexy/', followers: 1111, uploads: 809 },
  { source: 'hearthis', source_label: 'hearthis.at', user_id: 'alexyht', name: 'dj alexy', image: '', url: 'https://hearthis.at/alexyht/', followers: 30, uploads: 24 },
  { source: 'hearthis', source_label: 'hearthis.at', user_id: 'other', name: 'Other DJ', image: '', url: 'https://hearthis.at/other/', followers: 2, uploads: 4 },
], errors: {} };
const up = (n, o = {}) => R({ title: `Upload ${n}`, url: `https://www.mixcloud.com/alexy/up-${n}/`, uploader_id: 'alexy', date: `2026-11-${String(20 - n).padStart(2, '0')}`, ...o });
const PAGES = {
  1: { results: [up(1), up(2, { kbps: 64, quality_label: 'AAC 64' }), up(3), up(4, { duration: 600 })], page: 1, done: false },
  // page 2 repeats Upload 1: the DJ uploaded in between and the offsets shifted
  2: { results: [up(1), up(5), up(6)], page: 2, done: true },
};
const FEED_ITEMS = [
  R({ title: 'Feed newest', url: 'https://www.mixcloud.com/alexy/feed-1/', date: '2026-11-28' }),
  R({ title: 'Feed older', url: 'https://soundcloud.com/scdj/feed-2', source: 'soundcloud', source_label: 'SoundCloud', uploader: 'SC Zouker', uploader_id: 'scdj', date: '2026-11-10' }),
];
const FOLLOW = { source: 'mixcloud', user_id: 'alexy', name: 'DJ Alexy', image: '', url: 'https://www.mixcloud.com/alexy/', auto_download: true, min_kbps: 0, min_minutes: 0 };
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const NAV = (p) => `.bnav-btn[data-page="${p}"], .nav-btn[data-page="${p}"]`;

async function onViewport(vp) {
  const tag = `[${vp}]`;
  const s = await open({ viewport: vp, device: 'mixdjs', worktree });
  const { page } = s;
  const st = { follows: [], feedCalls: 0, feedPending: 1, feedStuck: false, deletes: [], djPages: [], djSearch: 0, followPosts: [], prefsPuts: [], streams: [], checks: 0 };
  await page.route('**/api/mixes/follows', async (r) => {
    const m = r.request().method();
    if (m === 'GET') return json(r, { follows: st.follows });
    if (m === 'POST') { const b = JSON.parse(r.request().postData()); st.followPosts.push(b); st.follows.push({ ...FOLLOW, ...b, auto_download: false }); return json(r, st.follows.at(-1)); }
    return r.continue();
  });
  await page.route('**/api/mixes/follows/*/*', (r) => {
    if (r.request().method() !== 'DELETE') return r.continue();
    const [, , , , source, uid] = new URL(r.request().url()).pathname.split('/');
    st.deletes.push(`${source}/${uid}`);
    st.follows = st.follows.filter((f) => !(f.source === source && f.user_id === uid));
    return json(r, { status: 'unfollowed' });
  });
  await page.route('**/api/mixes/follows/check', (r) => { st.checks++; return json(r, { status: 'disabled', checked: 0, queued: [], errors: {} }); });
  await page.route('**/api/mixes/search**', (r) => json(r, SEARCH));
  await page.route('**/api/mixes/djs**', (r) => { st.djSearch++; return json(r, DJS); });
  await page.route('**/api/mixes/dj/**', (r) => {
    const u = new URL(r.request().url());
    const p = Number(u.searchParams.get('page') || 1);
    st.djPages.push(u.pathname + '?page=' + p);
    return json(r, PAGES[p] || { results: [], page: p, done: true });
  });
  await page.route('**/api/mixes/feed**', (r) => {
    st.feedCalls++;
    const pending = st.feedStuck ? 2 : st.feedPending; st.feedPending = 0;
    return json(r, { items: FEED_ITEMS, pending, following: st.follows.length, errors: {} });
  });
  await page.route('**/api/mixes/prefs', (r) => {
    if (r.request().method() === 'PUT') { const b = JSON.parse(r.request().postData()); st.prefsPuts.push(b); return json(r, { auto_download_new: b.auto_download_new }); }
    return json(r, { auto_download_new: true });
  });
  await page.route('**/api/mixes/library', (r) => json(r, { djs: [], count: 0, total_size: 0 }));
  await page.route('**/api/player/mix-stream?*', (r) => { st.streams.push(new URL(r.request().url()).searchParams.get('url')); return r.fulfill({ status: 404, body: 'no' }); });
  await page.route('**/api/download', (r) => json(r, { id: 'x', status: 'queued' }));
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${tag} ${name}`, false, String(e.message || e).split('\n')[0]); } };
  const vis = (sel) => page.evaluate((x) => { const e = document.querySelector(x); return !!e && e.offsetParent !== null; }, sel);
  const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const histLen = () => page.evaluate(() => history.length);
  const goSearchMixes = async () => {
    await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('search'));
    await page.click('.type-btn[data-type="mix"]');
    await page.fill('#searchInput', 'zouk');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#searchResults .mix-row', { timeout: 10000 });
    await page.waitForSelector('#mixSearchViewDjs .mix-djcard', { timeout: 10000 });
  };
  try {
    await page.evaluate(() => { try { localStorage.removeItem('ms_mix_filters'); localStorage.removeItem('ms_search_claude_test'); } catch {} });
    await page.waitForSelector('#searchInput');

    // ── 1. DJ search ──
    await step('DJ search: a DJs row above the mix results', async () => {
      await goSearchMixes();
      const info = await page.evaluate(() => {
        const row = document.querySelector('#mixSearchViewDjs'), first = document.querySelector('#searchResults .mix-row');
        const cards = [...document.querySelectorAll('#mixSearchViewDjs .mix-djcard')].map((c) => ({
          name: c.querySelector('.mix-djcard-name')?.textContent, meta: c.querySelector('.mix-djcard-meta')?.textContent,
          also: c.querySelector('.mix-also')?.textContent || '', follow: c.querySelector('[data-act="follow"]')?.textContent.trim(),
        }));
        return { above: row.getBoundingClientRect().bottom <= first.getBoundingClientRect().top + 1, title: row.querySelector('.mix-djs-title')?.textContent, cards };
      });
      const names = info.cards.map((c) => c.name);
      check(`${tag} DJs row sits above the first mix row, titled "DJs"`, info.above && info.title === 'DJs', JSON.stringify({ above: info.above, title: info.title }));
      check(`${tag} the sites' DJs and the uploaders of the results are there (SC Zouker, Chan come from the results)`,
        ['DJ Alexy', 'Other DJ', 'SC Zouker', 'Chan'].every((n) => names.includes(n)), names.join(' | '));
      const alexy = info.cards.find((c) => c.name === 'DJ Alexy');
      check(`${tag} same name on two sites folds into one card with "Also on hearthis.at"; the bigger audience is the card`,
        !!alexy && names.filter((n) => /alexy/i.test(n)).length === 1 && /hearthis\.at/.test(alexy.also) && /1,111 followers · 809 mixes/.test(alexy.meta), JSON.stringify(alexy));
      check(`${tag} DJ search asked once for this search, and no side scroll`, st.djSearch === 1 && await noSideScroll(), `djSearch=${st.djSearch}`);
    });

    // ── 2. Follow from a DJ card ──
    await step('Follow on a DJ card posts the DJ and turns into "Following"', async () => {
      await page.click('#mixSearchViewDjs .mix-djcard:has(.mix-djcard-name:text-is("Other DJ")) [data-act="follow"]');
      await page.waitForTimeout(700);
      const label = await page.evaluate(() => [...document.querySelectorAll('#mixSearchViewDjs .mix-djcard')].find((c) => c.querySelector('.mix-djcard-name')?.textContent === 'Other DJ')?.querySelector('[data-act="follow"]')?.textContent.trim());
      check(`${tag} follow body is {source, user_id, name} of that DJ and the button reads Following`,
        st.followPosts.length === 1 && st.followPosts[0].source === 'hearthis' && st.followPosts[0].user_id === 'other' && st.followPosts[0].name === 'Other DJ' && label === 'Following', JSON.stringify({ posts: st.followPosts, label }));
    });

    // ── 3. DJ card → DJ page → ▶ → back ──
    let h0 = 0;
    await step('clicking a DJ card opens the DJ page: header, newest-first rows, same filters, paging', async () => {
      h0 = await histLen();
      await page.click('#mixSearchViewDjs .mix-djcard:has(.mix-djcard-name:text-is("DJ Alexy")) [data-act="open"]');
      await page.waitForSelector('#pageMixDj .mix-row', { timeout: 8000 });
      await page.waitForFunction(() => document.querySelectorAll('#mixDjResults .mix-row').length >= 4, null, { timeout: 8000 });
      await page.waitForTimeout(800);   // the sentinel asks for page 2
      const info = await page.evaluate(() => ({
        page: document.querySelector('#pageMixDj').offsetParent !== null, search: document.querySelector('#pageSearch').offsetParent !== null,
        name: document.querySelector('#mixDjName').textContent, meta: document.querySelector('#mixDjMeta').textContent,
        titles: [...document.querySelectorAll('#mixDjResults .mix-row .mix-title')].map((t) => t.textContent.trim()),
        djLinksInRows: document.querySelectorAll('#mixDjResults .mix-dj-link').length, rowFollow: document.querySelectorAll('#mixDjResults [data-act="follow"]').length,
        siteLink: document.querySelector('#mixDjSite').href, follow: document.querySelector('#mixDjFollow').textContent.trim(),
        status: document.querySelector('#mixDjStatus').textContent.replace(/\s+/g, ' ').trim(), hist: history.length,
        playBtns: document.querySelectorAll('#mixDjResults [data-act="play"]').length,
      }));
      check(`${tag} the DJ page replaces the search page on screen, with the DJ's name and site`, info.page && !info.search && info.name === 'DJ Alexy' && /Mixcloud/.test(info.meta) && /mixcloud\.com\/alexy/.test(info.siteLink), JSON.stringify({ page: info.page, search: info.search, name: info.name, meta: info.meta }));
      check(`${tag} uploads newest first under the shared filters (quality >= 128 hides Upload 2, length >= 20 min hides Upload 4), page 2 followed`,
        JSON.stringify(info.titles) === JSON.stringify(['Upload 1', 'Upload 3', 'Upload 5', 'Upload 6']) && st.djPages.length === 2 && /page=1/.test(st.djPages[0]) && /page=2/.test(st.djPages[1]), JSON.stringify({ titles: info.titles, pages: st.djPages, status: info.status }));
      check(`${tag} rows have Play and no Follow button nor DJ link of their own; the header says + Follow DJ`, info.playBtns === 4 && info.rowFollow === 0 && info.djLinksInRows === 0 && info.follow === '+ Follow DJ', JSON.stringify({ play: info.playBtns, rowFollow: info.rowFollow, links: info.djLinksInRows, follow: info.follow }));
      check(`${tag} opening the DJ page added exactly one history entry and no side scroll`, info.hist === h0 + 1 && await noSideScroll(), `${h0} -> ${info.hist}`);
    });
    await step('Play on a DJ page row plays that exact upload', async () => {
      await page.evaluate(() => { try { localStorage.setItem('ms_player_engine', 'classic'); } catch {} });
      await page.click('#mixDjResults .mix-row:first-child [data-act="play"]');
      await page.waitForTimeout(1500);
      check(`${tag} Play requested /api/player/mix-stream for the row's own URL`, st.streams.includes('https://www.mixcloud.com/alexy/up-1/'), JSON.stringify(st.streams));
    });
    await step('Back (browser history) closes the DJ page and returns to the same search results', async () => {
      await page.goBack();
      await page.waitForTimeout(500);
      const r = await page.evaluate(() => ({ dj: document.querySelector('#pageMixDj').offsetParent !== null, search: document.querySelector('#pageSearch').offsetParent !== null,
        rows: document.querySelectorAll('#searchResults .mix-row').length, djs: document.querySelectorAll('#mixSearchViewDjs .mix-djcard').length }));
      check(`${tag} Back: DJ page gone, search results and DJs row intact`, !r.dj && r.search && r.rows === 3 && r.djs >= 4, JSON.stringify(r));
    });
    await step('the uploader name on a mix row opens that DJ; Escape and the Back button close it', async () => {
      h0 = await histLen();
      await page.click('#searchResults .mix-row:has-text("Beta from sc") .mix-dj-link');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      check(`${tag} the row's DJ link opened SC Zouker's page`, (await page.textContent('#mixDjName')) === 'SC Zouker' && st.djPages.some((p) => /\/dj\/soundcloud\/scdj\/uploads\?page=1/.test(p)), st.djPages.join(','));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      check(`${tag} Escape closes the DJ page`, !(await vis('#pageMixDj')) && (await vis('#pageSearch')), '');
      await page.click('#searchResults .mix-row:has-text("Gamma yt") .mix-dj-link');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      await page.click('#mixDjBack');
      await page.waitForTimeout(500);
      const h1 = await histLen();
      check(`${tag} the Back button closes it too and history is back where it was`, !(await vis('#pageMixDj')) && (await vis('#pageSearch')) && h1 <= h0 + 2, `${h0} -> ${h1}`);
    });
    await step('Follow in the DJ page header; the nav button of the page it came from is a way back', async () => {
      await page.click('#mixSearchViewDjs .mix-djcard:has(.mix-djcard-name:text-is("DJ Alexy")) [data-act="open"]');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      await page.click('#mixDjFollow');
      await page.waitForTimeout(600);
      check(`${tag} header Follow posts mixcloud/alexy and reads Following`, st.followPosts.some((b) => b.source === 'mixcloud' && b.user_id === 'alexy') && (await page.textContent('#mixDjFollow')).trim() === 'Following', JSON.stringify(st.followPosts.at(-1)));
      await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('search'));
      await page.waitForTimeout(500);
      check(`${tag} clicking Search in the nav closes the DJ page`, !(await vis('#pageMixDj')) && (await vis('#pageSearch')), '');
    });

    await step('"Following" in the DJ page header unfollows after a confirmation; Follow follows again', async () => {
      await page.click('#mixSearchViewDjs .mix-djcard:has(.mix-djcard-name:text-is("DJ Alexy")) [data-act="open"]');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      const btn0 = await page.evaluate(() => ({ t: document.querySelector('#mixDjFollow').textContent.trim(), d: document.querySelector('#mixDjFollow').disabled }));
      await page.click('#mixDjFollow');
      await page.waitForSelector('.confirm-ok', { timeout: 3000 });
      await page.click('.confirm-cancel');
      await page.waitForTimeout(300);
      check(`${tag} the header says Following (enabled); Cancel in the confirmation unfollows nothing`, btn0.t === 'Following' && !btn0.d && st.deletes.length === 0, JSON.stringify({ btn0, deletes: st.deletes }));
      await page.click('#mixDjFollow');
      await page.click('.confirm-ok');
      await page.waitForTimeout(700);
      const t1 = (await page.textContent('#mixDjFollow')).trim();
      check(`${tag} confirming sends DELETE mixcloud/alexy and the header reads + Follow DJ`, st.deletes.includes('mixcloud/alexy') && t1 === '+ Follow DJ', JSON.stringify({ deletes: st.deletes, t1 }));
      await page.click('#mixDjFollow');
      await page.waitForTimeout(700);
      check(`${tag} Follow again: Following`, (await page.textContent('#mixDjFollow')).trim() === 'Following' && st.follows.some((f) => f.user_id === 'alexy'), '');
      await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('search'));
      await page.waitForTimeout(400);
    });
    await step('paging resumes when the tab becomes visible again (the sentinel fired while it was hidden)', async () => {
      await page.evaluate(() => Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }));
      const before = st.djPages.length;
      await page.click('#mixSearchViewDjs .mix-djcard:has(.mix-djcard-name:text-is("Other DJ")) [data-act="open"]');
      await page.waitForSelector('#pageMixDj .mix-row', { timeout: 8000 });
      await page.waitForTimeout(1200);
      const hiddenCalls = st.djPages.slice(before).filter((p) => /hearthis\/other/.test(p));
      await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(1500);
      const afterCalls = st.djPages.slice(before).filter((p) => /hearthis\/other/.test(p));
      check(`${tag} while hidden only page 1 was asked; after visibilitychange page 2 followed`, hiddenCalls.length === 1 && afterCalls.length === 2 && /page=2/.test(afterCalls[1]), JSON.stringify({ hiddenCalls, afterCalls }));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
    });

    // ── 4. Library > Mixes: the feed ──
    await step('Library > Mixes shows "New from DJs you follow", merged by date, without reading any DJ', async () => {
      st.djPages.length = 0; st.feedCalls = 0; st.feedPending = 1;
      await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('library'));
      await page.evaluate(() => document.querySelector('#libraryTabs .sp-tab[data-lib-tab="mixes"]')?.click());
      await page.click('#mixShow [data-mix-show="following"]');
      await page.waitForSelector('#mixFeedSection', { state: 'visible', timeout: 10000 });
      await page.waitForTimeout(1500);
      const first = await page.evaluate(() => ({ note: document.querySelector('#mixFeedNote').textContent, titles: [...document.querySelectorAll('#mixFeed .mix-row .mix-title')].map((t) => t.textContent.trim()) }));
      check(`${tag} the feed lists the cached uploads at once (newest first) while saying it is still reading`, JSON.stringify(first.titles) === JSON.stringify(['Feed newest', 'Feed older']) && /Reading 1 DJ/.test(first.note), JSON.stringify(first));
      await page.waitForTimeout(7500);   // one more ask after the poll delay, none once nothing is pending
      const later = await page.evaluate(() => document.querySelector('#mixFeedNote').textContent);
      check(`${tag} it asked again once after ~6 s and stopped (2 feed requests), and never fetched a DJ's uploads itself`, st.feedCalls === 2 && !/Reading/.test(later) && st.djPages.length === 0, JSON.stringify({ calls: st.feedCalls, later, dj: st.djPages }));
      check(`${tag} the feed rows have Play, download and a clickable DJ name; no side scroll`, await page.evaluate(() => [...document.querySelectorAll('#mixFeed .mix-row')].every((r) => r.querySelector('[data-act="play"]') && r.querySelector('[data-act="download"]') && r.querySelector('.mix-dj-link'))) && await noSideScroll(), '');
    });
    await step('a DJ name in the feed opens the DJ page; Back returns to Library > Mixes with the feed', async () => {
      await page.click('#mixFeed .mix-row:first-child .mix-dj-link');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      check(`${tag} the library page is replaced while the DJ page is up`, !(await vis('#pageLibrary')), '');
      await page.goBack();
      await page.waitForTimeout(600);
      check(`${tag} Back: Library > Mixes again, feed still drawn`, (await vis('#pageMixes')) && (await vis('#mixFeed')) && (await page.$$('#mixFeed .mix-row')).length === 2, '');
    });
    await step('a followed DJ card name opens the DJ page too', async () => {
      await page.click('#mixFollows .mix-follow .mix-dj-link >> nth=0');
      await page.waitForSelector('#pageMixDj', { state: 'visible' });
      await page.click('#mixDjBack');
      await page.waitForTimeout(400);
      check(`${tag} followed DJ name, page, back`, await vis('#pageMixes'), '');
    });

    // ── 5. The master switch ──
    await step('the "Download new mixes automatically" switch saves, dims the per-DJ boxes and stops Check now', async () => {
      const on0 = await page.evaluate(() => ({ master: document.querySelector('#mixAutoMaster').checked, per: [...document.querySelectorAll('#mixFollows [data-act="auto"]')].every((c) => !c.disabled) }));
      await page.click('#mixAutoMaster');
      await page.waitForTimeout(500);
      const off = await page.evaluate(() => ({ hint: document.querySelector('#mixAutoMasterHint').textContent, per: [...document.querySelectorAll('#mixFollows [data-act="auto"]')].every((c) => c.disabled) }));
      check(`${tag} default on; off saves {auto_download_new:false}; the hint says nothing downloads by itself`, on0.master && on0.per && st.prefsPuts.at(-1)?.auto_download_new === false && /Nothing downloads by itself/.test(off.hint) && off.per, JSON.stringify({ on0, off, puts: st.prefsPuts }));
      await page.click('#mixCheckNow');
      await page.waitForFunction(() => /Automatic download is turned off/.test(document.querySelector('#toastMsg')?.textContent || ''), null, { timeout: 4000 }).catch(() => {});
      const toast = await page.evaluate(() => document.querySelector('#toastMsg')?.textContent || '');
      check(`${tag} Check now answers "Automatic download is turned off"`, /turned off/.test(toast), toast);
      await page.click('#mixAutoMaster');
      await page.waitForTimeout(500);
      check(`${tag} switched back on: saved true`, st.prefsPuts.at(-1)?.auto_download_new === true, JSON.stringify(st.prefsPuts));
    });
    if (vp === 'desktop') {
      await step('a feed whose pending count stops dropping stops asking and says so', async () => {
        st.feedStuck = true; st.feedCalls = 0;
        await page.click('#mixFeedRefresh');
        await page.waitForFunction(() => /open this page again/.test(document.querySelector('#mixFeedNote')?.textContent || ''), null, { timeout: 45000 });
        const calls = st.feedCalls;
        await page.waitForTimeout(8000);
        check(`${tag} after 3 polls without a drop the note reads "Still reading some DJs — open this page again a bit later" and asking stops`,
          st.feedCalls === calls && calls === 4, JSON.stringify({ calls, later: st.feedCalls, note: await page.textContent('#mixFeedNote') }));
      });
    }
    check(`${tag} no uncaught page errors`, s.errors.length === 0, s.errors.slice(0, 2).join(' | '));
  } finally {
    await s.browser.close();
  }
}

// ── The real backend of the tree and the real sites ──
async function realOn(vp) {
  const tag = `[${vp} real]`;
  const s = await open({ viewport: vp, device: 'mixdjsreal', worktree: null });
  const { page } = s;
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${tag} ${name}`, false, String(e.message || e).split('\n')[0]); } };
  const api = (path, opts = {}) => page.evaluate(async ({ path, opts }) => {
    const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('ms_token') }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    let body = null; try { body = await r.json(); } catch {}
    return { status: r.status, body };
  }, { path, opts });
  await page.route('**/api/player/mix-stream?*', (r) => r.fulfill({ status: 404, body: 'no' }));
  let followed = null;
  try {
    await page.evaluate(() => { try { localStorage.setItem('ms_mix_filters', JSON.stringify({ minKbps: 0, minMinutes: 0, sort: 'quality', sources: ['soundcloud', 'youtube', 'mixcloud', 'hearthis'] })); } catch {} });
    await step('Search > Mixes "zouk": the DJs row has real Mixcloud and hearthis.at DJs', async () => {
      await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('search'));
      await page.click('.type-btn[data-type="mix"]');
      await page.fill('#searchInput', 'zouk');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#mixSearchViewDjs .mix-djcard', { timeout: 60000 });
      await page.waitForTimeout(1500);
      const cards = await page.evaluate(() => [...document.querySelectorAll('#mixSearchViewDjs .mix-djcard')].map((c) => ({ n: c.querySelector('.mix-djcard-name')?.textContent, m: c.querySelector('.mix-djcard-meta')?.textContent })));
      check(`${tag} real DJ cards: ${cards.length}`, cards.length >= 2 && cards.some((c) => /Mixcloud|hearthis/.test(c.m) && /follower/.test(c.m)), JSON.stringify(cards.slice(0, 5)));
    });
    await step('open a real Mixcloud/hearthis DJ: uploads load', async () => {
      await page.click('#mixSearchViewDjs .mix-djcard:has-text("followers") [data-act="open"] >> nth=0');
      await page.waitForSelector('#mixDjResults .mix-row', { timeout: 60000 });
      await page.waitForTimeout(4000);
      const info = await page.evaluate(() => ({ name: document.querySelector('#mixDjName').textContent, rows: document.querySelectorAll('#mixDjResults .mix-row').length, status: document.querySelector('#mixDjStatus').textContent.replace(/\s+/g, ' ').trim() }));
      check(`${tag} real uploads for ${info.name}: ${info.rows} rows`, info.rows > 0, JSON.stringify(info));
      await page.click('#mixDjFollow');
      await page.waitForTimeout(2500);
      followed = (await api('/api/mixes/follows')).body.follows.at(-1);
      check(`${tag} real follow stored for claude_test`, !!followed, JSON.stringify(followed && { s: followed.source, u: followed.user_id }));
      await page.goBack();
    });
    await step('feed: real follow, cache filled in the background, rows', async () => {
      await page.evaluate((sel) => document.querySelector(sel)?.click(), NAV('library'));
      await page.evaluate(() => document.querySelector('#libraryTabs .sp-tab[data-lib-tab="mixes"]')?.click());
      await page.click('#mixShow [data-mix-show="following"]');
      await page.waitForSelector('#mixFeedSection', { state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => document.querySelectorAll('#mixFeed .mix-row').length > 0, null, { timeout: 30000 });
      const n = await page.evaluate(() => document.querySelectorAll('#mixFeed .mix-row').length);
      check(`${tag} the real feed has rows (${n})`, n > 0, '');
    });
    check(`${tag} no uncaught page errors`, s.errors.length === 0, s.errors.slice(0, 2).join(' | '));
  } finally {
    if (followed) await api(`/api/mixes/follows/${encodeURIComponent(followed.source)}/${encodeURIComponent(followed.user_id)}`, { method: 'DELETE' }).catch(() => {});
    await s.browser.close();
  }
}

for (const vp of VPS) {
  if (real) await realOn(vp); else await onViewport(vp);
}
process.exit(rep.done() ? 0 : 1);
