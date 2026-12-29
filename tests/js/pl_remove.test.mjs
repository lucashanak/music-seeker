// "Remove from playlist" on the playing track (plremove.js): by (index, song id), the
// row stays in the queue marked as not in the playlist, Undo puts the song back at its
// old index. And the mix source label (mixstream.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removePlayingFromPlaylist, restoreAt } from '../../static/js/plremove.js';

const _mem = new Map();
globalThis.localStorage ??= { getItem: (k) => _mem.get(k) ?? null, setItem: (k, v) => _mem.set(k, String(v)), removeItem: (k) => _mem.delete(k) };
globalThis.sessionStorage ??= globalThis.localStorage;
const { mirrorIndex } = await import('../../static/js/deskpool.js');
const { mixSourceLabel } = await import('../../static/js/mixstream.js');

function fakeServer(ids) {
  const rows = ids.slice();
  const calls = [];
  const api = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/library/playlist-remove') {
      const { index, song_id } = opts.body;
      if (rows[index] !== song_id) { const e = new Error('changed'); e.status = 409; throw e; }
      rows.splice(index, 1);
      return { tracks: rows.map((id) => ({ id })) };
    }
    if (url.endsWith('/tracks') && opts.method === 'PUT') {
      const id = opts.body.song_ids[0];
      if (rows.includes(id)) return { status: 'ok', added: 0, existing: 1 };
      rows.push(id); return { status: 'ok', added: 1, existing: 0 };
    }
    if (url.endsWith('/reorder')) {
      assert.deepEqual(opts.body.read_ids, rows, 'reorder reads what the server holds');
      rows.splice(0, rows.length, ...opts.body.song_ids); return { status: 'ok' };
    }
    if (/\/api\/library\/playlist\/[^/]+$/.test(url)) return { tracks: rows.map((id) => ({ id })) };
    throw new Error('unexpected ' + url);
  };
  return { rows, calls, api };
}

const toasts = [];
const toast = (msg, err, opts) => toasts.push({ msg, err, opts });

test('a row that still has the provider\'s id is found by exact name and artist, Undo uses the server\'s id', async () => {
  let rows = [{ id: 'nav1', name: 'B (Remix)', artist: 'Y' }, { id: 'nav2', name: ' b', artist: 'Y' }, { id: 'nav3', name: 'C', artist: 'Y' }];
  const calls = [];
  const api = async (url, o = {}) => {
    calls.push({ url, body: o.body });
    if (url.endsWith('/playlist-remove')) {
      assert.equal(rows[o.body.index].id, o.body.song_id);
      rows = rows.filter((_, i) => i !== o.body.index);
    } else if (url.endsWith('/tracks')) { rows.push({ id: o.body.song_ids[0], name: 'B', artist: 'Y' }); return { added: 1 }; }
    else if (url.endsWith('/reorder')) rows = o.body.song_ids.map((id) => rows.find((r) => r.id === id));
    return { tracks: rows };
  };
  const arg = (item) => ({ api, toast, pl: { id: 'p1', name: 'Mine' }, at: 0, item, cleanName: item.name, cleanArtist: item.artist });
  toasts.length = 0;
  assert.equal(await removePlayingFromPlaylist(arg({ id: 'deezer9', name: 'B', artist: 'Y' })), true);
  assert.deepEqual(rows.map((r) => r.id), ['nav1', 'nav3'], 'not the remix');
  await toasts.at(-1).opts.onAction();
  assert.deepEqual(rows.map((r) => r.id), ['nav1', 'nav2', 'nav3']);
  assert.equal(await removePlayingFromPlaylist(arg({ id: 'deezer8', name: 'Z', artist: 'Y' })), false);
  assert.match(toasts.at(-1).msg, /Nothing removed: Mine has no track named exactly "Z"/);
  assert.equal(rows.length, 3);
});

test('a playlist that cannot be read is said to be unreadable, not "changed meanwhile"', async () => {
  const api = async (url) => { const e = new Error('x'); e.status = url.endsWith('/playlist-remove') ? 409 : 502; throw e; };
  toasts.length = 0;
  assert.equal(await removePlayingFromPlaylist({ api, toast, pl: { id: 'p1', name: 'Mine' }, at: 0, item: { id: 'deezer9', name: 'B' } }), false);
  assert.match(toasts.at(-1).msg, /^Could not read Mine/);
});

test('removes the row by (index, song id), never by name, and keeps the queue row', async () => {
  const srv = fakeServer(['a', 'b', 'c', 'b']);
  const queue = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }, { id: 'b', name: 'B' }];
  let changed = 0;
  toasts.length = 0;
  const ok = await removePlayingFromPlaylist({ api: srv.api, toast, pl: { id: 'p1', name: 'Mine' }, at: 3,
    item: queue[3], cleanName: 'B', cleanArtist: '', onChange: () => changed++ });
  assert.equal(ok, true);
  assert.deepEqual(srv.rows, ['a', 'b', 'c'], 'the SECOND copy went, not the first');
  assert.equal(srv.calls[0].url, '/api/library/playlist/p1', 'the row is found by song id first');
  assert.equal(srv.calls[1].url, '/api/library/playlist-remove');
  assert.ok(!srv.calls.some((c) => c.url.includes('remove-by-name')));
  assert.equal(queue.length, 4, 'the playing row stays in the queue');
  assert.equal(queue[3].desk, true, 'marked as not a playlist row');
  assert.equal(changed, 1);
  const t = toasts.at(-1);
  assert.equal(t.opts.actionLabel, 'Undo');
  assert.match(t.msg, /Removed "B" from Mine/);
});

test('Undo puts the song back at the index it had', async () => {
  const srv = fakeServer(['a', 'b', 'c', 'd']);
  const queue = srv.rows.map((id) => ({ id, name: id.toUpperCase() }));
  toasts.length = 0;
  await removePlayingFromPlaylist({ api: srv.api, toast, pl: { id: 'p1', name: 'Mine' }, at: 1,
    item: queue[1], cleanName: 'B', cleanArtist: '', onChange: () => {} });
  assert.deepEqual(srv.rows, ['a', 'c', 'd']);
  // A later row still maps to its playlist index while the removed one is marked.
  assert.equal(mirrorIndex(queue, 2), 1);
  await toasts.find((t) => t.opts && t.opts.onAction).opts.onAction();
  assert.deepEqual(srv.rows, ['a', 'b', 'c', 'd']);
  assert.equal(queue[1].desk, undefined, 'a playlist row again');
  assert.match(toasts.at(-1).msg, /Restored to Mine/);
});

test('a row that changed meanwhile is not removed (409) and the queue is untouched', async () => {
  const srv = fakeServer(['a', 'x', 'c']);
  const item = { id: 'b', name: 'B' };
  toasts.length = 0;
  const ok = await removePlayingFromPlaylist({ api: srv.api, toast, pl: { id: 'p1', name: 'Mine' }, at: 1,
    item, cleanName: 'B', cleanArtist: '', onChange: () => assert.fail('no change') });
  assert.equal(ok, false);
  assert.deepEqual(srv.rows, ['a', 'x', 'c']);
  assert.equal(item.desk, undefined);
  assert.equal(toasts.at(-1).err, true);
});

test('restoreAt: a song still in the playlist is not added twice', async () => {
  const srv = fakeServer(['a', 'b']);
  assert.equal(await restoreAt(srv.api, 'p1', 'b', 0), 'exists');
  assert.deepEqual(srv.rows, ['a', 'b']);
});

test('mixSourceLabel names the site, never YT for Mixcloud/hearthis', () => {
  assert.equal(mixSourceLabel('https://www.mixcloud.com/dj/set/'), 'MIXCLOUD');
  assert.equal(mixSourceLabel('https://soundcloud.com/a/b'), 'SOUNDCLOUD');
  assert.equal(mixSourceLabel('https://hearthis.at/a/b/'), 'HEARTHIS');
  assert.equal(mixSourceLabel('https://www.youtube.com/watch?v=x'), 'YT');
  assert.equal(mixSourceLabel('https://example.org/x'), 'MIX');
  assert.equal(mixSourceLabel('nonsense'), 'MIX');
});
