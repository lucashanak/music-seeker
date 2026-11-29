// A mix found in search plays from its own URL, never from a title lookup.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let api, store;

before(async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  globalThis.window = { addEventListener() {}, location: { href: '', origin: 'http://x' } };
  process.on('unhandledRejection', () => {});
  ({ store } = await import('../../static/js/store.js'));
  api = await import('../../static/js/api.js');
  store.streamToken = 'tok';
});

test('an item with mix_url gets the dedicated, progressive stream URL carrying the exact link', () => {
  const url = 'https://www.mixcloud.com/dj/set-one/';
  const u = api.mixPlayUrl({ name: 'Set one', artist: 'DJ', mix_url: url });
  assert.ok(u.startsWith('/api/player/mix-stream?'));
  const q = new URL(u, 'http://x').searchParams;
  assert.equal(q.get('url'), url);
  assert.equal(q.get('token'), 'tok');
  assert.equal(q.get('progressive'), '1');
  assert.ok(!u.includes('name='), 'no title lookup parameters');
});

test('an ordinary or downloaded track has none', () => {
  assert.equal(api.mixPlayUrl({ name: 'A song', artist: 'X' }), '');
  assert.equal(api.mixPlayUrl(null), '');
  assert.equal(api.mixPlayUrl({ name: 'A', mix_url: '' }), '');
});

test('Play on a mix result while casting leaves the queue and the current track alone (guard before playTracks)', async () => {
  const toasts = [];
  globalThis.document.createElement = () => ({ style: {}, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {} }, set textContent(v) { toasts.push(v); } });
  globalThis.document.body = { appendChild() {} };
  const mixes = await import('../../static/js/mixes.js');
  const before = [{ name: 'Playing now', artist: 'X' }];
  store.playerQueue = before;
  store.playerIndex = 0;
  store.castDevice = { id: 'uuid:x', name: 'Onkyo' };
  store.deviceOutputMode = 'default';
  mixes.playResult({ title: 'Set', uploader: 'DJ', url: 'https://www.mixcloud.com/dj/set/', duration: 3600, in_library: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(store.playerQueue, before, 'the queue array is untouched');
  assert.equal(store.playerIndex, 0);
  store.castDevice = null;
});

test('a streamed mix keeps its declared length until the server says the file is finished', async () => {
  globalThis.location = { href: 'http://x/' };
  const ms = await import('../../static/js/mixstream.js');
  const src = 'http://x/api/player/mix-stream?url=https%3A%2F%2Fm.example%2Fa&token=t&progressive=1&dur=1479';
  assert.equal(ms.mixKnownDuration(src), 1479, 'the element is never asked: it says 7 s at second 7, and ~90 % near a real-time fetch');
  assert.equal(ms.mixKnownDuration('http://x/api/player/mix-stream?url=u&token=t&dur=1479'), 0, 'the finished file we loaded: the element knows');
  assert.equal(ms.mixKnownDuration('http://x/api/player/stream?name=a&progressive=1&dur=9'), 0, 'not a mix stream');
  // the server's answer for a finished file: its real length replaces the hint
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, cached: true, building: false, duration: 1470.2 }) });
  await ms.mixStatus(src);
  assert.equal(ms.mixKnownDuration(src), 1470.2);
});

test('bufferedTo tells whether a seek target is already fetched', async () => {
  const ms = await import('../../static/js/mixstream.js');
  const el = { buffered: { length: 1, start: () => 0, end: () => 120 } };
  assert.equal(ms.bufferedTo(el, 60), true);
  assert.equal(ms.bufferedTo(el, 900), false);
});

test('a refused stream is explained with the server\'s reason, not a bare "Stream error"', async () => {
  const ms = await import('../../static/js/mixstream.js');
  const toasts = [];
  const els = {};
  globalThis.document.getElementById = () => null;
  globalThis.document.querySelector = (s) => els[s] || null;
  globalThis.document.createElement = () => ({ style: {}, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {} }, set textContent(v) { toasts.push(v); }, get textContent() { return toasts[toasts.length - 1] || ''; } });
  globalThis.fetch = async (url) => ({ ok: true, json: async () => ({ ok: false, status: 429, message: 'Too many mixes are being prepared — wait a moment' }) });
  await ms.explainMixFailure({ name: 'x', mix_url: 'https://www.mixcloud.com/dj/set/' }, 'Stream error, skipping...');
  assert.ok(toasts.some((t) => /Too many mixes/.test(t)), JSON.stringify(toasts));
  toasts.length = 0;
  globalThis.fetch = async () => { throw new Error('offline'); };
  await ms.explainMixFailure({ name: 'x', mix_url: 'https://www.mixcloud.com/dj/set/' }, 'Stream error, skipping...');
  assert.ok(toasts.some((t) => /Stream error, skipping/.test(t)), 'falls back to the generic text');
});

test('isPrematureMixEnd: more than 20 s short of the known length is not an end', async () => {
  globalThis.location = { href: 'http://x/' };
  const ms = await import('../../static/js/mixstream.js');
  const src = 'http://x/api/player/mix-stream?url=u&token=t&dur=3600';
  const item = { mix_url: 'u', duration_ms: 3600000 };
  assert.equal(ms.isPrematureMixEnd({ src, currentTime: 300 }, item), true);
  assert.equal(ms.isPrematureMixEnd({ src, currentTime: 3590 }, item), false);
  assert.equal(ms.isPrematureMixEnd({ src: 'http://x/api/player/stream?name=a', currentTime: 300 }, item), false, 'not a mix stream');
  assert.equal(ms.isPrematureMixEnd({ src, currentTime: 300 }, { duration_ms: 3600000 }), false, 'not a streamed mix item');
  assert.equal(ms.isPrematureMixEnd({ src, currentTime: 30 }, { mix_url: 'u', duration_ms: 40000 }), false, 'a short claim is not trusted');
});

test('the expiry of a stream URL token is read from the format the server mints; a token we cannot read is not judged', async () => {
  globalThis.location = { href: 'http://x/' };
  const ms = await import('../../static/js/mixstream.js');
  // exactly auth.create_stream_token: urlsafe base64 WITH padding of the JSON payload, '.', hex HMAC
  const server = (exp) => `${Buffer.from(JSON.stringify({ sub: 'u', aud: 'stream', exp })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')}.${'0f'.repeat(32)}`;
  const jwt3 = (exp) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
  const url = (tok, path = '/api/player/mix-stream') => `http://x${path}?url=u&token=${encodeURIComponent(tok)}`;
  const now = 1_000_000_000_000;
  const nowSec = now / 1000;
  assert.equal(ms.streamTokenExp(url(server(nowSec + 100))), nowSec + 100);
  assert.equal(ms.streamTokenExp(url(jwt3(nowSec + 100))), nowSec + 100, 'a conventional JWT reads too');
  assert.equal(ms.streamTokenExp(url('garbage')), 0);
  assert.equal(ms.streamTokenExp('http://x/api/player/mix-stream?url=u'), 0);
  assert.equal(ms.streamTokenExpired(url(server(nowSec + 6 * 3600)), now), false);
  assert.equal(ms.streamTokenExpired(url(server(nowSec - 1)), now), true);
  assert.equal(ms.streamTokenExpired(url('garbage'), now), false, 'unreadable: not judged');
  assert.equal(ms.streamTokenExpired('blob:http://x/1', now), false);
  assert.equal(ms.streamTokenExpired('', now), false);
  assert.equal(ms.streamTokenExpired('http://x/music/a.mp3', now), false);
});

test('withStreamToken swaps only the token and keeps every other parameter', async () => {
  globalThis.location = { href: 'http://x/' };
  const ms = await import('../../static/js/mixstream.js');
  const out = new URL(ms.withStreamToken('http://x/api/player/mix-stream?url=a%2Fb&token=old&dur=9', 'new'));
  assert.equal(out.searchParams.get('token'), 'new');
  assert.equal(out.searchParams.get('url'), 'a/b');
  assert.equal(out.searchParams.get('dur'), '9');
  assert.equal(ms.withStreamToken('http://x/api/player/mix-stream?url=a', 'new'), 'http://x/api/player/mix-stream?url=a', 'no token in it: unchanged');
});

test('mixPlayUrl takes a token given by the caller; freshStreamToken honours its own max age', async () => {
  assert.equal(new URL(api.mixPlayUrl({ mix_url: 'u' }, 'given'), 'http://x').searchParams.get('token'), 'given');
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 'minted' }) }; };
  store.streamToken = 'tok';
  assert.equal(await api.freshStreamToken(api.MIX_TOKEN_MAX_AGE_MS), 'minted', 'the module has never minted: older than any limit');
  assert.equal(calls, 1);
  assert.equal(await api.freshStreamToken(api.MIX_TOKEN_MAX_AGE_MS), 'minted');
  assert.equal(calls, 1, 'minted just now: reused');
});

test('element chatter cannot use up the log budget the failure lines need', async () => {
  globalThis.location = { href: 'http://x/' };
  const sent = [];
  globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body).k); return { ok: true }; };
  const { mixLog } = await import('../../static/js/mixlog.js');
  const el = { src: 'http://x/api/player/mix-stream?url=u', currentTime: 1, readyState: 0, networkState: 0, paused: true, error: null };
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60 * 1000;           // a window of its own
  try {
    for (let i = 0; i < 100; i++) mixLog(['src', 'emptied', 'abort'][i % 3], el);
    for (const k of ['recover', 'wait', 'skip', 'token']) mixLog(k, el);
    assert.ok(sent.filter((k) => ['src', 'emptied', 'abort'].includes(k)).length <= 14, 'chatter is capped');
    for (const k of ['recover', 'wait', 'skip', 'token']) assert.ok(sent.includes(k), `${k} still goes out`);
  } finally { Date.now = realNow; }
});

test('mixStatus gives up on a request that never answers', async () => {
  globalThis.location = { href: 'http://x/' };
  const ms = await import('../../static/js/mixstream.js');
  let aborted = false;
  globalThis.fetch = (u, o) => new Promise((_, rej) => { o.signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); }); });
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms2) => realSet(fn, ms2 > 1000 ? 5 : ms2);   // the 8 s limit, shortened
  try {
    assert.equal(await ms.mixStatus('http://x/api/player/mix-stream?url=u'), null);
  } finally { globalThis.setTimeout = realSet; }
  assert.equal(aborted, true);
});
