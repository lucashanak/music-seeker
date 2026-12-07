# Replacing Last.fm with free sources: result

Brief: `notes/impl/lastfm-nahrada-zadani.md`, plus the coordinator's addendum (handled in the last section).
Nothing is committed, deployed or run against production. `static/index.html` and `CLAUDE.md` are untouched.
There are no new dependencies.

## What changed, by point of the brief

### 1. Provider facade: `app/services/musicmeta.py` (new)

The facade has the same functions and return shapes as `lastfm.py` (`get_top_tags`, `get_tag_tracks`,
`get_tag_albums`, `get_tag_artists`, `get_similar_tracks`, `get_similar_artists`, `get_artist_top_tracks`,
`get_artist_top_tags`, `get_track_top_tags`) plus `available()`, which is always True. It also exposes
`lookup_artist_tags` and `lookup_track_tags`, which return `{tags, src, complete}`.

- **Last.fm lock** (`_lastfm`, `_lock`, `_lock_reason`, l. 50-101):
  - Error 33, "Pro Required" or HTTP 401/403 locks Last.fm for 24 h. A timeout or 5xx does not lock.
  - Nothing calls Last.fm while it is locked.
  - The lock is logged ONCE at WARNING on the `musicseeker` logger. The log line carries only "HTTP 403" or
    "error 33", never the exception text, because httpx puts the request URL, API key included, into its
    messages.
  - `lastfm.get_artist_top_tags` and `get_track_top_tags` take `strict=True` (`lastfm.py:149,162`). With it
    they raise instead of returning `[]`; the old contract stays the default.
  - **Choice: which answer is used.** A non-empty Last.fm answer is used as is. An empty answer, a failure or a
    lock falls through to the free source.
- **Names** (`split_artists`, `_artist_candidates`):
  - Credits are split on ` • `, `, `, ` & `, ` feat. `, ` ft. ` (case-insensitive) and ` x `.
  - The primary artist is tried first, then the others.
  - A credit containing a comma or `&` but no ` • ` is first tried whole, so "Earth, Wind & Fire" stays one
    artist. A ` • ` join is the app's own and is never tried whole.
- **`get_similar_artists`**:
  - Source: Deezer `_deezer_artist_by_name` followed by `deezer_related_artists`.
  - `match` is synthesized from rank as `max(0.2, 1 - 0.04*i)`.
  - Answers are cached in memory for 6 h (at most 512 entries). Rows carry the Deezer `id`.
- **`get_artist_top_tracks`**:
  - Source: Deezer top tracks through the existing cached helper.
  - New keyword `artist_id=`, so a related artist is not looked up by name a second time.
  - The top 10 rows are cached in memory for 6 h.
- **`get_similar_tracks`**: tracks that share mined playlists with the seed, offline.
  - The index (`_index`) is built from `cooccur._cache` without copying it. Rows are references and keys are
    the normalized title plus the primary artist.
  - It is rebuilt when the new counter `cooccur._gen` changed (`cooccur.py:89,197,223`), at most every 300 s.
  - **Choice:** `match = shared / (seed_playlists + 1)`. Damping by one means a seed found in a single
    playlist does not give every co-member a perfect 1.0.
- **Tags**, all on a 0..100 scale, merged and de-duplicated by keeping the max count. `src` is the joined set
  of contributing sources, e.g. `deezer+mb+scene`.
  - (a) **Scene tags.** These are the mined-playlist queries of the track's (or artist's) playlists, counted
    and scaled to 100. Only known terms pass the filter: tagvec `_TAG_CONCEPTS`/`_CONCEPTS`,
    `DISCOVER_PRESETS` (a copy of `ZOUK_PRESETS`), Deezer genre names (a static list plus the live genre-wall
    cache) and tags already present in the tag cache. "richard" is dropped. The set is memoised by tag-cache
    size.
  - (b) **MusicBrainz artist tags plus genres.** An artist is accepted only on an exact normalized name
    (NFC, casefold, trimmed) with score 100, and only when exactly ONE such artist is in the results.
    **Choice:** two exact matches count as ambiguous and give nothing.
    - Only the search call is made, with no second lookup call. The search payload's `tags` (and `genres` if
      present) are used.
    - In a track's tags these are weighted ×0.6 (`MB_TRACK_SCALE`), mirroring tagvec's artist discount.
  - (c) **Deezer album genre** of the track, at count 20 (low weight).
    - It costs a search plus `/album/{id}` with `Accept-Language: en`, because Deezer localises genre names
      by the caller's IP.
    - It is cached persistently, like (b).
- **Persistent cache `DATA_DIR/musicmeta.json`**:
  - It holds the MusicBrainz and Deezer-genre answers.
  - It is written atomically (temp file plus `os.replace`).
  - Positive answers live 180 days, negative answers 30 days. Failures are never written.
- **Background worker** (`_schedule`, `_drain`):
  - **The request path never waits on MusicBrainz.** Misses are queued for ONE worker task, so at most one
    MusicBrainz request is in flight.
  - The queue is bounded at 500 entries and de-duplicated by key.
  - Pacing: MusicBrainz at 1 request per 1.1 s. Deezer jobs at 1 job per 1 s (1-2 calls each), on top of
    the shared `_deezer_limit`, so background work takes at most ~10 of the 35 calls per 5 s.
  - A failed key is held back for 10 min.
  - When the worker fetches an artist's related artists, it also queues their top tracks. One round of
    background work is then enough for arm D.
  - User-Agent: `MusicSeeker/1.0 (self-hosted music app)`.
- **`get_tag_tracks`, `get_tag_artists`, `get_tag_albums`**:
  - They mine exactly the tag query through cooccur's own `_search_playlists` and `_playlist_tracks`
    (semaphore, quota retries, existing cache keys `q:<tag>:6`), so the 784 keys already mined are reused.
  - Tracks are ranked by `co_count` and versions are folded ("Gypsy (Radio Edit)" counts as "Gypsy").
  - Artists and albums are aggregated by summed `co_count`. Album rows carry the cover. Artist rows get their
    picture from the router's existing `fill_missing_art`.
  - With `allow_network=False` (the radio callers) they read only the cache and queue a background mine.
- **`get_top_tags`** (the tag cloud) counts:
  - tags in the tag cache (one per track entry);
  - known scene queries in the cooccur cache (distinct mined tracks per query);
  - `discovery_genres`, which are always included even under a tight `limit`.

### 2. tagvec (`app/services/tagvec.py`)

- `_fetch_one` (l. ~250-280) uses `musicmeta.lookup_track_tags`. It caches **only complete lookups**. A failed
  Last.fm call, or a MusicBrainz or Deezer-genre answer still pending, leaves the key uncached, so a later
  request asks again. A complete lookup with nothing is cached as `none`.
- New entries carry `"v": 2`. `src` is `track`/`artist` (Last.fm) or the joined free sources. `vector()` still
  discounts only `src == "artist"`, so the existing values keep working.
- `prefetch` (l. 288) no longer no-ops without a Last.fm key. The `no_key` field is gone from its stats.
- **One-time cleanup** (`_drop_outage_nones`, l. 162-185, called from `_load`):
  - It drops `src` none/None entries with `ts >= 1796083200` (2026-12-01 00:00 UTC) and no `"v"`.
  - It flushes and logs `dropped N …` at WARNING.
  - It is idempotent: entries written by the new code carry `v` and survive. Every entry with tags, and every
    entry from before the outage, is kept.

### 3. Discover router (`app/routers/discover.py`) and `static/js/discover.js`

- The 503 "Last.fm API key not configured" gate is gone.
- `/discover/tags` and `/discover/tag/{tag}` wrap the provider calls (l. 25-29, 51-67) and also
  `fill_missing_art`. A failure gives `200` with empty results and a WARNING carrying the exception class only.
- **Bug found while testing:** the handler has a query parameter named `type`, so `type(e).__name__` inside
  it raised a TypeError, which surfaced as a 500. It uses `e.__class__.__name__` now.
- `discover.js`: the misleading "Last.fm tags" comment on the presets is rewritten; the presets are kept. An
  empty tag cloud now shows "No tags yet". An empty tag page already rendered "No results found".

### 4. Radio and recommendations (`app/services/radio.py`)

- Every `lastfm.X` / `lastfm.LASTFM_API_KEY` call site now calls `musicmeta.X` / `musicmeta.available()`:
  l. 149-159, 183, 420-423, 992-1019, 1139-1151, 1320-1337, 1423-1459, 1493. Arm structure and scoring are
  unchanged. `recommendation_source` lastfm/combined/deezer keep working; "lastfm" means the facade.
- **Latency guard (addendum point 2).** In `get_playlist_recommendations` the new network arms are cache-only:
  - arm A passes `get_radio_tracks(..., allow_network=False)`;
  - arm C calls `get_tag_tracks(..., allow_network=False)`;
  - arm D calls `get_similar_artists` and `get_artist_top_tracks(..., allow_network=False)`.

  Misses are filled by the worker. The `/api/radio` endpoint and the DLNA refill keep `allow_network=True`
  (the default), because they run once and need an answer.
- `_get_lastfm_radio` fetches the similar-artist top tracks concurrently instead of one after another.
- `_resolve_lastfm_tracks` passes through rows that already carry an `id` or an `image`. These are Deezer top
  tracks and mined rows, the same kind of row the cooccur arm has always returned unresolved. That avoids one
  Deezer search per row on the request path.
- Profile and candidate artist tags (`_build_profile`, vibe, legacy overlap) come from the facade. With
  Last.fm locked they are offline: cached scene plus MusicBrainz tags.

## Tests

- New file `tests/test_musicmeta.py`, 36 tests, no network. Last.fm is faked at the httpx level (a real
  `httpx.Response(403)` / error-33 body / `ReadTimeout`) or at `lastfm._get`. Deezer and MusicBrainz are faked
  by monkeypatching the wrappers or `httpx.AsyncClient`. The tests cover:
  - **Lock:** 403 locks after exactly one Last.fm call, with one WARNING and no key in the log; error 33 in
    the body locks; a timeout does not lock; the lock expires after 24 h.
  - **Facade shapes and fallbacks:** each function, including a Last.fm answer used while Last.fm works, and
    the `strict` contract of the tag functions.
  - **Names:** splitting on " • "; a joined credit's related artists come from the primary artist.
  - **MusicBrainz:**
    - strict matching: the short-name fuzzy hit is rejected, as are a score below 100 and two exact matches;
    - a correct match is accepted and its counts scaled;
    - the request path never awaits MusicBrainz (a hanging fake, the lookup returns in under 0.5 s and the
      key is not queued twice);
    - one request at a time, paced, with the generic User-Agent;
    - the persistent cache survives a reload, and its negative TTL expires at 30 days while positives
      survive;
    - a failed lookup is not cached and not re-queued hot.
  - **tagvec:**
    - `prefetch` works without a key;
    - a failed or pending lookup is not cached, while a complete empty one is cached as `none`;
    - the outage cleanup drops 1 of 4 entries, rewrites the file and drops nothing on a second load.
  - **Scene-tag noise filter:** "richard" is dropped, but counts once it is a known tag.
  - **Discover:** 200 with fallback data without a key and with Last.fm locked. No 500 when Deezer raises
    "Quota limit exceeded", when the index breaks, or when the tag rows break; every case answers 200 with
    an empty list.
  - **Recommendations, flags off and prod flags on (`RECO_TAG_VECTORS=1`, `RECO_COOCCUR=1`):**
    - arm C returns mined rows and arm D returns non-empty related artists, and a track reachable only via
      arm D appears in the output;
    - Last.fm is called once and never again;
    - mined and Deezer rows are never re-resolved;
    - with the worker disabled, the request path makes **zero** Deezer calls for the new arms;
    - "More like this" track radio, in both flag states, gets its similar and seed-tag arms from mined
      playlists.
  - **Addendum 1:** with no `discovery_genres` and Last.fm locked, the profile has top tags and `cooccur.mine`
    is called with `{brazilian zouk, kizomba}`.
- **Tests fail on the old code.**
  - With the old `lastfm.py`, `tagvec.py`, `radio.py` and `discover.py` restored by `git stash` (keeping
    `musicmeta.py` and `cooccur._gen`): **14 failed, 22 passed**. All 14 behaviour-change tests fail. The 22
    that pass test the new module in isolation.
  - With all the old code (no `musicmeta.py`), the file fails at collection.
  - A direct check of the old code: `/discover/tags` and `/discover/tag/kizomba` without a key both give 503;
    `tagvec.prefetch` gives `{"no_key": True}`.
- **Suite:**
  - `python3 -m pytest tests/ -q`: **1126 passed, 14 skipped** (baseline 1090/14, plus the 36 new tests). Run
    twice; the last run was after the final edits.
  - JS: `for f in tests/js/*.test.mjs; do node --test "$f"; done` gives **515 passed, 0 failed**.
    `node --check static/js/discover.js` passes.

## Latency: `POST /api/player/recommendations`

The bench script was a scratch file and is not kept.

- **Setup.** Every outside call goes through a fake `httpx.AsyncClient` with a fixed delay:
  - Deezer 80 ms, with the real limiter still in place;
  - Last.fm 100 ms, answering 403 / error 33;
  - MusicBrainz 200 ms.
- Prod flags on, `LASTFM_API_KEY` set, a synthetic mined scene of 24 playlists × 40 tracks, 40-track playlist,
  limit 20. Six sequential requests with a 4 s pause between them.

| request | old code | new code |
|---|---|---|
| 1 (cold) | 1.49 s, 74 Last.fm + 12 Deezer calls | 0.29 s, 5 Last.fm (concurrent, before the lock) + 15 Deezer |
| 2-6 | 0.16-0.17 s, 4 Last.fm + 12 Deezer | 0.17-0.18 s, 0 Last.fm + 12-13 Deezer |

- Deezer calls per request are unchanged (12; the occasional 13th is a background worker call that landed in
  the window). The new arms add **no** request-path Deezer calls (also asserted by a test). All 20 recs came
  back on every request in both versions.
- Index cost: building the co-occurrence index over 35 830 synthetic rows takes ~210 ms of CPU (on this
  loaded machine) and holds ~17 MB. It happens once, then at most every 300 s while the cooccur cache changes.
- Not measured: the production baseline of 1.4-4.0 s given in the addendum (production was not touched).

## Addendum (coordinator)

1. **Arm G anchors.**
   - The profile's tags now come from the facade (scene plus cached MusicBrainz tags), so with no
     `discovery_genres` arm G falls back to profile tags again.
   - Test: `test_cooccur_arm_gets_anchors_from_free_profile_tags`.
   - Caveat: scene tags exist only for artists that appear in the cooccur cache under a known query. For an
     artist with neither scene nor MusicBrainz tags, the profile stays tagless until MusicBrainz answers in
     the background.
2. **Quota blips.**
   - The request path adds no Deezer calls (see the latency table). Arms A-fallback, C and D read only
     in-memory and persistent caches, so a Deezer quota error in the background never touches a request.
   - Related artists and top tracks are cached in memory for 6 h. MusicBrainz and Deezer genres are cached
     persistently.
   - Background Deezer work is paced at 1 job/s on top of the shared limiter.
   - Not addressed: the existing Deezer-only arms (seed radio, artist radio) can still hit a quota blip. That
     is unchanged code.
3. **Baseline 1.4-4.0 s.** The comparison above is with fakes, not production. The new code's request-path
   work is a subset of the old code's: no per-track Last.fm 403 round trips, and no new Deezer calls.

## Known limits

- **First request after a cold start.**
  - Arms C and D and the similar-artist fallback contribute nothing until the worker has filled the caches,
    typically after one more request.
  - Tag vectors for incompletely looked-up tracks are empty until MusicBrainz and the Deezer genre answered.
    MusicBrainz runs at 1.1 s per artist, so MyZouk's 127 artist strings take about 2-3 min.
- **Last.fm "none" entries from before 2026-12-01 are kept** (per the brief). They never get the free sources'
  tags.
- **Ambiguous MusicBrainz names** (two exact matches) give no tags. The worker tries the next split name in
  that case.
- **Deezer genres are broad** ("Pop", "Dance"). They are weighted low (20).
- **Mining a new tag in the background** (arm C, track radio) is a short Deezer burst through cooccur's own
  semaphore and the shared limiter, the same as `cooccur.warm_in_background` today.
- **`_resolve_lastfm_tracks` pass-through.** If Last.fm ever answers again, its rows that carry a real image
  are now passed through without a Deezer id, like cooccur rows.
- **Not migrated:** `test_reco_eval.py` (repo root, hits production, not part of the suite) still requires
  `LASTFM_API_KEY` and counts `lastfm._get` calls.
- **`DISCOVER_PRESETS`** duplicates `ZOUK_PRESETS` from `discover.js`. Both are commented.
- **Old code leaked the API key into logs.** `radio.py` logged `Last.fm radio failed: {e}` with the full URL,
  `api_key` included, on every 403. Seen in the old-code test run. The facade no longer lets Last.fm errors
  reach those log lines.

## Not verified

- Against the real services: MusicBrainz search payloads, the shape of Deezer `/album/{id}` `genres`,
  `/artist/{id}/related` coverage on the user's library, and the 97/127 figure. All were faked, using shapes
  from the brief and existing fixtures.
- The production cooccur cache (784 keys): scene-tag coverage, index build time and memory on the real data.
- The one-time `tag_vectors.json` cleanup on the real file (372 entries expected).
- Recommendation quality: the output was not judged by ear or with the eval harness. Latency is from fakes only.
- The Discover UI in a browser (the empty states, tag pages served by mining).

---

# Round 2: YouTube Music as a recommendation source, plus the two follow-ups

Nothing is committed, deployed or run against production. No new dependencies: the bundled `ytmusicapi` is reused
through the lazy client `search_providers._get_ytmusic`.

## What changed

### 1. YouTube Music in the facade and in radio

The new module `app/services/ytradio.py` (518 lines) is the ONLY place that calls YouTube Music for
recommendations.

- **`radio_for(name, artist)`**
  - Resolves the seed's videoId with `search(filter="songs")`, then asks
    `get_watch_playlist(videoId, radio=True, limit=25)`.
  - The seed must match: the same primary artist (normalized) plus a matching or containing title. Otherwise the
    answer is negative; there is no guessing.
- **`related_cached(artist)`**
  - Calls `search(filter="artists")`, takes exactly ONE exact name match, then reads
    `get_artist(browseId)["related"]["results"]`.
  - It is cache-only and never awaited: a miss goes to the background queue.
- **Rows** (`rows_from_watch`, l. 265)
  - The artist is `artists[0].name`; the name is the title as YouTube Music gives it.
  - Dropped: rows without a videoId, `videoType` PODCAST/EPISODE, rows without an artist, the seed itself (by id and
    by normalized name+artist), and duplicates by normalized name+artist.
  - `match` comes from rank: 1.0, then down to ≥ 0.2.
  - **No videoId on the row.** `resolve_stream` plays by name + artist and cannot use one, so it is dropped as the
    brief requires. The rows carry `image` (the thumbnail), which is also why they are never re-resolved.
  - Rows carry `"via": "ytmusic"`. Without it, one YouTube Music track would count as several sources (see the
    third bullet below).
- **Facade** (`musicmeta.py`)
  - `get_similar_tracks` merges the mined-playlist neighbours with the seed's YT Music radio (`_merge_ranked`, l. 739).
  - **Choice:** a track both sources found comes before every single-source track, with
    `match = 1-(1-a)(1-b)`. A pure probabilistic OR could not satisfy "ranks higher", because YT Music's rank-1 row
    already has match 1.0.
  - `get_similar_artists` merges Deezer related artists with YouTube Music's. The Deezer row, with its id, is kept
    when both have the artist.
- **Radio** (`radio.py`)
  - A new arm, `ytmusic`:
    - E in `get_playlist_recommendations` (l. 1357): YT radio of the same `seeds[:3]` the other arms use.
    - `_arm_ytmusic` in `get_track_radio` (l. 1061).
  - `GET /api/radio` combined (`_get_combined_radio`) interleaves Deezer / similar / YT Music round-robin.
  - **One source per YT row.** A YT row reaches a request through three paths: arm A (via the facade's similar
    tracks and the combined YT half) and the `ytmusic` arm. Aggregation therefore counts
    `entry["sources"].add(t.get("via") or src)` (l. 1093, 1419). Without that, a YT-only track scored as three
    sources. A test pins it and fails without the line.

### 2. YouTube protection (mandatory)

All of this lives in `ytradio.py`.

- **Playback's cool-down:** `usable()` (l. 108) is false while `player.youtube_rate_limited()`. Nothing is called and
  nothing is queued. The worker stops when the cool-down starts mid-queue.
- **Own breaker** (`_call`, l. 124):
  - 429, "too many requests", "sign in to confirm", "not a bot", a consent redirect, "unusual traffic" or captcha
    park the source for 30 min (`PARK_SECONDS`).
  - So do 3 failures in a row (`FAIL_LIMIT`).
  - The park is logged once at WARNING ("… parked for 30 min …; playback is not affected").
  - It never calls `player.note_youtube_rate_limit`, so playback is never parked by recommendations.
- **Pace:** `PACE = 2.0 s` between calls, process-wide, measured from the END of the previous call. Exactly one call
  is in flight (`_busy`). The blocking ytmusicapi call runs in `asyncio.to_thread`.
- **Persistent cache `DATA_DIR/ytmusic_reco.json`** (atomic temp file plus `os.replace`):

  | entry | lifetime |
  |---|---|
  | seed name+artist → videoId | 30 days (negative answers 48 h) |
  | radio rows | **72 h** |
  | related artists | 7 days |

  The file is capped at 500 radio entries; the oldest are dropped.
- **Per-request budget:** `Budget` in a ContextVar, set by `@ytradio.with_budget` on `get_playlist_recommendations`,
  `get_track_radio` and `get_radio_tracks`. An outer budget is reused: the recommendations' per-seed
  `get_radio_tracks` calls share it.
  - At most `REQUEST_MAX_CALLS = 3` calls and `REQUEST_BUDGET_S = 3.0 s` of waiting per request.
  - Requests asking about the same seed share one in-flight task (`_inflight`).
- **Choice: when a request may wait** (`_worth_waiting`, l. 456). Only for ONE seed per request, and only when that
  seed's videoId is already cached, so a single radio call is enough (1.0–1.7 s measured).
  - An unresolved seed needs two calls `PACE` apart (~4.5 s). That never fits in 3 s, so the request would only lose
    3 s for nothing.
  - Such seeds, and every other miss, go to the bounded background queue (`QUEUE_MAX = 100`, one worker, same
    pace and breaker) and serve the next request.
  - In practice a request makes **0 or 1** YT Music calls, and the cap of 3 is a hard ceiling.

### 3. Follow-ups from round 1

- **Last.fm-era "none" entries.** `tagvec._retry_eligible` (l. 290) matches `src` none without `"v"`.
  - `prefetch` treats such an entry as uncached, and `_fetch_one` re-asks with
    `musicmeta.lookup_track_tags(..., free_only=True)`, which never calls Last.fm (it already said "nothing").
  - The retry only rewrites the entry once the lookup is COMPLETE: with tags, or as `none` with `v: 2`. After that it
    is never retried.
  - While MusicBrainz or the Deezer genre is still queued, the old entry stays and the next prefetch tries again.
    The request-path part is offline (cache reads); the network part runs in musicmeta's bounded background queue.
  - So the ~1057 entries refill as the tracks show up in profiles and candidates, not in one sweep.
- **Co-occurrence index off the event loop** (`musicmeta.py` l. 209-290).
  - `_build_index(snapshot, gen)` is a pure function run in `asyncio.to_thread`. The snapshot
    `list(cooccur._cache.items())` is taken on the loop; cooccur replaces values and never mutates them.
  - `_index()` never builds on a running loop. It returns the installed index, or an empty one before the first
    build, and starts a background rebuild when the cache changed. `INDEX_MIN_AGE` went from 300 s back to 60 s,
    since a rebuild no longer blocks.
  - The first-ever build is awaited by the async entry points (`_ensure_index`), in the thread.
  - Sync callers without a loop (scripts) build in place.

## Tests

- **`tests/test_ytradio.py`** (22 tests). The ytmusicapi client is a fake; YouTube is never reached.
  - **Rows:** title/artist normalisation and the seed pick.
  - **The arm produces candidates:**
    - a cold request queues; after the worker, the next request has ≥ 2 YT picks;
    - a seed with a known videoId is waited for with one call;
    - "More like this" and combined `/api/radio` include YT rows;
    - the facade merges for tracks and for artists.
  - **Breaker:**
    - 429, a bot check and a consent redirect each park after ONE call, with one WARNING, and leave playback's
      cool-down untouched;
    - 3 failures in a row park it too.
  - **No call while `youtube_rate_limited()`**, including a cool-down that starts mid-queue.
  - **≤ 3 calls per request:** 0 when cold, 1 with known ids; the rest are queued.
  - **Time budget:** with a hanging fake the request answers in < 1.5 s with a 0.8 s budget, and the seed is cached
    afterwards.
  - **Cache:** a hit makes no call, including after a reload from disk; radio entries live ≥ 48 h.
  - **Pace:** calls are paced and one at a time.
  - **One source per YT row.**
- **`tests/test_tagvec_retry_index.py`** (5 tests):
  - the retry happens once, fills tags and does not call Last.fm;
  - a retry that finds nothing is marked and not repeated;
  - a retry still waiting on MusicBrainz keeps the old entry and queues the network work;
  - the index is built in a non-loop thread;
  - a stale index is served without blocking until the new one is installed.
- **`tests/conftest.py`:** an autouse fixture gives every test an offline YT Music client (it knows no songs) and a
  private ytradio state with PACE 0.
  - **Why:** the first run of the round-1 recommendation tests after wiring the arm reached the REAL YouTube Music
    from this dev machine (a few search/radio requests; production was not involved). The fixture makes that
    impossible for the whole suite.
- **Tests fail on the round-1 code.** I swapped in the round-1 snapshot of the app files and the original conftest:
  - `test_tagvec_retry_index.py`: **5 failed**;
  - `test_ytradio.py`: fails at collection (no `ytradio` module).
  - The one-source rule was checked separately by reverting just that line: its test fails.
- **Suite:**
  - `python3 -m pytest tests/ -q`: **1153 passed, 14 skipped** (round 1: 1126; +22 +5).
  - JS (no JS changes in round 2), `for f in tests/js/*.test.mjs; do node --test "$f"; done`: **515 passed, 0 failed**.

## Latency: `POST /api/player/recommendations`

Same bench as round 1, plus a fake YT Music client at 1.2 s per call. The real `PACE` (2 s) and breaker are in
place, with an 8 s pause between requests.

| request | seconds | YT calls during the request | YT Music rows among 20 recs |
|---|---|---|---|
| 1 (cold) | 0.28 | 0 on the request path (1 started by the worker) | 0 |
| 2 | 0.18 | 0 | 7 |
| 3 | 0.88 | 0 (waited ≤ 3 s on the worker's in-flight call for a seed) | 14 |
| 4-6 | 0.17-0.18 | 0 | 20 |

Round 1 on the same bench was 0.29 s cold and 0.17 s warm, so YT Music adds nothing to a warm request. A request
waits only when it can share a call already in flight or when one call suffices, and never longer than 3 s. All 9
YT Music calls of the run were made by the worker, paced.

## Known limits

- **YT Music can fill the page.** In the synthetic bench, YT rows took all 20 places once cached. Their rank-based
  `match` (1.0 at the top) feeds `score += 3·match`, as Last.fm's similar tracks did; the Deezer and mined rows had no
  `match` there. Whether that is too strong can only be judged on real data. The knob is the `match` slope in
  `rows_from_watch`. It may also be exactly what the user wants against the "only artists already in the queue"
  symptom.
- **A cold seed never helps its first request.** Seed plus radio is two calls about 4.5 s apart. Background filling
  takes ~6-7 s per seed, so a 3-seed request is fully warm after ~20 s.
- **Not shared with search.** User search with provider `ytmusic` (`search_providers.ytmusic_search`) shares the
  client but not this pace or breaker. That is pre-existing code, untouched.
- **Old "none" entries refill only when seen.** They are retried as the tracks show up in profiles and candidates; a
  track never seen again keeps its old entry.
- **The first index build is still a wait.** The very first `_ensure_index` makes one request wait ~0.2 s for it,
  but in a thread: the event loop keeps running.

## Not verified

- **The real YouTube Music:**
  - response shapes beyond ytmusicapi 1.12.1's parser (fields read: `videoId`, `title`, `artists`, `album`,
    `thumbnail(s)`, `videoType`, `related.results`);
  - the exact wording of its rate-limit and consent errors (the breaker matches substrings, plus 3 failures in a row
    as a catch-all);
  - real latency.
- **Production data:** seed-match quality on MyZouk (how many seeds resolve under the strict artist+title rule) and
  how the recommendations actually look.
- **Thread-safety of the shared client:** the ytmusicapi client used concurrently by user search and by ytradio's
  thread.

# Round 3 — fixes after the two reviews (`lastfm-nahrada-dodatek-review.md`)

All nine "Must fix" items, all "Tests to add", and all three "Nice to have" items are done. Nothing was committed,
deployed or run against production. The conftest's offline YouTube Music guard is kept and extended: it now also
resets `_hour` and `_bad`.

## Must fix

1. **The YT worker can no longer die for good** (`ytradio._enqueue`, `_drain`).
   - `_enqueue` always calls `_ensure_worker()`, including for a duplicate key or a full queue.
   - When `_drain` stops on a park, a cool-down, the hourly fuse or a cancel, it drops what is left (`_queue` and
     `_queued`) instead of stranding it. Requests queue their misses again. A burst of old work right after a park is
     what the park exists to prevent.
   - Reproduced in a test: queue full → cool-down → cool-down over → the same key and a new key are both fetched.
2. **Strict key for YT rows** (`musicmeta._fkey` / `_full_title`).
   - The key is the whole normalised title. Only bracketed video noise and "(Radio Edit)"-style version markers are
     removed, in brackets or after " - ". It is used for:
     - the YT dedup in `rows_from_watch`;
     - the seed, job and radio keys in ytradio;
     - the cooccur+YT merge in `get_similar_tracks`.
   - `_tkey` (loose, dash-stripping) stays where it was meant: catalogue rows in the cooccur index and tag pages.
   - `_pick_seed` keeps " - " (`_norm_title(..., dash=False)`).
   - Seed versions are dropped by title outside brackets plus artist. A seed "Rihanna - Diamonds (…)" therefore no
     longer drops the same uploader's "Rihanna - Umbrella (…)".
3. **Video noise is stripped from YT titles** (`musicmeta.clean_title`; the regex is `_VIDEO_NOISE`).
   - Stripped: "(Official Music Video)", "[Official Video]", "(Official Audio)", "(Lyric Video)", "(Lyrics)",
     "(Visualizer)", "(HD)", "(4K)" and similar.
   - Kept: remix, live and edit brackets, and "Artist - Title (… Remix)" by another uploader, as is.
   - An owned or queued "Hello" is now excluded when YT returns "Hello (Official Music Video)". The test goes through
     the real `get_playlist_recommendations` exclude path.
4. **Discover tag page bounds** (`musicmeta._tag_rows`, `tag_may_mine`, `_bound_tag_entries`; `discover.py`).
   - The router answers 400 for a tag over 64 characters, and the facade returns `[]` for one.
   - Only known terms may reach Deezer: `_known_terms()` (the tagvec scene vocabulary, Discover presets, Deezer
     genres, the tag-cache vocabulary) plus the `discovery_genres` setting. Everything the tag cloud offers is one of
     these.
   - An unknown tag is answered from the cache only and nothing is queued for it.
   - Entries a tag page created are flagged (`"tag": 1`, written as a replaced dict, never mutated). At most
     `TAG_QUERY_MAX = 40` tag queries and `TAG_ROWS_MAX = 20 000` rows in tag-only playlists are kept; the oldest are
     evicted, together with playlists no remaining query lists.
   - Scene-mining (anchor) entries are never flagged, so never evicted here.
   - The background `tag` job takes the same path and the same bound.
   - The flush runs in a thread.
5. **Index build is single-flight** (`_ensure_index`). The task is stored in `_idx_task` before the first await, and
   every first caller awaits it shielded. Test: 20 concurrent first lookups → 1 build.
6. **Cache flushes are off the event loop** (new `app/services/jsonstore.py`, `AtomicJsonFile`).
   - The module takes a shallow snapshot on the loop (the caches replace their values, never mutate them).
     `json.dumps` and the atomic write (tmp, fsync, `os.replace`) run in a thread under a lock, and an older snapshot
     never overwrites a newer one.
   - `musicmeta.flush` and `ytradio.flush` are now async. `cooccur.flush_async` replaces the sync `_flush` at every
     call site, including the old one in `mine()`.
   - A failed write keeps the module dirty, so the next flush retries.
   - The YT cache has per-kind caps: radio 500, seed 3000, related 1000. The oldest entries are dropped on flush.
7. **Deezer quota errors raise.** `search_providers.deezer_related_artists` and `deezer_artist_top` raise on an
   `error` body (as `deezer_search` already did). Nothing is cached:
   - not `musicmeta._related` / `_top`;
   - not `search_providers._artist_top_cache`.

   Other callers of `deezer_artist_top`:
   - popular-first search: wrapped in try, so it falls back to plain search;
   - the artist page "Popular" block: the client catches the error.
8. **An unreadable YT answer** (a successful call with an unexpected shape) is cached as empty with `bad: 1` for
   `BAD_TTL = 6 h`. It also counts towards the breaker: `_bad` counts unreadable answers in a row, a successful call
   does not reset it, a readable parse does, and `FAIL_LIMIT` of them park the source. This holds for the seed search,
   radio, artist search and artist page.
9. **tagvec TTL** (`tagvec._expired`, `FREE_TTL = 30 d`). Free-source entries ("scene" / "mb" / "deezer", or "none"
   written by the new code) are refreshed after 30 days. The old entry stays until a complete lookup replaces it.
   Last.fm entries ("track" / "artist") never expire.

   Also tightened: the outage cleanup and `_retry_eligible` no longer touch an entry that HAS tags, even without a
   `src`.

## Nice to have (all done)

- **Hourly fuse:** `ytradio.HOURLY_MAX = 300` calls per rolling hour. Beyond it `usable()` is False, without parking
  and without touching playback's cool-down.
- **Comma in one artist's name:**
  - Deezer, MusicBrainz and the scene already tried the whole credit first (`_artist_candidates`).
  - `_pick_seed` now also accepts the whole credit up to the app's " • ", so "Tyler, The Creator" finds its seed.
  - Still split: `primary_artist` inside keys. That is harmless because both sides of a comparison use it.
- **`_resolve_lastfm_tracks` comment:** it was already in the docstring since round 1 (rows with an id or image skip
  the per-row Deezer search). No change was needed.

## Tests

34 new tests: 17 in `tests/test_ytradio.py` and 17 in `tests/test_musicmeta.py`, both in a "Round 3" section.

**Against the round-2 code.** The new tests were run against a snapshot of the round-2 tree (round-2 `app/` and
conftest swapped in, then the round-3 files restored; the restore was checked by md5 of all files): **25 fail, 9
pass**.

The 25 that fail are every test describing changed behaviour:
- the stranded worker;
- one uploader's songs: rows, seeds and merge;
- video noise in titles and in the owned-song exclude;
- unreadable answers: radio and seed;
- flushes off the loop: YT, and the cooccur/MB flush;
- YT per-kind caps;
- a crash mid-write in both modules;
- the hourly fuse;
- the pinned constants (needs `HOURLY_MAX`);
- cleanup keeps a tagged entry;
- the tagvec 30-day refresh;
- single-flight index build;
- tag page: long tag + 400, unknown tag, query cap, rows cap, background job cap;
- Deezer quota not cached;
- comma in the artist name.

The 9 that pass are the requested coverage of existing behaviour (surviving mutations in the review):
- the 24 h lock duration;
- concurrent 403s → one WARNING;
- a Last.fm timeout is not cached even when the free sources are complete (`transient`);
- the `cooccur._gen` bump on search and on playlist fetch;
- track-radio one-source counting (`radio.py:1093`): checked by hand that the mutation `add(src)` raises the YT-only
  score from 5.5 to 7.5 and fails it, then reverted;
- two concurrent `_call`s are never two calls in flight;
- an unresolvable seed costs one search across requests;
- the MB/Deezer queue bound and `_retry_after` backoff;
- a configured genre may be mined.

**Production constants** are pinned by parsing the module source (conftest patches `PACE`):
- `PACE == 2.0`, `REQUEST_BUDGET_S == 3.0`, `REQUEST_MAX_CALLS == 3`;
- `PARK_SECONDS >= 1800`, `FAIL_LIMIT <= 3`, `HOURLY_MAX <= 300`, `RADIO_TTL >= 48 h`;
- `MB_INTERVAL >= 1.0`, `LOCK_SECONDS == 24 h`.

**Suite numbers** (fresh runs on this tree; machine load ~7):
- `python3 -m pytest tests/ -q` → **1187 passed, 14 skipped** (round 2: 1153 / 14).
- `for f in tests/js/*.test.mjs; do node --test "$f"; done` → **515 passed, 0 failed** over 18 files. No JS change
  in round 3.
- `ruff check --select F,E9` on the changed Python files: clean.

## Known limits (round 3)

- **Unknown tags show nothing.** A tag typed by hand that the app does not know shows the cached rows, usually none.
  Adding it to `discovery_genres` makes it minable.
- **Evicted tag-page entries.** A tag-page query that refreshed an entry anchor mining had created flags it, and it
  can then be evicted. Anchor mining re-creates it on its next run, at the cost of one re-mine.
- **The video-noise regex is English-only.** French "(Clip officiel)" and Spanish "(Video Oficial)" are not
  stripped; the key then simply does not match an owned song, as before.
- **A park drops the YT queue.** Work queued before a park is not resumed after it; later requests queue it again.
- **Latency not re-measured.** Every round-3 change is either off the request path or removes loop work: single-flight
  index, flushes in threads.

# Round 4 — after the verification round

Everything in the "Round 4" section of `lastfm-nahrada-dodatek-review.md` is done, including the optional
single-flight for `_tag_rows`. Nothing was committed or deployed, nothing touched production, and no test uses the
network.

## Behaviour

1. **Known-term memo no longer goes stale.**
   - `tagvec._gen` is bumped by every tagvec write: `_fetch_one`, the outage cleanup and `_load`.
   - `musicmeta._known_terms` keys its memo on `(id(cache), len(cache), tagvec._gen, id(genres))`. An in-place refill
     (Last.fm-era retry, the 30-day refresh) therefore rebuilds the set.
   - The tag cloud (`get_top_tags`) now offers only tags a click can open: at most 64 characters and a known term or a
     `discovery_genres` entry (the `tag_may_mine` rule).
   - Test: an in-place refill makes "romanian pop" minable, and every tag `/api/discover/tags` returns passes
     `tag_may_mine` and the length check. A 70-character tag and an 80-character configured genre are left out.
   - Limit: when Last.fm itself answers the cloud (`get_top_tags` via Last.fm), its global tags are passed through
     unfiltered. A click on them is answered by Last.fm too while it works.
2. **Artist pages survive a Deezer quota error again.**
   - New `search_providers._artist_top_or_empty`: any failure becomes `[]` with a warning, as these pages always had.
   - It is used by the `/api/artist/{id}/top` route (`get_artist_top`), artist albums (`deezer_get_artist_albums`),
     the Albums-tab ranking (`deezer_artist_albums_ranked`) and popular-first search.
   - `_deezer_artist_top_cached` still raises, so the failure is never cached. The recommendation paths rely on that.
   - Test through the real router (TestClient):
     - top answers 200 `{"tracks": []}`;
     - albums answer 200 ordered by fans;
     - `_artist_top_cache` stays empty;
     - `_deezer_artist_top_cached` still raises.
3. **Presets cannot drift.** A test reads `ZOUK_PRESETS` from `static/js/discover.js` and checks every preset is in
   `_known_terms()` and in `DISCOVER_PRESETS`.

**Also done:**
- **`_tag_rows` is single-flight per tag** (`_tag_inflight`, awaited shielded). Concurrent clicks, or a page plus the
  background job, mine once.
- **The jsonstore wording is corrected.** `json.dumps` in `to_thread` still holds the GIL, so the loop pauses for the
  serialisation itself (the review measured ~41 ms for a 4.9 MB dict). What the thread removes from the loop is the
  write, the fsync and the rename. The module docstring now says so. This corrects round 3's "never `json.dumps` on
  the loop" claim, which was not true for the GIL.

## Tests

16 new test cases plus 3 strengthened tests. Totals: **1203 passed, 14 skipped** (round 3: 1187 / 14).

**Strengthened tests:**
- `test_concurrent_403s_log_one_warning`: the Last.fm fake can now yield (`concurrent = True`, only in this test,
  because the reco tests count sequential calls). The test also asserts all 10 calls really reached Last.fm before
  the lock.
- The 30-day refresh test: Last.fm entries carrying `"v"` ("track" / "artist") never expire, and a new-code "none"
  does.
- The pinned constants now include `tagvec.FREE_TTL == 30 d`.

**New tests:**
- jsonstore: an older seq never overwrites a newer one; the snapshot is taken on the loop (a change made while
  `dumps` runs is not written); writes go one at a time (two threads behind a barrier); a crash at `os.replace`
  leaves the old file with no temp file, and a failed write is not counted as written.
- Hourly fuse at the production value: blocks at 300 (`Unavailable`), never parks, leaves playback's cool-down alone,
  prunes old stamps and recovers after the hour.
- The YouTube queue is bounded, duplicates included.
- `_pick_seed` keeps distinct "X - Y" titles.
- An unreadable related-artists answer is cached; two cases, the search and the artist page.
- A readable answer resets the unreadable count.
- The breaker warns once per park and again for a new park.
- An unknown tag queues no background job, while a known one does.
- Concurrent mining of one tag is one run.

**Mutants (all killed).** 21 mutants were run in an isolated copy of the tree (`scratchpad/mut`, the working tree
untouched), each against the tests meant to kill it:
- `was_locked = False`;
- jsonstore: seq-skip off, no snapshot copy, no lock, `_written` not set, a direct write instead of tmp + rename;
- hourly fuse: never prunes, parks;
- unbounded YT queue;
- `_pick_seed` with dash stripping;
- an unreadable related answer not cached;
- no `_readable()` reset;
- `_park` always warns;
- an unknown tag queued;
- Last.fm entries with `"v"` expire;
- `FREE_TTL` changed;
- the stale memo key;
- long tags in the cloud;
- artist top raising;
- albums raising;
- no tag single-flight.

The single-flight test first survived its mutant because the fake Deezer never yielded. It now yields like a real
request, and kills it.

**Against the round-3 code.** The 3 behaviour tests fail there: the stale memo + cloud invariant, the artist pages,
and tag single-flight. The other new tests are guards on behaviour that was already right, and pass on round 3 as
intended.

**Suites:**
- `python3 -m pytest tests/ -q` → **1203 passed, 14 skipped** (machine load ~10).
- `for f in tests/js/*.test.mjs; do node --test "$f"; done` → **515 passed, 0 failed** (18 files). No JS change in
  round 4.
- `ruff check --select F,E9` on the changed files: clean (`search_providers.py:692` F841 `artist_image` is
  pre-existing in HEAD).

stop

# Round 5 — the YT-only share (lead, after the production measurement)

On production (first 40 tracks of MyZouk, claude_test) YouTube Music supplied 15 of 20 recommendations once its
cache was warm. Its rank-based `match` outscored every other arm.

- `_diversify(scored, limit, share_ids, share)`: rows only YT Music found (`sources == {"ytmusic"}`) take at most
  `int(limit * RECO_YT_SHARE)` places (default 0.4) while other rows last; the rest are deferred, never dropped,
  so the page is not shorter (Autoplay). `_interleave_share` spreads them so no prefix holds more than the share.
  Playlist recommendations only; track radio is not capped.
- `RECO_YT_SHARE` is parsed defensively (bad, nan, inf → 0.4; clamped to 0..1). A YT row looked up through Deezer
  keeps `via`, so it stays one capped source.
- Tests: 12 new in `tests/test_ytradio.py`. 11 mutants (no cap, deferred dropped/moved to the front, no interleave,
  off-by-one in the interleave, mixed rows capped, per-artist check removed, floor of 1, `via` not carried, no clamp,
  cap on track radio) all killed. One gap was older than this change: nothing pinned the per-artist cap in the main
  loop of `_diversify`; `test_diversify_caps_tracks_per_artist` now does. Full suite 1221 passed / 14 skipped.
- Production after the deploy: 6 of 20 rows are YT-only, spread through the page. Most of the remaining rows that
  YT Music also found are corroborated by playlist co-occurrence (two sources), so they are not capped: the
  playlist itself is largely pop danced as zouk. `live_library.mjs` 30/0 (was 28/2 on the Discover checks).
