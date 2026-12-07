# Addendum after review (round 3) — Last.fm replacement + YouTube Music

Two independent reviews of the frozen tree (fingerprint in scratchpad `review/otisk.txt`, matched at start and end of
both): a code/brief lane with ~90 mutations and an adversarial lane without the brief. Both: CHANGES NEEDED. Playback
protection from YouTube holds (verified by both). Fix everything below in ONE round; this addendum wins over the brief.

## Must fix

1. **YT background worker can die for good** (adv F1, code #3) — `ytradio.py:398-405, 418-433`: `_drain` exits while
   parked / cool-down and leaves jobs + keys queued; `_enqueue` returns early (queue full, key already queued) BEFORE
   `_ensure_worker()`. Reproduced: queue 100, cool-down, end, 20 new misses → 0 calls forever. Fix: always ensure the
   worker; `_drain` waits out a park/cool-down (sleep until it ends, bounded) or clears `_queue`/`_queued` when it exits.
   Test: park → end → same key re-enqueued and new keys both get fetched.
2. **YT title key collapses distinct rows** (code #1) — `musicmeta._norm_title` (`_TITLE_DASH` strips after " - ") used
   by `_tkey` in `ytradio.rows_from_watch` and `_merge_ranked`: three "DJ Kayel" uploads "Rihanna - Diamonds (Kizomba
   Remix)", "… - Umbrella …", "… - Hotline Bling …" became two rows. Use the full normalised title for YT dedup/merge keys;
   keep dash-stripping only where it was meant ("(Radio Edit)"-style suffixes). Test with two distinct "X - Y" titles by
   one uploader.
3. **YT music-video titles vs owned tracks** (adv F7) — rows keep "Hello (Official Music Video)"; `radio._norm_key` does
   not strip it, so songs already in the queue/library come back as recommendations, and playing one may fetch an owned
   song from YouTube (the volume CLAUDE.md warns about). Normalise YT titles when building rows: strip "(Official
   Video/Music Video/Audio/Lyric(s) Video/Visualizer/HD/4K)" and similar bracketed video noise; when the uploader is not
   the performer and the title is "Artist - Title (…remix…)", keep it as is (it IS a different recording). Test: an
   owned/queued "Hello" is excluded when YT returns "Hello (Official Music Video)".
4. **Discover tag page: unbounded network + cache growth** (adv F2) — `musicmeta.py:851-886`, `discover.py:53`: any
   string mines Deezer (≈31 calls per tag, ~2 900 rows kept forever in `cooccur._cache`, sync `_flush` on the loop).
   Fix: cap tag length (e.g. 64 chars, 400 otherwise or empty 200); only known terms (`_known_terms()` incl. Discover
   presets and `discovery_genres`) may reach the network path — unknown tags answer from cache only (empty if none);
   bound the non-anchor tag entries in the cooccur cache (count or rows, evict oldest); flush in a thread. Same bound
   for background "tag" jobs.
5. **Concurrent first requests each build the index** (adv F3) — `musicmeta.py:262-271`: store the build as
   `_idx_task` and await it shielded; 20 concurrent first lookups → 1 build. Test.
6. **Synchronous cache flushes on the event loop** (adv F5, code #5) — `musicmeta.flush`, `ytradio.flush`,
   `cooccur._flush` (new call sites): serialise in the loop (snapshot) but write in a thread, or write in a thread with a
   lock; never json.dumps a multi-MB cache on the loop per fill. Bound `seed:` and `related:` entries in the YT cache
   too (not only `radio:`).
7. **Deezer quota errors cached as empty** (code #4) — `search_providers.deezer_related_artists` / `deezer_artist_top`
   (and the cached helper) ignore an `error` body; `_fetch_related` / `_fetch_top` then cache `[]` for 6 h. Raise (or
   return a failure marker) on an `error` body; do not cache failures. Test.
8. **YT parse failure after a successful call** (adv F4) — `ytradio.py:248-262, 276-300`: cache an empty result for the
   short negative TTL and count it towards the breaker, so an odd shape does not re-call YouTube every request.
9. **tagvec entries never expire** (adv F6) — new-source entries ("scene"/"mb"/"deezer" or "none" from them) get a TTL
   (e.g. 30 days) so a track that later appears in mined playlists gets its scene tags. Last.fm-derived entries stay.

## Tests to add (surviving mutations that are real holes, code lane #2/#6a)

Lock duration (24 h), concurrent 403s → one WARNING, atomic writes (both modules: a crash mid-write leaves the old file),
MB queue bound + `_retry_after` backoff, YT radio cap + seed/related caps, YT negative seed cache (unresolvable seed
costs one search, not one per request), `transient` completeness (timeout not cached), cleanup keeps a tagged
post-cutoff entry, `cooccur._gen` bump on playlist fetch, track-radio one-source counting (`radio.py:1093`), YT calls
serialised (two concurrent callers → never two in flight), production constants pinned by one test
(`PACE=2.0`, `REQUEST_BUDGET_S=3.0`, `REQUEST_MAX_CALLS=3`, `MB_INTERVAL≥1.0`, `PARK_SECONDS≥1800`) since conftest
patches them.

## Nice to have (do if cheap, else list as limits)

- Comma split breaks "Tyler, The Creator", "Earth, Wind & Fire": try the whole credit first when it matches a known
  artist (Deezer search exact), split only otherwise.
- An hourly cap on YT Music calls (e.g. 300/h) as a last fuse.
- `_resolve_lastfm_tracks` pass-through: comment why rows with an image skip the Deezer id lookup.

Deliver: fixes + tests, full pytest and JS per-file numbers, appended "Round 3" section in
`notes/impl/lastfm-nahrada-vysledek.md`, end with "stop".

---

# Round 4 — after the verification round (short, one round, then deploy)

Verification of round 3 (fingerprint otisk2, matched): fixes present, 1187/14, JS 515/0. Remaining:

## Behaviour (must fix)
1. **Stale `_known_terms` memo** (`musicmeta.py:223-246`, keyed by `len(tagvec._cache)` + `id(genres)`): an in-place
   refill (retry / 30-day TTL refresh) does not change the length, so a tag shown in the tag CLOUD can be unminable →
   click shows an empty page (reproduced: "romanian pop"). Key the memo on a generation counter bumped by every tagvec
   write (or rebuild on a short TTL). Also: never offer a tag > 64 chars in the cloud (it would 400). Invariant + test:
   every tag returned by `/api/discover/tags` passes `tag_may_mine` and the length check.
2. **Artist albums 500 during a Deezer quota error** (`search_providers.py:329` `deezer_get_artist_albums`, and
   `/api/artist/{id}/top`): the round-3 "raise on error body" now propagates to these callers. Keep the raise for the
   cached recommendation paths (so failures are not cached) but restore the previous user-facing behaviour for these
   routes (albums unranked / empty top list with 200) — catch at the caller or use a non-raising variant. Test both.
3. Presets: add a test that reads `ZOUK_PRESETS` from `static/js/discover.js` and checks the Python known-term set
   contains every one (so the two lists cannot drift).

## Tests that do not guard what they claim (fix the tests)
4. `test_concurrent_403s_log_one_warning`: the fake never yields → not concurrent. Add `await asyncio.sleep(0)` (or a
   real gate) so the `was_locked` mutant dies.
5. jsonstore race guards untested: seq-skip (older snapshot must not overwrite newer), snapshot copy (`dict(data)`),
   the lock, the written flag; `os.replace` step of atomicity (crash injected at replace leaves the old file).
6. Hourly fuse: never prunes / parks mutants survive — test that it blocks after 300 calls in an hour, recovers after the
   hour, and never parks (and never touches playback cool-down).
7. Cheap ones in the same pass: YT queue bound; `_pick_seed` keeps distinct "X - Y" titles; related-artists parse
   failure cached; unreadable counter resets on success; YT breaker warns once across two parks; unknown tag queues no
   background job; Last.fm entries with `"v"` never expire; `FREE_TTL` pinned with the other production constants.
   Note in the report (no code change needed): json.dumps in `to_thread` still holds the GIL (measured ~41 ms stall on a
   4.9 MB dict) — correct the docstring/report wording; consider single-flight for `_tag_rows` if trivial.

Deliver: full pytest + JS per file, "Round 4" section in notes/impl/lastfm-nahrada-vysledek.md, "stop".
