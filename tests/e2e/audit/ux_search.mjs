// Search page UX: the identified song, Back from album to artist, details opening at the top,
// the type row, genre tiles, typing under Mixes, song links, errors with a retry, the field.
//
//   node tests/e2e/audit/ux_search.mjs [phone|tablet|desktop]          # against production
//   node tests/e2e/audit/ux_search.mjs [phone|tablet|desktop] --tree   # the page from this tree
//
// Account claude_test, device e2e-ux-search. Search, artist, album and genre answers are faked
// here and every write is answered here: nothing is played, downloaded or saved.
// MS_SHOTS=<dir> also stores screenshots.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, goPage } from './helpers.mjs';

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

const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const track = (i, q = '') => ({ type: 'track', id: `t${i}`, name: `${q} song ${i}`, artist: 'UX Artist', album: 'UX', duration_ms: 200000 });
const album = (i) => ({ type: 'album', id: `al${i}`, name: `UX album ${i}`, artist: 'UX Artist', year: '2001', record_type: 'album' });
const artist = { type: 'artist', id: 'ar1', name: 'UX Artist', artist: 'UX Artist', provider: 'deezer' };

async function run(vp) {
  console.log(`\n── ${vp}${worktree ? ' (tree)' : ''} ──`);
  const s = await open({ viewport: vp, device: 'ux-search', worktree });
  const { page } = s;
  page.setDefaultTimeout(8000);
  const shot = async (n) => { if (process.env.MS_SHOTS) await page.screenshot({ path: `${process.env.MS_SHOTS}/uxsearch-${vp}-${n}.png` }); };
  const wait = (ms) => page.waitForTimeout(ms);
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  // One broken step must not hide the ones after it.
  const step = async (name, fn) => { try { await fn(); } catch (e) { check(`${name}: finished`, false, String(e.message || e).split('\n')[0]); } };
  const st = { fail: '', failPage2: false, empty: false, searches: [], mixes: 0, imports: 0, writes: [], recognize: null };
  const visible = (sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && e.offsetParent !== null; }, sel);
  const text = (sel) => page.evaluate((q) => (document.querySelector(q)?.textContent || '').replace(/\s+/g, ' ').trim(), sel);
  const type = (t) => page.evaluate((x) => document.querySelector(`.type-btn[data-type="${x}"]`).click(), t);
  const clear = async () => {
    await page.fill('#searchInput', 'x'); await page.fill('#searchInput', '');
    await page.waitForSelector('.genre-tile');
  };
  try {
    await page.route('**/api/**', async (r) => {
      const req = r.request(); const u = new URL(req.url()); const p = u.pathname; const q = u.searchParams.get('q') || '';
      if (p === '/api/library/check') {
        const { items } = JSON.parse(req.postData() || '{"items":[]}');
        return json(r, { results: items.map((it) => ['al0', 'ar1', 't0'].includes(it.id)) });
      }
      if (p === '/api/recognize') { await wait(300); return st.recognize ? json(r, st.recognize) : json(r, { detail: '' }, 404); }
      if (p === '/api/import/tracks') {
        st.imports++;
        return json(r, { tracks: [{ name: 'Harder, Better', artist: 'Daft Punk' }], requested: 1, failed: 0 });
      }
      if (req.method() !== 'GET') { st.writes.push(p); return json(r, {}); }
      if (p.startsWith('/api/player/stream') || p === '/api/player/resolve-source') return json(r, { detail: 'not here' }, 404);
      if (p === '/api/search') {
        st.searches.push(`${u.searchParams.get('type')}:${q}`);
        const off = Number(u.searchParams.get('offset'));
        if (st.fail === 'search' || (st.failPage2 && off)) return json(r, { detail: 'Deezer timed out' }, 502);
        if (st.empty) return json(r, { results: [] });
        const t = u.searchParams.get('type'); const n = Number(u.searchParams.get('limit'));
        return json(r, { results: t === 'artist' ? [artist] : many(n, (i) => (t === 'album' ? album(off + i) : track(off + i, q))) });
      }
      if (p === '/api/search/all') { st.searches.push(`all:${q}`); return json(r, { top: artist, tracks: many(6, (i) => track(i, q)), artists: [], albums: many(6, album), playlists: [], errors: {} }); }
      if (p === '/api/mixes/search') { st.mixes++; return json(r, { results: [], errors: {} }); }
      if (/^\/api\/artist\/.*\/albums$/.test(p)) return st.fail === 'artist' ? json(r, { detail: 'boom' }, 502) : json(r, { name: 'UX Artist', albums: many(20, album) });
      if (/^\/api\/artist\/.*\/top$/.test(p)) return json(r, { tracks: many(5, (i) => track(i)) });
      if (/^\/api\/album\/.*\/tracks$/.test(p)) return st.fail === 'album' ? json(r, { detail: 'boom' }, 502) : json(r, { tracks: many(20, (i) => track(i)) });
      if (/^\/api\/genre\//.test(p)) return st.fail === 'genre' ? json(r, { detail: 'boom' }, 502) : json(r, { tracks: many(20, (i) => track(i)) });
      if (/show\/slow\//.test(p)) { await wait(1200); return json(r, { name: 'UX slow show', publisher: 'UX', episodes: [] }); }
      if (/^\/api\/spotify\/show\//.test(p)) return json(r, { name: 'UX show', publisher: 'UX', episodes: [{ type: 'episode', id: 'e1', name: 'One', artist: 'UX' }] });
      if (p === '/api/genres') return json(r, { genres: many(26, (i) => ({ id: `${i}`, name: `Genre ${i}` })) });
      return r.continue();
    });
    await page.evaluate(async () => {
      const src = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\/static\/js\/utils\.js/.test(n));
      const q = new URL(src).search;
      const [store, spotify, menu] = await Promise.all(['store', 'spotify', 'contextmenu'].map((n) => import(`/static/js/${n}.js${q}`)));
      window.__t = { store: store.store, spotify, menu };
      try { localStorage.removeItem('ms_search_claude_test'); } catch {}
    });
    await goPage(page, 'search').catch(() => {});
    await type('all'); await clear();
    await page.waitForFunction(() => document.querySelector('.genre-tile') && !document.querySelector('.skeleton-tile'));

    // ── the field and the type row ──
    await step('field', async () => {
      const full = page.viewportSize();
      if (vp === 'phone') await page.setViewportSize({ width: 360, height: 740 });
      const f = await page.evaluate(() => {
        const i = document.querySelector('#searchInput'); const c = document.querySelector('#searchClear');
        const cs = getComputedStyle(i); const g = document.createElement('canvas').getContext('2d'); g.font = `${cs.fontSize} ${cs.fontFamily}`;
        c.style.display = 'block'; const r = c.getBoundingClientRect(); c.style.display = 'none';
        return { need: Math.round(g.measureText(i.placeholder).width), room: Math.round(i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)),
          label: i.getAttribute('aria-label'), key: i.getAttribute('enterkeyhint'), w: r.width, h: r.height, clear: c.getAttribute('aria-label') };
      });
      check('the hint fits the search field', f.need <= f.room, `${f.need} of ${f.room} px`);
      await shot('field'); await page.setViewportSize(full);
      check('field and clear button have names, the keyboard a search key', f.label && f.clear && f.key === 'search', JSON.stringify(f));
      check('the clear button is 40 px', f.w >= 40 && f.h >= 40, `${f.w}x${f.h}`);
    });
    if (vp === 'phone') await step('type row', async () => {
      const row = () => page.evaluate(() => {
        const t = document.querySelector('.type-toggle'); const bs = [...t.querySelectorAll('.type-btn')].map((b) => b.getBoundingClientRect());
        const a = t.querySelector('.active').getBoundingClientRect();
        return { rows: new Set(bs.map((b) => Math.round(b.top))).size, h: Math.min(...bs.map((b) => b.height)),
          cut: bs[bs.length - 1].right > innerWidth && /gradient/.test(getComputedStyle(t).maskImage), activeSeen: a.left >= 0 && a.right <= innerWidth - 24,
          page: document.documentElement.scrollWidth <= innerWidth + 1, header: Math.round(document.querySelector('.search-container').getBoundingClientRect().bottom) };
      });
      let r = await row();
      check('the type tabs are one row, 40 px high', r.rows === 1 && r.h >= 40, JSON.stringify(r));
      check('the row fades out where it goes on, the page does not scroll sideways', r.cut && r.page, JSON.stringify(r));
      await type('mix'); await wait(200);
      r = await row();
      check('the chosen tab scrolls into view', r.rows === 1 && r.activeSeen && r.page, JSON.stringify(r));
      await type('all'); await wait(200);
    });

    // ── genre tiles, genre chart ──
    await step('genres', async () => {
      const g = await page.evaluate(() => {
        const grid = document.querySelector('.browse-grid').getBoundingClientRect();
        const t = [...document.querySelectorAll('.genre-tile')].map((e) => e.getBoundingClientRect());
        return { gap: Math.round(t[1].left - t[0].right), over: Math.round(Math.max(...t.map((r) => r.right)) - grid.right), h: Math.round(t[0].height) };
      });
      check('genre tiles keep their gap and stay in the column', g.gap >= 13 && g.over <= 0 && g.h >= 90, JSON.stringify(g));
      await shot('browse');
      await page.evaluate(() => { document.querySelector('.browse-grid').style.paddingBottom = '1500px'; window.scrollTo(0, 500); });
      st.fail = 'genre';
      await page.evaluate(() => document.querySelectorAll('.genre-tile')[8].click());
      await page.waitForSelector('#searchResults .empty-state'); await wait(200);
      const retry = await page.$('#searchResults .retry-btn');
      check('a failed genre chart offers Try again', !!retry);
      st.fail = '';
      if (retry) { await retry.click(); await page.waitForSelector('#searchResults .song-row'); }
      else { await page.goBack(); await wait(400); await page.evaluate(() => { document.querySelector('.browse-grid').style.paddingBottom = '1500px'; window.scrollTo(0, 500); document.querySelectorAll('.genre-tile')[8].click(); }); await page.waitForSelector('#searchResults .song-row'); }
      check('a genre chart opens at its top', (await page.evaluate(() => scrollY)) === 0, `scrollY ${await page.evaluate(() => scrollY)}`);
      await page.goBack(); await wait(400);
      check('one Back leaves the genre chart', await visible('.browse-grid'));
    });

    // ── artist, album, Back ──
    await step('details', async () => {
      await type('album'); await page.fill('#searchInput', 'ux'); await page.keyboard.press('Enter');
      await page.waitForSelector('#searchResults .card');
      const focus = await page.evaluate(() => ({ in: document.activeElement.id === 'searchInput', fine: matchMedia('(pointer: fine)').matches }));
      check('Enter puts the keyboard away on touch and keeps the focus with a mouse', focus.in === focus.fine, JSON.stringify(focus));
      await wait(400);
      await page.evaluate(() => window.scrollTo(0, 600)); await wait(200);
      await page.evaluate(() => document.querySelectorAll('#searchResults .card')[9].click());
      await page.waitForSelector('#albumTracks .song-row');
      let y = await page.evaluate(() => scrollY);
      check('an album opens at its top', y === 0, `scrollY ${y}`);
      await page.goBack(); await wait(500);
      y = await page.evaluate(() => scrollY);
      check('Back returns to the results where they were', (await visible('#searchResults')) && y > 450, `scrollY ${y}`);

      await type('artist'); await page.waitForSelector('#searchResults .artist-card.in-library'); await wait(300);
      await page.evaluate(() => Promise.all(document.getAnimations().filter((x) => x instanceof CSSTransition).map((x) => x.finished.catch(() => {}))));   // the heart slides aside
      const c = await page.evaluate(() => {
        const card = document.querySelector('#searchResults .artist-card');
        const r = ['.kebab-btn', '.card-fav-btn', '.in-library-badge'].map((q) => card.querySelector(q).getBoundingClientRect());
        const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        return { free: !hit(r[0], r[1]) && !hit(r[1], r[2]) && !hit(r[0], r[2]), x: r.map((b) => `${Math.round(b.left)}-${Math.round(b.right)}`) };
      });
      check('⋯, heart and the library badge of an artist card do not overlap', c.free, c.x.join(' '));
      await shot('artist-card');
      await page.evaluate(() => document.querySelector('#searchResults .artist-card').click());
      await page.waitForSelector('#artistAlbums .card'); await wait(300);
      const lum = await page.evaluate(() => {
        const rgb = (v) => v.match(/\d+/g).slice(0, 3).map(Number).reduce((a, x, i) => { x /= 255; x = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; return a + x * [0.2126, 0.7152, 0.0722][i]; }, 0);
        const cs = getComputedStyle(document.querySelector('#followArtist')); const [a, b] = [rgb(cs.color), rgb(cs.backgroundColor)].sort((p, q) => q - p);
        return (a + 0.05) / (b + 0.05);
      });
      check('Follow is readable', lum >= 4.5, `${lum.toFixed(2)}:1`);
      await shot('artist');
      await page.evaluate(() => window.scrollTo(0, 500)); await wait(200);
      const from = await page.evaluate(() => scrollY);
      const openAlbum = async () => { await page.evaluate(() => document.querySelectorAll('#artistAlbums .card')[3].click()); await page.waitForSelector('#albumTracks .song-row'); await wait(200); };
      await openAlbum();
      y = await page.evaluate(() => scrollY);
      check('an album opened from an artist opens at its top', y === 0, `scrollY ${y}`);
      await shot('album');
      await page.goBack(); await wait(500);
      y = await page.evaluate(() => scrollY);
      check('Back from it returns to the artist, where it was', (await visible('#artistDetail')) && !(await visible('#searchResults')) && Math.abs(y - from) < 60, `scrollY ${y} of ${from}`);
      if (!(await visible('#artistDetail'))) { await page.goBack(); await wait(300); await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#artistAlbums .card'); }
      await openAlbum();
      await page.evaluate(() => document.querySelector('#backFromAlbum').click()); await wait(500);
      check('… and so does the Back button', await visible('#artistDetail'));
      if (await visible('#artistDetail')) {
        await page.goBack(); await wait(500);
        check('a second Back shows the results', (await visible('#searchResults')) && !(await visible('#artistDetail')));
        await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#artistAlbums .card');
      } else { await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#artistAlbums .card'); }
      await openAlbum();
      await page.fill('#searchInput', 'uxa'); await wait(900);
      const l = await page.evaluate(() => history.state);
      check('typing over an album leaves both layers', (await visible('#searchResults')) && !(await visible('#artistDetail')) && !(await visible('#albumDetail')) && !(l && l.layer), JSON.stringify(l));

      // An artist over an album over an artist (the artist's name in the player).
      await type('artist'); await page.waitForSelector('#searchResults .artist-card');
      await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#artistAlbums .card');
      await openAlbum();
      await page.evaluate(() => window.__t.spotify.loadArtistDetail('ar2', 'search', { name: 'Second' })); await wait(300);
      const seen = async () => `${(await page.evaluate(() => ['searchResults', 'artistDetail', 'albumDetail'].filter((i) => document.getElementById(i).offsetParent !== null))).join('+')}:${(await visible('#artistDetail')) ? await text('#artistDetailName') : ''}`;
      const trail = [await seen()];
      for (let i = 0; i < 3; i++) { await page.goBack(); await wait(500); trail.push(await seen()); }
      check('Back goes artist, album, first artist, results', trail.join(' ') === 'artistDetail:Second albumDetail: artistDetail:UX Artist searchResults:', trail.join(' > '));
      await page.evaluate(() => document.querySelector('#searchResults .artist-card').click()); await page.waitForSelector('#artistAlbums .card');
      await openAlbum();
      await page.evaluate(() => window.__t.spotify.loadArtistDetail('ar2', 'search', { name: 'Second' })); await wait(300);
      await type('album'); await wait(900);
      const l3 = await page.evaluate(() => history.state);
      check('another type tab over three details leaves them all', (await seen()) === 'searchResults:' && !(l3 && l3.layer), `${await seen()} ${JSON.stringify(l3)}`);

      // The entry of the results brings its old scroll position back after the close.
      const overScrolled = async () => {
        await page.waitForSelector('#searchResults .card'); await wait(300);
        await page.evaluate(() => window.scrollTo(0, 600)); await wait(200);
        await page.evaluate(() => document.querySelectorAll('#searchResults .card')[9].click());
        await page.waitForSelector('#albumTracks .song-row'); await wait(200);
      };
      await overScrolled();
      await page.fill('#searchInput', 'uxab'); await wait(1000);
      y = await page.evaluate(() => scrollY);
      check('a query typed over a detail shows its results from the top', y === 0 && await visible('#searchResults'), `scrollY ${y}`);
      await overScrolled();
      await type('playlist'); await wait(1000);
      y = await page.evaluate(() => scrollY);
      check('… and so does another type tab', y === 0 && await visible('#searchResults'), `scrollY ${y}`);
      await type('album'); await overScrolled();
      await page.evaluate(() => window.__t.menu.searchForType('artist', 'uxa')); await wait(1000);
      y = await page.evaluate(() => scrollY);
      check('"Show artist" over a detail shows its results', y === 0 && await visible('#searchResults') && !(await visible('#albumDetail')), `scrollY ${y}`);

      st.fail = 'album';
      await type('album'); await page.waitForSelector('#searchResults .card');
      await page.evaluate(() => document.querySelector('#searchResults .card').click());
      await page.waitForSelector('#albumTracks .empty-state');
      const b = await page.$('#albumTracks .retry-btn'); st.fail = '';
      if (b) { await b.click(); await page.waitForSelector('#albumTracks .song-row'); }
      check('an album that failed to load can be retried', !!b);
      await page.goBack(); await wait(400);
      await page.evaluate(() => window.__t.spotify.loadShowDetail('x', '', 'search'));
      const n = await text('#showDetailCount');
      check('one episode is "1 episode"', n === '1 episode', n);
      await page.goBack(); await wait(400);
      await page.evaluate(() => { window.__t.spotify.loadShowDetail('slow', '', 'search'); }); await wait(200);
      await page.goBack(); await wait(300);
      await page.evaluate(() => window.__t.spotify.loadShowDetail('x', '', 'search')); await wait(1300);
      const late = await text('#showDetailName');
      check('a slow podcast does not replace the one opened after it', late === 'UX show', late);
      await page.goBack(); await wait(400);
    });

    // ── errors and empty answers ──
    await step('errors', async () => {
      st.fail = 'search';
      await type('track'); await page.waitForSelector('#searchResults .empty-state');
      let b = await page.$('#searchResults .retry-btn'); st.fail = '';
      await shot('error');
      if (b) { await b.click(); await page.waitForSelector('#searchResults .song-row'); }
      check('a failed search can be retried', !!b);
      if (!b) { await type('track'); await page.waitForSelector('#searchResults .song-row'); }
      st.failPage2 = true; await wait(300);
      const before = st.searches.length;
      await page.evaluate(() => window.scrollTo(0, 1e6)); await wait(900);
      for (let i = 0; i < 3; i++) { await page.evaluate((k) => window.scrollBy(0, k % 2 ? 40 : -40), i); await wait(150); }
      const asked = st.searches.length - before;
      const strip = await page.$('#searchResults .append-error button');
      check('a page that did not load says so, and scrolling does not hammer it', !!strip && asked === 1, `strip ${!!strip}, ${asked} request(s)`);
      await shot('append-error');
      st.failPage2 = false;
      if (strip) { await strip.click(); await wait(700); }
      const rows = await page.evaluate(() => ({ n: document.querySelectorAll('#searchResults .song-row').length, strip: !!document.querySelector('.append-error') }));
      check('Try again loads it', !!strip && rows.n === 100 && !rows.strip, JSON.stringify(rows));
      await page.evaluate(() => window.scrollTo(0, 0));
      st.empty = true; await type('playlist'); await page.waitForSelector('#searchResults .empty-state');
      const t = await text('#searchResults'); b = await page.$('#searchResults .retry-btn'); st.empty = false;
      check('an empty answer names the query and offers all types', /playlists.*uxa/.test(t) && !!b, t);
      await shot('empty');
      if (b) { await b.click(); await page.waitForSelector('.top-result-card'); check('… and the offer works', (await text('.type-btn.active')) === 'All'); }
    });

    // ── the hero card (heart next to the pill) ──
    await step('hero', async () => {
      await type('all'); await page.waitForSelector('.top-result-card.in-library'); await wait(1000);
      const h = await page.evaluate(() => { const q = (x) => document.querySelector(`.top-result-card ${x}`).getBoundingClientRect(); return Math.round(q('.in-library-badge').left - q('.card-fav-btn').right); });
      check('the heart of the top result clears the library badge', h >= 0, `gap ${h} px`);
      await shot('all');
    });

    // ── typing under Mixes ──
    await step('mixes', async () => {
      await clear(); await type('mix'); await page.waitForSelector('.genre-tile');
      await page.focus('#searchInput'); await page.keyboard.type('boiler room', { delay: 20 }); await wait(700);
      const t = await text('#searchResults');
      check('typing under Mixes says how to search, and does not search', /Press Enter/.test(t) && /boiler room/.test(t) && st.mixes === 0, `${t.slice(0, 70)} · ${st.mixes} requests`);
      await shot('mix-hint');
      const go = await page.$('.mix-idle-go');
      if (go) { await go.click(); await wait(600); }
      check('the button searches', st.mixes === 1, `${st.mixes} requests`);
      const after = await text('#searchResults');
      await page.focus('#searchInput'); await page.keyboard.type('s'); await wait(300);
      check('editing the query keeps the answer on screen', !!go && (await text('#searchResults')) === after && st.mixes === 1);
    });

    // ── a link to one song ──
    await step('links', async () => {
      await type('all'); await clear(); st.searches.length = 0;
      await page.evaluate(() => {
        const i = document.querySelector('#searchInput'); i.value = 'https://www.deezer.com/track/3135556';
        i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('paste', { bubbles: true }));
      });
      await wait(200); await shot('link-loading'); await wait(1600);
      const v = await page.inputValue('#searchInput');
      check('a track link becomes a search for the song', v === 'Daft Punk Harder, Better' && st.imports === 1 && st.searches.join() === 'all:Daft Punk Harder, Better' && !(await visible('#importBanner')),
        `"${v}", ${st.imports} lookups, searched ${st.searches.join(' | ')}`);
      st.searches.length = 0;
      await page.fill('#searchInput', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'); await page.keyboard.press('Enter'); await wait(900);
      check('a YouTube link is not searched as text and says what to do', !st.searches.length && /YouTube/.test(await text('#importBanner')) && await visible('#importBanner'), `${st.searches.length} searches · ${await text('#importBanner')}`);
      await shot('link-youtube');
      await clear();
      check('clearing the field removes the hint', !(await visible('#importBanner')));
    });

    // ── microphone ──
    await step('microphone', async () => {
      await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          const ac = new AudioContext(); const o = ac.createOscillator(); const d = ac.createMediaStreamDestination(); o.connect(d); o.start(); return d.stream;
        };
      });
      const seen = [];
      const listen = async () => {
        await page.evaluate(() => document.querySelector('#micBtn').click());
        for (let i = 0; i < 8; i++) { await wait(300); seen.push(await text('#micStatus')); }
        await page.evaluate(() => document.querySelector('#micBtn').click());
        for (let i = 0; i < 6; i++) { await wait(100); seen.push(await text('#micStatus')); }
        await wait(700);
      };
      await listen();
      const talk = [...new Set(seen)].join(' / ');
      check('the status speaks plainly', /Listening… \d+ s/.test(talk) && !/chunk|byte|KB/.test(talk), talk.slice(0, 200));
      check('a failure is explained', /^No match/.test(await text('#micStatus')));
      await shot('mic-failed');
      await page.fill('#searchInput', 'n'); await wait(100);
      check('typing removes the old message', (await text('#micStatus')) === '', await text('#micStatus'));
      st.recognize = { name: 'UX identified song', artist: 'UX Artist', album: 'UX', recognized_by: 'Shazam' };
      await listen(); await wait(500);
      const box = await page.evaluate(() => {
        const e = document.querySelector('#recognizeResult'); const r = e.getBoundingClientRect(); const x = document.querySelector('#rrClose').getBoundingClientRect();
        return { shown: e.offsetParent !== null, below: r.top >= document.querySelector('.search-container').getBoundingClientRect().bottom - 1, inView: r.bottom < innerHeight,
          x: `${x.width}x${x.height}`, label: document.querySelector('#rrClose').getAttribute('aria-label'), clear: document.querySelector('#searchClear').offsetParent !== null };
      });
      check('the identified song is shown under the search header', box.shown && box.below && box.inView && box.clear, JSON.stringify(box));
      check('its close button is 40 px and named', box.x === '40x40' && !!box.label);
      await shot('identified');
      if (await visible('#rrPlay')) {
        await page.click('#rrPlay'); await wait(1200);
        const q = await page.evaluate(() => window.__t.store.playerQueue.map((t) => t.name).join());
        check('Play plays it', q === 'UX identified song', q);
      } else check('Play plays it', false, 'no Play button');
      await page.fill('#searchInput', 'other'); await wait(100);
      check('typing something else puts the panel away', box.shown && !(await visible('#recognizeResult')));

      await type('album'); await page.waitForSelector('#searchResults .card'); await wait(300);
      await page.evaluate(() => window.scrollTo(0, 600)); await wait(200);
      await page.evaluate(() => document.querySelectorAll('#searchResults .card')[9].click());
      await page.waitForSelector('#albumTracks .song-row'); await wait(200);
      await listen(); await wait(700);
      const top = () => page.evaluate(() => { const e = document.querySelector('#recognizeResult'); return { shown: e.offsetParent !== null, top: Math.round(e.getBoundingClientRect().top), y: scrollY }; });
      let t = await top();
      check('a song identified over an album from scrolled results is in view', t.shown && t.y === 0 && t.top > 0, JSON.stringify(t));
      await shot('identified-over-album');
      await page.evaluate(() => document.querySelector('#searchResults .card').click()); await page.waitForSelector('#albumTracks .song-row'); await wait(200);
      check('the panel does not stay over a detail', (await visible('#albumDetail')) && !(await visible('#recognizeResult')));
      await shot('album-after-identified');
      await page.goBack(); await wait(500);
      await listen(); await wait(500);
      t = await top();
      await page.evaluate(() => window.__t.menu.searchForType('artist', 'Somebody Else')); await wait(800);
      check('nor over a search from a menu', t.shown && !(await visible('#recognizeResult')));

      await page.evaluate(() => document.querySelector('#micBtn').click()); await wait(1200);
      await goPage(page, 'discover'); await wait(500);
      await page.evaluate(() => { document.querySelector('#pageDiscover').style.minHeight = '4000px'; window.scrollTo(0, 900); }); await wait(200);
      await page.evaluate(() => document.querySelector('#micBtn').click()); await wait(1500);
      const d = await page.evaluate(() => ({ y: scrollY, page: window.__t.store.currentPage, found: document.querySelector('#recognizeResult').style.display }));
      check('a song identified after leaving Search does not scroll the page', d.y > 800 && d.page === 'discover' && d.found === 'block', JSON.stringify(d));
      await page.evaluate(() => { document.querySelector('#pageDiscover').style.minHeight = ''; });
      await goPage(page, 'search'); await wait(300);
    });

    await step('party', async () => {
      await page.evaluate(() => document.querySelector('#partyBtn').click()); await wait(300);
      const p = await page.evaluate(() => { const b = document.querySelector('#partyClose'); const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, label: b.getAttribute('aria-label') }; });
      check('the party close button is 40 px and named', p.w >= 40 && p.h >= 40 && !!p.label, JSON.stringify(p));
      await shot('party');
      await page.evaluate(() => document.querySelector('#partyClose').click());
    });
    check('no page errors', !s.errors.length, s.errors.join(' | '));
  } finally {
    await page.evaluate(() => { try { localStorage.clear(); } catch {} }).catch(() => {});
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
