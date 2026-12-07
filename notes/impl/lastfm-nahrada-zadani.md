# Replace Last.fm (Pro-only since 2026-12-01) with free sources — brief

## Facts (measured 2026-12-07 from the production container)

- Last.fm answers EVERY read method for our key with HTTP 403
  `{"message":"Pro Required - The owner of this API key must have an active Pro subscription…","error":33}`
  (17/17 methods tried: artist.getSimilar/getTopTags/getTopTracks/getInfo/search, track.getSimilar/getTopTags/getInfo/search,
  tag.getTopTracks/getTopAlbums/getTopArtists/getTopTags/getInfo, chart/geo.getTopTracks, album.getInfo).
  Public reports (GitHub issues of other apps) confirm a platform change on 2026-12-01. The user will NOT pay.
  Keep Last.fm code usable if the key ever works again (Pro), but nothing may depend on it.
- Free sources that answer from the container:
  - **Deezer** (already wrapped in `app/services/search_providers.py`, rate limiter `_deezer_limit`, ~50 req/5 s/IP):
    `deezer_related_artists` (defined, never called), `deezer_artist_top`, `deezer_artist_radio`, `deezer_genres`,
    `deezer_genre_chart`, album `genres`. No track radio / track related (`/track/{id}/radio` → error 600).
  - **Deezer playlist mining** (`app/services/cooccur.py`: `derive_queries`, `_search_playlists`, `_playlist_tracks`,
    `mine`; cache `/app/data/cooccur.json`, 784 keys, 34 639 tracks). Keyword playlists exist for every niche tag:
    kizomba, semba, ghetto zouk, urban kiz, tarraxinha, brazilian zouk (e.g. "Brazilian Zouk" 389 tracks).
  - **MusicBrainz** (`https://musicbrainz.org/ws/2/…?fmt=json`, 1 req/s per IP, needs a User-Agent; use a GENERIC one,
    e.g. `MusicSeeker/1.0 (self-hosted music app)` — never the user's name/e-mail). Search results carry `tags`.
  - ListenBrainz tag radio / similar recordings: tried, poor for this library (zouk → a US indie band; ghetto zouk,
    tarraxinha, brazilian zouk → 0; similar-recordings → []). Do NOT use.
- Measured on the user's playlist MyZouk (176 tracks, 127 artist strings, sample of 59 tracks):
  - Deezer related artists found for 97/127 artist strings — the misses are joined names: the app joins artists with
    **" • "** ("Vescan • Mahia Beldo", "Major Lazer • Jake Gosling • Mr Eazi • RAYE"). Split on " • ", ", ", " & ",
    " feat. ", " ft. ", " x " and use the primary artist (fall back to the others).
  - Tags: Last.fm cache had tags for 27/59 (mostly generic ARTIST tags; the cooccur docstring already says Last.fm had no
    track tags for this scene), MusicBrainz for 15/59 (recording tags 2/59), Deezer album genre 19/59.
    MusicBrainz picks the WRONG artist for short names ("Well" → metalcore, "Spike" → jazz): accept an artist only on an
    exact normalized name match (NFC, casefold, trimmed) with search score 100.
  - Scene tags from the existing cooccur cache (which mined-playlist QUERY a track's playlists came from): 37/176 MyZouk
    tracks, e.g. "Gypsy" → brazilian zouk ×4. Some queries are noise ("richard", from tokenizing a name) — only queries
    that are known scene/genre terms may become tags (tagvec's `_TAG_CONCEPTS`/`_CONCEPTS`, the Discover presets, Deezer
    genre names, or tags already present in the tag cache).
- Production flags (compose only, not in the repo): `RECO_TAG_VECTORS=1`, `RECO_COOCCUR=1`.
- `tag_vectors.json`: 10 032 entries (artist 7657, track 946, none 1429). **372 "none" entries were written since
  2026-12-01** (ts ≥ 2026-12-01 00:00 UTC) — written because `get_*_top_tags` swallow the 403 and return [] → "no tags"
  is cached forever. They must be dropped so they get re-filled from the new sources. Keep every Last.fm-derived entry.

## Where Last.fm is used (all call sites)

`app/services/radio.py` 135-162 (`get_radio_tracks` lastfm/combined modes), 398-412 (`_build_profile` artist tags),
969-1000 (`get_track_radio` similar + tag arms), 1115-1127 + 1393-1433 + 1463 (candidate artist tags for vibe / legacy
overlap scoring), 1294-1297 (arm C tag tracks), 1303-1308 (arm D similar artists → top tracks);
`app/services/tagvec.py` 216-246 (`_fetch_one`) and 265 (`prefetch` no-ops without a key);
`app/routers/discover.py` 13-71 (tag cloud + tag pages; today **500** on the 403 — no try);
`static/js/discover.js` (presets comment says "Last.fm tags").

## What to build

1. **One provider facade**, e.g. `app/services/musicmeta.py`, exposing the SAME functions and return shapes as
   `lastfm.py` (`get_top_tags`, `get_tag_tracks`, `get_tag_albums`, `get_tag_artists`, `get_similar_tracks`,
   `get_similar_artists`, `get_artist_top_tracks`, `get_artist_top_tags`, `get_track_top_tags`) plus `available()`.
   Every call site above switches from `lastfm.X` / `lastfm.LASTFM_API_KEY` to the facade. Order per call: Last.fm when
   a key is set AND Last.fm is not locked; otherwise (or when Last.fm returns nothing because it failed) the free source.
   - **Last.fm lock (circuit breaker):** error 33 / "Pro Required" / HTTP 401/403 marks Last.fm locked for 24 h,
     logged ONCE at WARNING (`musicseeker` logger), no further Last.fm calls meanwhile. A transient error (timeout, 5xx)
     does not lock. Distinguish "Last.fm answered: no data" from "Last.fm failed" — `get_*_top_tags` must stop
     swallowing errors silently at the facade level (the facade needs to know it failed).
   - `get_similar_artists(artist)` → Deezer related artists of the primary artist (split names, see above),
     `match` synthesized from rank (1.0 for the first, decreasing, ≥ 0.2), cached.
   - `get_artist_top_tracks(artist)` → Deezer artist top (existing cached helper).
   - `get_similar_tracks(track, artist)` → tracks that share mined playlists with the seed in the cooccur cache
     (offline, no network on the request path): index track→playlists lazily, rebuild when the cache changes;
     `match` = shared-playlist count normalized to 0..1. Empty when the seed is in no cached playlist (callers already
     fall back to similar artists).
   - `get_artist_top_tags` / `get_track_top_tags` → merged, de-duplicated, counts on a 0..100 scale like Last.fm:
     (a) scene tags from cooccur (above, filtered to known terms), (b) MusicBrainz artist tags (+genres) with the strict
     name rule, (c) Deezer album genre of the track (low weight; `get_track_top_tags` only). MusicBrainz results cached
     PERSISTENTLY in the data dir (atomic write, like tagvec) incl. negative results with a TTL (e.g. 30 days), one global
     1.1 s rate limiter, at most 1 in flight. **A request must never wait on MusicBrainz**: on the request path use only
     what is cached, and fill misses in a background task (bounded queue, like `_warm_in_background`).
   - `get_tag_tracks(tag, limit, page)` → cooccur playlist mining for that tag (network allowed here — Discover is a user
     action — but bounded: cooccur's own caching and semaphore; Deezer quota errors must not become 500), ranked by
     `co_count`, paged. `get_tag_artists` / `get_tag_albums` aggregate the same mined tracks by artist / album (with
     Deezer images where the mined rows carry them). `get_top_tags` (tag cloud) → the user's world: most frequent tags
     in the tag cache + scene queries in the cooccur cache (filtered to known terms) + `discovery_genres` setting,
     returned as `[{name, count}]`.
2. **tagvec**: `_fetch_one` uses the facade; a FAILED lookup is not cached as "none" (only a lookup where the sources
   answered and had nothing); `prefetch` must not no-op just because there is no Last.fm key; entries carry their source
   (`src` e.g. "track", "artist", "scene", "mb", "deezer") — keep the existing values working. One-time cleanup: drop
   `src == "none"` entries with `ts` ≥ 2026-12-01 00:00 UTC on load (idempotent; log how many).
3. **Discover router**: never 500 on a provider failure — empty results with 200 (or a clear 503 with a message) and the
   client shows its empty state. Drop the "Last.fm API key not configured" 503 gate (no key needed any more).
   Fix the misleading comment in `discover.js` about Last.fm presets; keep the presets.
4. **Radio / recommendations**: keep arm structure and scoring; gates become `musicmeta.available()` (true without any
   key). The `recommendation_source` setting values `lastfm`/`combined`/`deezer` keep working (lastfm mode = the facade).
   Do not make the request slower: measure `POST /api/player/recommendations` latency before/after with fakes or locally
   and report it.

## Constraints

- No new dependencies. Python 3.11. Per-request Deezer calls must go through the existing limiter/semaphores.
- Never print or commit secrets. Do not touch production, docker-compose files on the server, or user data.
- Do not edit `static/index.html` (generated) or `CLAUDE.md`. Do not commit.
- Memory: production container has a 2 GiB limit — no loading the 12 MB cooccur cache more than once, no unbounded indexes.
- Tests (pytest, no network — fake Deezer/MusicBrainz/Last.fm at the httpx level or by monkeypatching the wrappers):
  the lock (403 error 33 locks, timeout does not, one WARNING), each facade function's fallback and shapes, name
  splitting on " • ", MusicBrainz strict match (short-name wrong artist rejected), MB never awaited on the request path,
  persistent MB cache incl. negative TTL, tagvec not caching failures + the one-time cleanup, scene-tag noise filter,
  Discover endpoints 200 with fallback data and no 500 when every source fails, a recommendations smoke test showing
  arms C and D produce candidates without Last.fm. Each new test must FAIL on the code before the change where it
  describes changed behaviour. Run `python3 -m pytest tests/ -q` (baseline 1090 passed / 14 skipped) and report numbers.

## Deliverable

Code + tests in the working tree, a short report `notes/impl/lastfm-nahrada-vysledek.md`: what changed per point (file:line),
test numbers, latency numbers, known limits, what is NOT verified. End with "stop".

---

# Round 2 — YouTube Music as a recommendation source (+ two follow-ups)

The user asked for more sources than Deezer. Probed 2026-12-07 from the production container with the bundled
`ytmusicapi` (no key, no account): `search(q, filter="songs")` → `get_watch_playlist(videoId, radio=True, limit=25)`
returns 50 "radio" tracks in 1.0–1.7 s and fits the scene, e.g.
"Massimo Scalici – I Don't Wanna Know" → Malcom Beatz "Mario - Let Me Love You (Kizomba RMX)", Gama, Dj Kayel
"The Weeknd - Earned it [THE Kizomba Remix…]", Ne-Yo, Yudi Fox, M&N Pro, "Zouk Music – Shape Of My Heart - … Remix";
"Kizomba Brasil – 1 Minuto" → Chelsy Shantel, Charbel, Zé Ngola, Grace Evora; "Carla's Dreams – Secrete" → The Motans,
Irina Rimes, Inna, Roxen. `get_artist(browseId)["related"]["results"]` gives similar artists; the watch playlist's
`related` browse id → `get_song_related` ("You might also like", "Similar artists").

## Build

1. **YouTube Music in the facade** (`musicmeta`): `get_similar_tracks` uses YT Music radio of the seed (match from rank),
   merged with the cooccur neighbours (a track found by both ranks higher); `get_similar_artists` merges YT Music related
   artists with Deezer related. Reuse the lazy client in `search_providers.py` (~66-77, `asyncio.to_thread`).
2. **A new recall arm** in `get_playlist_recommendations` and `get_track_radio`: "ytmusic" — YT Music radio of up to
   3 seeds (the same seeds the other arms use). It counts as a source in `_score_one` like the others. Also usable for
   `GET /api/radio` combined mode (seed track radio) — interleave like the Deezer half.
3. **YouTube protection — mandatory.** YouTube already rate-limited this server twice (see CLAUDE.md "A track nobody
   owns plays from YouTube"); playback of un-downloaded tracks depends on it, recommendations must never cost playback.
   - Never call YT Music while `player.youtube_rate_limited()` is true.
   - Its own breaker: an answer that looks like rate limiting / bot check (HTTP 429, "Sign in to confirm", consent
     redirect, repeated exceptions) parks the YT Music source for ≥ 30 min, logged once at WARNING. It must NOT park
     playback (do not call into the playback cool-down).
   - Persistent cache of radio/related answers in the data dir (≥ 48 h, atomic writes; the seed resolution
     name+artist→videoId cached too), a global pace (≥ 2 s between calls, one in flight), at most 3 YT Music calls per
     recommendation request, and **the request path never waits on YT Music longer than ~3 s total** — on a miss it may
     wait for ONE seed within that budget, the rest fill in the background (bounded queue) for the next request.
   - YT Music titles are video-ish ("Mario - Let Me Love You (Kizomba RMX)" uploaded by "Malcom Beatz"): keep
     `artists[0].name` as artist and the title as name; drop rows with no videoId, podcasts/episodes, and duplicates by
     normalized name+artist. Keep the videoId on the row (`yt_video_id` or similar) only if the player can use it
     without changing playback code — otherwise drop it.
4. **Follow-ups from round 1:**
   - Pre-2026-12-01 `src == "none"` entries in `tag_vectors.json` (≈1057) are "Last.fm had nothing", not "nothing
     exists". Let the new sources fill them: re-try a "none" entry with the new providers once (mark the attempt so it is
     not retried every request, e.g. a `v`/`tried` field), in the background, bounded.
   - Building the cooccur index must not block the event loop (~0.2 s measured): build it in a thread
     (`asyncio.to_thread`) or incrementally; the request path uses the previous index until the new one is ready.

## Tests (no network; fake the YTMusic client)

YT Music arm produces candidates; breaker parks on 429/bot answer and logs once; no call while
`youtube_rate_limited()`; at most 3 calls per request; request path honours the ~3 s budget with a slow fake; cache hit
makes no call; title/row normalisation; "none" re-try happens once and fills tags; index build off the loop. New tests
must fail on the round-1 code where they describe changed behaviour. Full pytest + JS per file, report numbers.
Append round-2 results to `notes/impl/lastfm-nahrada-vysledek.md`, end with "stop".
