// One drag in a long named playlist keeps every row, in the new order — checked by song id
// on a real Navidrome. Needs a backend that has this tree's server code:
//   MS_PORT=18161 MS_HARNESS_DIR=/some/own/dir tests/e2e/audit/remote_backend.sh start [TREE]
//   MS_URL=http://127.0.0.1:18161 node tests/e2e/audit/playlist_order.mjs
// Creates one zz-order-* playlist as claude_test and deletes it.
import { open, makeReport, URL as BASE, USER, PASS } from './helpers.mjs';

const R = makeReport('playlist_order');
const check = (id, ok, detail) => R.check(id, 'desktop', !!ok, detail === undefined ? '' : JSON.stringify(detail));
const SIZE = 150;
let tok = '';
async function api(p, body, method) {
  const h = { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json' };
  if (tok) h.Authorization = 'Bearer ' + tok;
  const r = await fetch(BASE + p, { method: method || (body ? 'POST' : 'GET'), headers: h, body: body ? JSON.stringify(body) : undefined });
  return r.json().catch(() => ({}));
}
tok = (await api('/api/auth/login', { username: USER, password: PASS })).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const name = `zz-order-${Date.now()}`;
const made = await api('/api/library/playlist', { name });
const id = made.id;
if (!id) throw new Error('could not create the playlist ' + JSON.stringify(made));
const rows = async () => (await api(`/api/library/playlist/${id}`)).tracks || [];
/** The ids once they have stopped changing. */
async function settled() {
  let last = '', same = 0;
  for (let i = 0; i < 90 && same < 5; i++) {
    await sleep(1000);
    const now = (await rows()).map((t) => t.id).join();
    same = now === last ? same + 1 : 0;
    last = now;
  }
  return last.split(',');
}
let s;
try {
  // The names to fill it with: a fresh backend has no BPM cache, so they are only READ
  // from the running instance (MS_NAMES_URL).
  const names = process.env.MS_NAMES_URL || 'https://musicseeker.hanaktech.org';
  const post = { method: 'POST', headers: { 'User-Agent': 'ms-review/1.0', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASS }) };
  const them = (await (await fetch(names + '/api/auth/login', post)).json()).token;
  const got = await (await fetch(names + '/api/bpm/cache', { headers: { 'User-Agent': 'ms-review/1.0', Authorization: 'Bearer ' + them } })).json();
  const cache = Object.values(got).filter((t) => t && t.name && t.artist);
  // Titles a second name search is known to miss go in first.
  const hard = ['O Nosso Amor', 'Perfect', 'Tarrachinha Proibida'];
  cache.sort((a, b) => hard.includes(b.name) - hard.includes(a.name));
  for (let i = 0; i < cache.length && (await rows()).length <= SIZE; i += 60) {
    await api(`/api/library/playlist/${id}/add-and-download-batch`,
      { tracks: cache.slice(i, i + 60).map((t) => ({ name: t.name, artist: t.artist })), download: false });
  }
  const full = await rows();
  const extra = full[SIZE];                 // known to resolve: added back after a drag below
  if (!extra) throw new Error(`only ${full.length} tracks found`);
  await api(`/api/library/playlist/${id}/tracks`, { indices: Array.from({ length: full.length - SIZE }, (_, i) => SIZE + i) }, 'DELETE');
  const tracks = await rows();
  check(`a ${SIZE}-row playlist was built`, tracks.length === SIZE, tracks.length);
  const before = tracks.map((t) => t.id);

  s = await open({ viewport: 'desktop', device: 'playlistorder', login: true });
  const { page } = s;
  const drag = async (from, to) => page.evaluate(async ([from, to, mode]) => {
    const v = [...document.scripts].map((x) => x.src).find((x) => /app\.js\?v=/.test(x)).split('?v=')[1];
    const imp = (f) => import(`/static/js/${f}.js?v=${v}`);
    const { store } = await imp('store');
    await (await imp('player_active')).getPlayerModule();
    const q = await imp('queue');
    const { apiJson } = await imp('api');
    const pl = await apiJson(`/api/library/playlist/${mode.id}`);
    store.playlistMode = mode; store.shuffleEnabled = false;
    store.playerQueue = pl.tracks.map((t) => ({ ...t })); store.playerIndex = 0;
    q.resetShuffleOrder();
    q.moveInPlayOrder(from, to);
  }, [from, to, { id, name }]);
  const moved = (list, from, to) => { const a = list.slice(); a.splice(to, 0, ...a.splice(from, 1)); return a; };

  await drag(3, 100);
  const after = await settled();
  const want = moved(before, 3, 100);
  check('one drag keeps every row', after.length === SIZE && [...after].sort().join() === [...before].sort().join(), { rows: after.length });
  check('…in the new order, by song id', after.join() === want.join(), { firstDifference: want.findIndex((x, i) => x !== after[i]) });

  // A track added right after a drag stays.
  await drag(120, 2);
  await api(`/api/library/playlist/${id}/add-and-download-batch`, { tracks: [{ name: extra.name, artist: extra.artist }], download: false });
  const added = (await rows()).map((t) => t.id);
  const end = await settled();
  check('a track added right after a drag is not lost', end.length === after.length + 1 && added.every((x) => end.includes(x)), { before: after.length, end: end.length });
  check('no page errors', !s.errors.length, s.errors.slice(0, 3));
} finally {
  if (s) await s.browser.close();
  await api(`/api/library/playlist/${id}`, undefined, 'DELETE');
}
process.exitCode = R.done() ? 0 : 1;
