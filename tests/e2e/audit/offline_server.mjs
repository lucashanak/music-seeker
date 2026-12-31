// The local server of the apps (desktop/local-server) against a real backend, no browser.
//   MS_PORT=18194 tests/e2e/audit/remote_backend.sh start
//   MS_URL=http://127.0.0.1:18194 node tests/e2e/audit/offline_server.mjs
// The connection is cut by a relay between the two. Reads zz-audit-fixture; creates and
// deletes zz-off-*. Account: claude_test.
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const UP = new URL(process.env.MS_URL || 'http://127.0.0.1:18194');
const BIN = process.env.MS_LOCAL || join(dirname(fileURLToPath(import.meta.url)), '../../../desktop/local-server/target/debug/ms-local');
const P = Number(process.env.MS_LOCAL_PORT || 17730);
const USER = process.env.MS_USER || 'claude_test', PASS = process.env.MS_PASS || 'TestPass2026!';
let ok = 0, bad = 0;
const check = (name, v, extra = '') => { v ? ok++ : bad++; console.log(`${v ? 'ok  ' : 'FAIL'} ${name}${v ? '' : '  ' + JSON.stringify(extra)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 60000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return null; await sleep(300); } };

// ── the cable ──
let up = true; const socks = new Set();
const relay = net.createServer((c) => {
  if (!up) return c.destroy();
  const s = net.connect(Number(UP.port), UP.hostname);
  for (const x of [c, s]) { socks.add(x); x.on('error', () => {}); x.on('close', () => { socks.delete(x); c.destroy(); s.destroy(); }); }
  c.pipe(s); s.pipe(c);
});
await new Promise((r) => relay.listen(P + 9, '127.0.0.1', r));
const cable = (on) => { up = on; if (!on) for (const s of socks) s.destroy(); };

const dir = mkdtempSync(join(tmpdir(), 'ms-off-'));
let app, enter;
const boot = () => new Promise((res, rej) => {
  app = spawn(BIN, [`http://127.0.0.1:${P + 9}`, dir, String(P)], { stdio: ['ignore', 'pipe', 'inherit'] });
  app.stdout.once('data', (b) => { enter = String(b).trim(); res(); }); app.once('exit', (c) => rej(new Error('ms-local exit ' + c)));
});
const quit = () => new Promise((r) => { app.removeAllListeners('exit'); app.once('exit', r); app.kill(); });

let cookie = '', bearer = '';
const L = `http://127.0.0.1:${P}`;
async function call(method, path, body, { base = L, headers = {} } = {}) {
  const r = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), 'x-device-id': 'e2e-offline',
    ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf); } catch {}
  return { s: r.status, h: r.headers, buf, json };
}
const direct = (m, p, b) => call(m, p, b, { base: UP.origin });
const status = async () => (await call('GET', '/__local/status')).json;
const qs = (t) => `name=${encodeURIComponent(t.name)}&artist=${encodeURIComponent(t.artist)}`;
const lists = async (c = call) => (await c('GET', '/api/library/playlists')).json.playlists;
const tracks = async (id, c = call) => (await c('GET', `/api/library/playlist/${id}`)).json?.tracks || [];
const made = [];

try {
  await boot();
  check('no cookie, no answer', (await call('GET', '/api/version')).s === 403);
  const rebind = await new Promise((r) => http.get({ host: '127.0.0.1', port: P, path: '/__local/status', headers: { host: 'evil.example' } }, (x) => r(x.statusCode)));
  check('another host name is refused', rebind === 403, rebind);
  check('a wrong key is refused', (await call('GET', '/__local/enter?k=x')).s === 403);
  const e = await fetch(enter + 'app_version=9.9.9', { redirect: 'manual' });
  cookie = e.headers.get('set-cookie').split(';')[0];
  check('enter sets the cookie and goes to the page', e.status === 302 && e.headers.get('location') === '/?app_version=9.9.9', e.headers.get('location'));

  const page = await call('GET', '/');
  check('the page comes from the bundle, marked as local', page.s === 200 && String(page.buf).includes('__msLocal'));
  const mod = String(page.buf).match(/\/static\/js\/app\.js[^"]*/)[0];
  check('its modules too', (await call('GET', mod)).h.get('content-type').startsWith('text/javascript'));
  check('nothing outside the bundle', [403, 404].includes((await call('GET', '/static/%2e%2e/%2e%2e/offline.db')).s));

  const login = await call('POST', '/api/auth/login', { username: USER, password: PASS });
  bearer = login.json?.token || login.json?.access_token;
  check('login passes through', !!bearer, login.json);
  const fx = (await lists()).find((p) => p.name === 'zz-audit-fixture');
  const fxTracks = await tracks(fx.id);
  // The edited list: a copy of two fixture tracks.
  const mk = await call('POST', '/api/library/playlist', { name: 'zz-off-a', song_ids: [] });
  const list = mk.json?.id || (await lists()).find((p) => p.name === 'zz-off-a')?.id; made.push(list);
  await call('PUT', `/api/library/playlist/${list}/tracks`, { song_ids: fxTracks.slice(0, 2).map((t) => t.id) });
  check('the list to edit has two tracks', (await tracks(list)).length === 2);

  await call('POST', '/__local/pin', { kind: 'playlist', id: fx.id, name: fx.name });
  const pin = () => status().then((s) => s.pins.find((p) => p.id === fx.id));
  const done = await until(async () => { const p = await pin(); return p.total && p.ready === p.total && p; }, 240000);
  check('all fixture tracks are downloaded', done?.ready === fxTracks.length, await status());
  const t0 = fxTracks[0], stream = `/api/player/stream?${qs(t0)}&token=x`;
  const whole = await call('GET', stream);
  const part = await call('GET', stream, null, { headers: { range: 'bytes=1000-1999' } });
  check('a downloaded track plays from the device', whole.h.get('x-stream-source') === 'offline' && whole.buf.length > 500000, whole.s);
  check('ranges are exact', part.s === 206 && part.buf.equals(whole.buf.subarray(1000, 2000)) && part.h.get('content-range') === `bytes 1000-1999/${whole.buf.length}`, part.h.get('content-range'));
  check('a range past the end is 416', (await call('GET', stream, null, { headers: { range: 'bytes=999999999-' } })).s === 416);
  // A first analysis takes a minute or two; the app asks for the same one behind the page.
  await until(async () => (await direct('GET', `/api/bpm/track?${qs(t0)}`)).json?.bpm, 240000);
  await sleep(5000);

  // ── no connection ──
  await sleep(1000); cable(false);
  await call('GET', '/api/library/likes');
  check('the cut is noticed', !!(await until(async () => !(await status()).online, 15000)));
  check('the page opens', (await call('GET', '/')).s === 200);
  check('who am I', (await call('GET', '/api/auth/me')).s === 200 || (await call('GET', '/api/auth/me')).json?.offline);
  check('the playlist opens', (await tracks(fx.id)).length === fxTracks.length);
  check('its tempo is known', !!(await call('GET', `/api/bpm/track?${qs(t0)}`)).json?.bpm);
  check('the track plays', (await call('GET', stream)).buf.length === whole.buf.length);
  const none = await call('GET', '/api/player/stream?name=Nope&artist=Nobody');
  check('another track says offline at once', none.s === 503 && none.json.offline);
  const found = await call('GET', `/api/search/all?q=${encodeURIComponent(t0.name)}`);
  check('search finds it', found.json?.tracks?.some((t) => t.name === t0.name), found.json);
  const q = { queue: fxTracks, current_index: 1, position_seconds: 12 };
  check('the queue is saved', (await call('PUT', '/api/player/queue', q)).s === 200);
  check('and read back', (await call('GET', '/api/player/queue')).json?.current_index === 1);

  // Edits here while the server's list changes too.
  const [a, b, c, d] = fxTracks;
  check('add offline', (await call('PUT', `/api/library/playlist/${list}/tracks`, { song_ids: [c.id] })).json?.added === 1);
  check('remove offline', (await call('POST', '/api/library/playlist-remove', { playlist_id: list, index: 0, song_id: a.id })).s === 200);
  await direct('PUT', `/api/library/playlist/${list}/tracks`, { song_ids: [d.id] });
  const nid = (await call('POST', '/api/library/playlist', { name: 'zz-off-new' })).json?.id;
  await call('PUT', `/api/library/playlist/${nid}/tracks`, { song_ids: [b.id, a.id] });
  check('a list made offline opens', (await tracks(nid)).length === 2);
  await call('POST', '/api/library/like', { id: a.id, name: a.name, artist: a.artist, album: a.album });
  check('three changes wait', (await status()).pending === 3, (await status()).pending);

  // Restart without a connection.
  await quit(); await boot();
  check('after a restart offline the edits are there', (await tracks(list)).map((t) => t.id).join() === [b.id, c.id].join());
  check('and the track still plays', (await call('GET', stream)).buf.length === whole.buf.length);

  // ── back ──
  cable(true);
  check('the return is noticed', !!(await until(async () => (await status()).online, 25000)));
  check('nothing waits', !!(await until(async () => (await status()).pending === 0, 20000)), await status());
  const merged = (await tracks(list, direct)).map((t) => t.id);
  check('both sides\' edits are in the list', merged.length === 3 && !merged.includes(a.id) && [b, c, d].every((t) => merged.includes(t.id)), merged);
  const real = (await lists(direct)).find((p) => p.name === 'zz-off-new'); if (real) made.push(real.id);
  check('the new list is on the server', real && (await tracks(real.id, direct)).map((t) => t.id).join() === [b.id, a.id].join());
  check('its offline id still works', (await tracks(nid)).length === 2);
  check('the like arrived', (await direct('GET', '/api/library/likes')).json.tracks.some((t) => t.id === a.id));
  await direct('POST', '/api/library/unlike', { id: a.id, name: a.name, artist: a.artist });
  check('the queue arrived', (await direct('GET', '/api/player/queue')).json?.current_index === 1);

  // An explicit switch, and the pin's end.
  await call('POST', '/__local/offline', { on: true });
  check('offline by choice', (await call('GET', '/api/player/stream?name=Nope&artist=Nobody')).s === 503);
  await call('POST', '/__local/offline', { on: false });
  check('and back', !!(await until(async () => (await status()).online, 15000)));
  await call('POST', '/__local/unpin', { kind: 'playlist', id: fx.id });
  // The one that was just played stays until nobody asks for it (the player may want its next part).
  check('unpinned files are gone, but for the one playing', readdirSync(join(dir, 'files')).length <= 1 && (await status()).bytes === 0, readdirSync(join(dir, 'files')));
} catch (err) { bad++; console.log('FAIL', err); }
finally {
  cable(true);
  for (const id of made.filter(Boolean)) await direct('DELETE', `/api/library/playlist/${id}`).catch(() => {});
  const left = (await lists(direct).catch(() => []) || []).filter((p) => p.name.startsWith('zz-off-'));
  check('test playlists removed', left.length === 0, left);
  app?.kill(); relay.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`${ok} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
