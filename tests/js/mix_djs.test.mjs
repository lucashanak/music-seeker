// The DJs row above mix results: sites' own DJ answers + uploaders of the results on screen,
// folded by exact name. Run by file path:
//   node --test tests/js/mix_djs.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveDjs, mergeDjs, djMeta, djInitials, djKey, nextFeedPoll, FEED_POLL } from '../../static/js/mixdjs.js';

test('feed polling backs off while the pending count drops, gives up when it stops dropping or after minutes', () => {
  let r = nextFeedPoll(null, 37, 0);
  assert.equal(r.delay, 6000);
  const delays = [r.delay];
  // 37 -> 30 -> 22 -> 10: always dropping, so it keeps going, 1.5x longer each time, capped
  for (const [p, t] of [[30, 6000], [22, 15000], [10, 30000], [5, 60000], [2, 90000], [1, 120000]]) {
    r = nextFeedPoll(r.state, p, t);
    assert.ok(!r.giveUp);
    delays.push(r.delay);
  }
  assert.deepEqual(delays, [6000, 9000, 13500, 20250, 30000, 30000, 30000]);
  // nothing pending: done, not "gave up"
  assert.deepEqual(nextFeedPoll(r.state, 0, 130000), { state: null, delay: null, giveUp: false });

  // stuck at 5: tolerated twice, the third ask in a row without a drop gives up
  let s = nextFeedPoll(null, 5, 0);
  s = nextFeedPoll(s.state, 5, 6000);
  assert.ok(!s.giveUp);
  s = nextFeedPoll(s.state, 5, 15000);
  assert.ok(!s.giveUp);
  s = nextFeedPoll(s.state, 5, 28000);
  assert.equal(s.giveUp, true);
  assert.equal(s.delay, null);

  // a drop resets the stall count
  let d = nextFeedPoll(null, 5, 0);
  d = nextFeedPoll(d.state, 5, 6000);
  d = nextFeedPoll(d.state, 4, 15000);
  d = nextFeedPoll(d.state, 4, 28000);
  assert.ok(!d.giveUp);

  // dropping slowly for ever still stops after FEED_POLL.maxMs
  let long = nextFeedPoll(null, 100, 0);
  long = nextFeedPoll(long.state, 99, FEED_POLL.maxMs + 1);
  assert.equal(long.giveUp, true);
});

const res = (source, uid, uploader, n = 1) => Array.from({ length: n }, (_, i) => ({
  source, source_label: source, uploader_id: uid, uploader, uploader_url: `https://x/${uid}`, url: `https://x/${uid}/${i}`,
}));
const srv = (source, uid, name, followers = 0, uploads = 0) => ({ source, source_label: source, user_id: uid, name, image: '', url: '', followers, uploads });

test('uploaders of the results become DJs, the busiest first; one without a page does not', () => {
  const d = deriveDjs([
    ...res('soundcloud', 'a', 'A', 1), ...res('soundcloud', 'b', 'B', 3),
    ...res('youtube', '@nochannel', 'Y'), ...res('youtube', 'UC' + 'x'.repeat(22), 'Chan'),
    { source: 'mixcloud', uploader_id: '', uploader: 'nobody' },
  ]);
  assert.deepEqual(d.map((x) => x.name), ['B', 'A', 'Chan']);
  assert.equal(d[0].inResults, 3);
});

test('a DJ the site found and the same DJ among the results is one card, the site\'s entry', () => {
  const m = mergeDjs([srv('mixcloud', 'dj1', 'DJ One', 50, 10)], res('mixcloud', 'dj1', 'DJ One', 2));
  assert.equal(m.length, 1);
  assert.equal(m[0].followers, 50);
  assert.equal(m[0].inResults, 2);
});

test('exact same name on two sites folds under the bigger audience; different names do not', () => {
  const m = mergeDjs(
    [srv('mixcloud', 'dj', 'DJ Alex', 10, 5), srv('hearthis', 'djalex', 'dj alex ', 300, 40), srv('hearthis', 'other', 'DJ Alexa', 1, 1)],
    []);
  assert.deepEqual(m.map((x) => djKey(x)), ['hearthis/djalex', 'hearthis/other']);
  assert.deepEqual(m[0].also.map((x) => djKey(x)), ['mixcloud/dj']);
  assert.equal(m[0].also[0].also, undefined);
});

test('switched-off sites and the cap are respected; the site\'s own order comes first', () => {
  const m = mergeDjs([srv('mixcloud', 'm1', 'M1'), srv('hearthis', 'h1', 'H1')],
    [...res('soundcloud', 's1', 'S1', 2), ...res('soundcloud', 's2', 'S2')], { sources: ['mixcloud', 'soundcloud'], max: 3 });
  assert.deepEqual(m.map((x) => x.name), ['M1', 'S1', 'S2']);
  assert.equal(mergeDjs([srv('mixcloud', 'm1', 'M1'), srv('mixcloud', 'm2', 'M2')], [], { max: 1 }).length, 1);
});

test('meta says only what is known; initials cope with one word, accents and nothing', () => {
  assert.equal(djMeta(srv('mixcloud', 'a', 'A', 1111, 1)), 'mixcloud · 1,111 followers · 1 mix');
  assert.equal(djMeta({ source: 'soundcloud', inResults: 3, followers: 0, uploads: 0 }), 'soundcloud · 3 in these results');
  assert.equal(djInitials('DJ Zoukman'), 'DZ');
  assert.equal(djInitials('élan'), 'ÉL');
  assert.equal(djInitials('  '), '?');
});
