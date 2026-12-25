"""Radio module: fetch similar tracks from Deezer, Last.fm, Spotify, or combined."""

import asyncio
import logging
import math
import os
import random

from app.services import bpm as bpm_service
from app.services import cooccur
from app.services import musicmeta
from app.services import library
from app.services import search_providers
from app.services import spotify
from app.services import tagvec
from app.services import ytradio
from app.services import settings as app_settings

logger = logging.getLogger(__name__)

# ── Track-level tag-vector scoring (see app/services/tagvec.py) ──────
# Replaces the artist-level integer tag overlap with IDF-weighted cosine
# similarity over per-TRACK tags. Off by default until the eval harness
# (test_reco_eval.py) shows it beats the artist-overlap baseline on recall.
TAGVEC_ENABLED = os.environ.get("RECO_TAG_VECTORS", "0") == "1"
# Cosine is 0..1; the artist-overlap term it replaces contributed roughly
# 1.5-4.5 in practice (1.5 per shared tag), so this keeps the term's influence
# on the same scale as the other signals.
TAGVEC_WEIGHT = 6.0
# Tag vectors cost one Last.fm call per uncached track, so a request fetches
# only the most promising candidates and warms the rest in the background.
TAGVEC_CANDIDATE_BUDGET = 40
# Tracks sampled from the queue/playlist to build the profile centroid.
TAGVEC_PROFILE_BUDGET = 30

# ── Playlist co-occurrence recall (see app/services/cooccur.py) ──────
# The other arms together yield a pool of ~80 candidates per request, ~3% of
# which belong to the playlist the seeds came from. Mining public playlists for
# the same scene measured 13-17% recall on the same ground truth. Flagged so
# test_reco_eval.py can A/B it.
COOCCUR_ENABLED = os.environ.get("RECO_COOCCUR", "0") == "1"
# co_count is a small integer (a track in 5 of 30 mined playlists is strong
# evidence), so it is scored on a log scale to keep one very popular track from
# dominating a whole page of results.
# Tuned on the eval harness with a frozen candidate pool (test_reco_eval.py):
# 0.3 and 0.6 tie at 12 hits@50 against a baseline of 8, and everything from 1.0
# up is worse. co_count largely tracks how popular a track is WITHIN the scene,
# so a high weight fills the page with the scene's greatest hits instead of
# tracks that fit the specific playlist — 0.3 is the low end of the plateau.
COOCCUR_WEIGHT = 0.3
COOCCUR_LIMIT = 400

# Max candidates kept per artist in the final diversify pass. Was hardcoded to 2;
# hoisted because it interacts with pool size — with a large pool, capping at 2
# discards genuine playlist members in favour of higher-scored tracks by the same
# artist. Measured hits@20 by cap: 2->7, 3->8, 4->9, 6->10. 6 scored best but
# lets one artist take 12% of a 50-track page; 4 takes most of the gain while
# keeping the output varied, which the recall metric cannot see.
DIVERSIFY_MAX_PER_ARTIST = 4
# Share of a playlist-recommendation page that tracks found ONLY by YouTube Music
# may take. Its radio carries a rank-based match, which no other live arm has, so
# uncapped it filled 15 of 20 places on MyZouk (2026-12-07) and pushed out the
# playlist co-occurrence arm — the one that measured best for this scene.
# Track radio ("More like this") is not capped: there one seed's radio is the point.
def _share_from_env(raw: str | None, default: float = 0.4) -> float:
    try:
        v = float(raw) if raw is not None else default
    except ValueError:
        return default
    return min(1.0, max(0.0, v)) if math.isfinite(v) else default


YT_ONLY_SHARE = _share_from_env(os.environ.get("RECO_YT_SHARE"))
# How many distinct candidate artists a mood request may fetch Last.fm tags for
# on the request path (bounded by _lastfm_sem=5 → ~5 batches). The chip must
# feel like a filter, not like starting a radio.
VIBE_ARTIST_TAG_BUDGET = 25


def _dedup(tracks: list[dict]) -> list[dict]:
    """Deduplicate tracks by normalized (name, artist)."""
    seen = set()
    result = []
    for t in tracks:
        key = (t.get("name", "").lower().strip(), t.get("artist", "").lower().strip())
        if key not in seen and key[0]:
            seen.add(key)
            result.append(t)
    return result


async def _resolve_lastfm_tracks(tracks: list[dict], provider: str, fallback: str) -> list[dict]:
    """Resolve Last.fm tracks via Deezer search to get cover art and IDs.

    Rows that already carry an id (Deezer top tracks) or art (mined playlist
    rows, as the co-occurrence arm returns them) are passed through: a search
    per row would only spend the shared Deezer budget on what is already known.
    """
    sem = asyncio.Semaphore(5)

    async def resolve_one(t: dict) -> dict | None:
        if t.get("id") or t.get("image"):
            return t
        async with sem:
            try:
                result = await search_providers.resolve(
                    t["name"], t["artist"], "track", provider=provider, fallback=fallback
                )
                # A YT Music row stays one source (and capped) after a lookup.
                if result and t.get("via") and not result.get("via"):
                    result = {**result, "via": t["via"]}
                return result
            except Exception:
                return None

    results = await asyncio.gather(*[resolve_one(t) for t in tracks])
    return [r for r in results if r]


@ytradio.with_budget
async def get_radio_tracks(
    source: str,
    track_name: str = "",
    artist_name: str = "",
    artist_id: str = "",
    limit: int = 25,
    allow_network: bool = True,
) -> list[dict]:
    """Get radio tracks based on source preference.

    source: 'deezer', 'lastfm', or 'combined' ('lastfm' = the musicmeta facade:
    Last.fm when it answers, free sources otherwise).
    allow_network=False keeps the facade's similar-artist fallback on cached
    Deezer answers (misses are filled in the background) — the recommendation
    path passes it so it adds no Deezer calls per seed.
    """
    if source == "deezer":
        return await _get_deezer_radio(artist_id, artist_name, limit)
    elif source == "lastfm":
        return await _get_lastfm_radio(track_name, artist_name, limit, allow_network)
    else:  # combined
        return await _get_combined_radio(track_name, artist_name, artist_id, limit,
                                         allow_network)


async def _get_deezer_radio(artist_id: str, artist_name: str, limit: int) -> list[dict]:
    """Get radio from Deezer artist radio endpoint."""
    if not artist_id and artist_name:
        # Resolve artist name to Deezer ID
        results = await search_providers.deezer_search(artist_name, "artist", 1)
        if results:
            artist_id = results[0].get("id", "")
    if not artist_id:
        return []
    try:
        tracks = await search_providers.deezer_artist_radio(artist_id)
        return tracks[:limit]
    except Exception as e:
        logger.warning(f"Deezer radio failed: {e}")
        return []


async def _get_lastfm_radio(track_name: str, artist_name: str, limit: int,
                            allow_network: bool = True) -> list[dict]:
    """Get radio from similar tracks (musicmeta facade)."""
    if not track_name or not artist_name:
        return []
    if not musicmeta.available():
        return []
    try:
        similar = await musicmeta.get_similar_tracks(track_name, artist_name, limit)
        if not similar:
            # Fallback: get top tracks from similar artists
            sim_artists = await musicmeta.get_similar_artists(
                artist_name, 5, allow_network=allow_network)
            tops = await asyncio.gather(*[
                musicmeta.get_artist_top_tracks(sa["name"], 5, artist_id=sa.get("id") or "",
                                                allow_network=allow_network)
                for sa in sim_artists
            ], return_exceptions=True)
            for top in tops:
                if isinstance(top, list):
                    similar.extend(top)
            similar = similar[:limit]
        # Resolve through configured search provider for cover art
        provider = app_settings._settings.get("search_provider", "deezer")
        fallback = app_settings._settings.get("search_fallback", "")
        resolved = await _resolve_lastfm_tracks(similar, provider, fallback)
        return resolved[:limit]
    except Exception as e:
        logger.warning(f"Last.fm radio failed: {e}")
        return []


async def _get_ytmusic_radio(track_name: str, artist_name: str, limit: int) -> list[dict]:
    """YouTube Music radio of the seed track — through ytradio's guards (cache,
    the request's budget, never during a YouTube cool-down)."""
    if not track_name or not artist_name:
        return []
    return (await ytradio.radio_for(track_name, artist_name))[:limit]


async def _get_combined_radio(
    track_name: str, artist_name: str, artist_id: str, limit: int,
    allow_network: bool = True,
) -> list[dict]:
    """Combined radio: mix Deezer + similar-track (musicmeta) + YouTube Music."""
    tasks = []
    tasks.append(_get_deezer_radio(artist_id, artist_name, limit))
    if track_name and artist_name and musicmeta.available():
        tasks.append(_get_lastfm_radio(track_name, artist_name, limit, allow_network))
    if track_name and artist_name:
        tasks.append(_get_ytmusic_radio(track_name, artist_name, limit))

    results = await asyncio.gather(*tasks, return_exceptions=True)

    # Interleave: alternate between sources for variety
    lists = [r for r in results if isinstance(r, list)]
    interleaved = []
    for i in range(max((len(r) for r in lists), default=0)):
        for r in lists:
            if i < len(r):
                interleaved.append(r[i])
    return _dedup(interleaved)[:limit]


def _norm_artist(a: str) -> str:
    return (a or "").split(",")[0].split("&")[0].split(" feat")[0].split(" Feat")[0].split(" ft.")[0].strip().lower()


_NAME_SUFFIX_RE = None  # lazy compile


def _norm_name(n: str) -> str:
    """Aggressive name normalization: strip remaster/live/feat/version suffixes,
    parenthesized/bracketed clauses, and collapse whitespace/punctuation."""
    global _NAME_SUFFIX_RE
    import re
    if _NAME_SUFFIX_RE is None:
        _NAME_SUFFIX_RE = re.compile(
            r"\s*[\(\[][^\)\]]*(remaster(ed)?|live|version|edit|mix|mono|stereo|deluxe|remix|acoustic|demo|bonus|feat\.?|with\s+|featuring)[^\)\]]*[\)\]]"
            r"|\s*-\s*(remaster(ed)?|live|version|edit|mix|mono|stereo|deluxe|remix|acoustic|demo|bonus).*$",
            re.IGNORECASE,
        )
    s = (n or "").strip()
    # Strip suffixes iteratively (handles "Song (Live) (Remastered 2009)")
    prev = None
    while prev != s:
        prev = s
        s = _NAME_SUFFIX_RE.sub("", s).strip()
    # Collapse non-alphanumeric to single space, lower
    s = re.sub(r"[^\w\s]+", " ", s).strip().lower()
    s = re.sub(r"\s+", " ", s)
    return s


def _norm_key(t: dict) -> tuple[str, str]:
    return (_norm_name(t.get("name") or ""), _norm_artist(t.get("artist") or ""))


def _hash_playlist(tracks: list[dict]) -> str:
    import hashlib
    h = hashlib.md5()
    for t in tracks:
        n, a = _norm_key(t)
        h.update(f"{n}|{a}\n".encode("utf-8", errors="ignore"))
    return h.hexdigest()


# ── Tag-vector prefetch ─────────────────────────────────────────────
# Strong references to in-flight background warm tasks: asyncio only holds a
# weak reference, so a task nobody keeps can be garbage-collected mid-flight.
_warm_tasks: set[asyncio.Task] = set()


def _warm_in_background(items: list[tuple[tuple[str, str], str, str]]) -> None:
    """Fill tag vectors for candidates this request won't score with them.

    Nothing awaits this: the point is that the NEXT request finds them cached.
    Capped at one in-flight warm task so a burst of requests can't pile up
    thousands of pending Last.fm calls (tagvec's own semaphore bounds
    concurrency, but not the queue depth behind it).
    """
    if not items or _warm_tasks:
        return
    task = asyncio.create_task(tagvec.prefetch(items))
    _warm_tasks.add(task)
    task.add_done_callback(_warm_tasks.discard)


def _prefetch_candidate_vectors(
    candidates: dict[tuple[str, str], dict],
    exclude_keys: set[tuple[str, str]],
    budget: int = TAGVEC_CANDIDATE_BUDGET,
) -> None:
    """Warm tag vectors for the most promising candidates — off the request path.

    Ranked by the two signals already known without scoring, source agreement
    and Last.fm match, so the fetch budget goes to candidates that could
    plausibly reach the output. Ties keep dict insertion order, so warming order
    is deterministic.

    Nothing is awaited. Fetching even the top 40 synchronously produced an
    intermittent ~30s response: the candidate pool shifts every request (Deezer's
    artist radio is randomized server-side), so most requests meet some uncached
    candidates and would pay up to 40 Last.fm round trips before answering.
    Measured over four identical requests: 2.1s, 3.0s, 31.0s, 3.2s. Scoring
    instead uses whatever is already cached — the term contributes 0 for the
    rest, exactly as it does when Last.fm is unavailable — and the cache
    converges over a few requests.
    """
    ranked = [
        (k, e) for k, e in candidates.items()
        if k not in exclude_keys and e["sources"]
    ]
    ranked.sort(key=lambda kv: (-len(kv[1]["sources"]), -kv[1]["match"]))
    items = [
        (k, e["track"].get("name") or "", e["track"].get("artist") or "")
        for k, e in ranked
    ]
    # Budget still matters: it bounds what one background pass will fetch.
    _warm_in_background(items[:budget])



def _spread_artists(tracks: list[dict]) -> list[dict]:
    """Reorder so the same artist is not adjacent — without changing the set.

    Selection stays strictly score-ordered because recall depends on it: picking
    round-robin across artists instead (one each, then a second each) HALVED
    recall in the eval harness, from 0.071 to 0.035, because curated playlists
    cluster several tracks per artist and breadth-first selection drops exactly
    those. So this reorders only within the already-chosen list, which leaves the
    returned set — and therefore recall@limit — untouched.
    """
    out: list[dict] = []
    pending = list(tracks)
    while pending:
        prev = _norm_artist(out[-1].get("artist") or "") if out else None
        idx = 0
        for i, t in enumerate(pending):
            if _norm_artist(t.get("artist") or "") != prev:
                idx = i
                break
        # If every remaining track is by `prev`, idx stays 0 and we emit anyway
        # rather than looping forever.
        out.append(pending.pop(idx))
    return out


def _diversify(scored: list[tuple[float, dict]], limit: int,
               share_ids: set[int] | None = None, share: float = 1.0) -> list[dict]:
    """Cap tracks per artist, then spread them so they do not sit adjacent.

    The cap alone left up to DIVERSIFY_MAX_PER_ARTIST tracks by one artist at the
    top of the page — in production, 4 of the top 6 recommendations were the same
    artist — because it drops overflow without reordering.

    `share_ids` (track object ids) may take at most int(limit * share) places
    while anything else is left to pick; past that they only fill what
    remains, so the page is never shorter for the cap. They are also spread
    through the page (never more than `share` of any prefix while other rows
    last): Autoplay plays it in order, and the capped rows are the top-scored.
    """
    share_cap = int(limit * share)
    per_artist: dict[str, int] = {}
    picked: list[dict] = []
    deferred: list[dict] = []
    in_share = 0
    for _s, t in scored:
        a = _norm_artist(t.get("artist") or "")
        if per_artist.get(a, 0) >= DIVERSIFY_MAX_PER_ARTIST:
            continue
        if share_ids and id(t) in share_ids:
            if in_share >= share_cap:
                deferred.append(t)
                continue
            in_share += 1
        per_artist[a] = per_artist.get(a, 0) + 1
        picked.append(t)
        if len(picked) >= limit:
            break
    for t in deferred:
        if len(picked) >= limit:
            break
        a = _norm_artist(t.get("artist") or "")
        if per_artist.get(a, 0) >= DIVERSIFY_MAX_PER_ARTIST:
            continue
        per_artist[a] = per_artist.get(a, 0) + 1
        picked.append(t)
    if share_ids:
        picked = _interleave_share(picked, share_ids, share)
    return _spread_artists(picked)


def _interleave_share(picked: list[dict], share_ids: set[int], share: float) -> list[dict]:
    """Keep score order within each group; place a `share_ids` row only when
    it keeps that group at most `share` of the page so far."""
    capped = [t for t in picked if id(t) in share_ids]
    other = [t for t in picked if id(t) not in share_ids]
    out: list[dict] = []
    ci = oi = 0
    while ci < len(capped) or oi < len(other):
        if ci < len(capped) and (oi >= len(other) or ci + 1 <= (len(out) + 1) * share + 1e-9):
            out.append(capped[ci]); ci += 1
        else:
            out.append(other[oi]); oi += 1
    return out

# Profile cache: playlist_hash -> (timestamp, profile)
_profile_cache: dict[str, tuple[float, dict]] = {}
_profile_locks: dict[str, asyncio.Lock] = {}
_PROFILE_TTL = 600
_PROFILE_CACHE_MAX = 64
# Global semaphore to bound Last.fm concurrency (5 req/s soft limit)
_lastfm_sem = asyncio.Semaphore(5)


def _prune_profile_cache(now: float) -> None:
    if len(_profile_cache) <= _PROFILE_CACHE_MAX:
        # cheap TTL prune
        stale = [k for k, (ts, _) in _profile_cache.items() if now - ts >= _PROFILE_TTL]
        for k in stale:
            _profile_cache.pop(k, None)
            lock = _profile_locks.get(k)
            # Never evict a lock a coroutine currently holds (would break single-flight)
            if lock is not None and not lock.locked():
                _profile_locks.pop(k, None)
        return
    # Over cap: drop oldest half
    items = sorted(_profile_cache.items(), key=lambda kv: kv[1][0])
    for k, _ in items[: len(items) // 2]:
        _profile_cache.pop(k, None)
        lock = _profile_locks.get(k)
        if lock is not None and not lock.locked():
            _profile_locks.pop(k, None)


async def _build_profile(tracks: list[dict]) -> dict:
    """Aggregate playlist into artist weights + tag centroid via Last.fm.
    Single-flight via per-key lock to avoid duplicate concurrent Last.fm work."""
    import time as _t
    key = _hash_playlist(tracks)
    now = _t.time()
    cached = _profile_cache.get(key)
    if cached and now - cached[0] < _PROFILE_TTL:
        return cached[1]
    lock = _profile_locks.setdefault(key, asyncio.Lock())
    async with lock:
        # Re-check after acquiring lock (another coroutine may have populated it)
        cached = _profile_cache.get(key)
        if cached and now - cached[0] < _PROFILE_TTL:
            return cached[1]
        return await _build_profile_uncached(tracks, key, now)


async def _build_profile_uncached(tracks: list[dict], key: str, now: float) -> dict:

    # Artist weights
    artist_weights: dict[str, float] = {}
    for t in tracks:
        a = _norm_artist(t.get("artist") or "")
        if not a:
            continue
        artist_weights[a] = artist_weights.get(a, 0) + 1.0
    total = sum(artist_weights.values()) or 1.0
    for a in artist_weights:
        artist_weights[a] /= total
    top_artists = sorted(artist_weights.items(), key=lambda kv: -kv[1])[:8]

    # Tag aggregation via the musicmeta facade (top 5 artists): Last.fm while it
    # answers, otherwise cached scene + MusicBrainz tags — never a network wait.
    tags: dict[str, float] = {}
    if musicmeta.available():
        async def _artist_tags(name: str, weight: float):
            async with _lastfm_sem:
                ts = await musicmeta.get_artist_top_tags(name, limit=8)
                for ti, tag in enumerate(ts):
                    tname = tag["name"].lower().strip()
                    if not tname or tname in ("seen live", "favorites", "favourite"):
                        continue
                    # rank decay × artist weight × normalized count
                    score = (1.0 / (1 + ti)) * weight * (tag.get("count", 0) / 100 + 0.3)
                    tags[tname] = tags.get(tname, 0) + score

        await asyncio.gather(*[
            _artist_tags(name, w) for name, w in top_artists[:5]
        ], return_exceptions=True)

    top_tags = sorted(tags.items(), key=lambda kv: -kv[1])[:5]

    # Track-level tag centroid. Bounded to the first N tracks so a 200-track
    # queue can't turn a cold cache into 200 serial-ish Last.fm calls; the rest
    # of the queue's tracks get warmed as candidates on later requests.
    tag_vector: dict[str, float] = {}
    if TAGVEC_ENABLED:
        head = tracks[:TAGVEC_PROFILE_BUDGET]
        keys = [_norm_key(t) for t in head]
        await tagvec.prefetch([
            (k, t.get("name") or "", t.get("artist") or "")
            for k, t in zip(keys, head)
        ])
        tag_vector = tagvec.centroid(keys)

    profile = {
        "artist_weights": artist_weights,
        "top_artists": top_artists,
        "tags": tags,
        "top_tags": top_tags,
        "tag_vector": tag_vector,
    }
    _profile_cache[key] = (now, profile)
    _prune_profile_cache(now)
    return profile


# ── Persistent taste profile (Spotify → Navidrome → queue) ──────────
# Per-user cache: username -> (timestamp, taste_tracks)
_taste_cache: dict[str, tuple[float, list[dict]]] = {}
_taste_locks: dict[str, asyncio.Lock] = {}
_TASTE_TTL = 600  # 10 min, mirrors the profile cache
_TASTE_CACHE_MAX = 64


async def _gather_taste_tracks(user: dict | None) -> list[dict]:
    """Collect durable-taste tracks from Spotify, then Navidrome, gracefully.

    Fallback chain: Spotify (liked + top) → Navidrome (starred + top-played) → [].
    Each source failure degrades to []; absence of all sources = empty list, so
    the caller falls back to queue-only behavior (today's behavior)."""
    tracks: list[dict] = []

    # (a) Spotify: liked + me/top/tracks (needs per-user OAuth or global token)
    creds = None
    have_spotify = False
    if user is not None and spotify.SPOTIFY_CLIENT_ID:
        try:
            from app.dependencies import _user_spotify_creds
            creds = _user_spotify_creds(user)
            # creds is a dict (per-user) OR None with a global refresh token present
            have_spotify = (spotify.api_available(creds)
                            and (bool(creds) or bool(spotify._get_global_refresh_token())))
        except Exception:
            have_spotify = False

    if have_spotify:
        async def _liked():
            try:
                data = await spotify.get_liked_tracks(creds=creds)
                return (data or {}).get("tracks", [])[:50]
            except Exception as e:
                logger.warning("Taste: Spotify liked tracks failed: %s", e)
                return []

        async def _top():
            try:
                return await spotify.get_top_tracks("medium_term", 50, creds=creds)
            except Exception as e:
                logger.warning("Taste: Spotify top tracks failed: %s", e)
                return []

        sp_results = await asyncio.gather(_liked(), _top(), return_exceptions=True)
        for r in sp_results:
            if isinstance(r, list):
                tracks.extend(r)

    # (b) Navidrome: starred + top-played (always attempted; degrades to [])
    nav_results = await asyncio.gather(library.get_starred(), return_exceptions=True)
    for r in nav_results:
        if isinstance(r, list):
            tracks.extend(r)

    return _dedup(tracks)


async def _build_taste_profile(user: dict | None) -> dict | None:
    """Build a durable taste profile (artist weights + tag centroid) from Spotify
    likes/top + Navidrome starred. Cached per-user with a short TTL. Returns None
    when no durable-taste source is available (so caller stays queue-only)."""
    import time as _t
    uname = (user or {}).get("username", "_anon")
    now = _t.time()
    cached = _taste_cache.get(uname)
    if cached and now - cached[0] < _TASTE_TTL:
        taste_tracks = cached[1]
    else:
        lock = _taste_locks.setdefault(uname, asyncio.Lock())
        async with lock:
            cached = _taste_cache.get(uname)
            if cached and now - cached[0] < _TASTE_TTL:
                taste_tracks = cached[1]
            else:
                taste_tracks = await _gather_taste_tracks(user)
                _taste_cache[uname] = (now, taste_tracks)

                def _drop_taste(k: str) -> None:
                    _taste_cache.pop(k, None)
                    lock = _taste_locks.get(k)
                    # Never evict a lock a coroutine currently holds
                    if lock is not None and not lock.locked():
                        _taste_locks.pop(k, None)

                # cheap prune of stale entries
                for k in [k for k, (ts, _) in _taste_cache.items()
                          if now - ts >= _TASTE_TTL and k != uname]:
                    _drop_taste(k)
                # bounded cache: drop oldest entries down to the cap
                if len(_taste_cache) > _TASTE_CACHE_MAX:
                    items = sorted(_taste_cache.items(), key=lambda kv: kv[1][0])
                    overflow = len(_taste_cache) - _TASTE_CACHE_MAX
                    for k, _ in items[:overflow]:
                        if k != uname:
                            _drop_taste(k)

    if not taste_tracks:
        return None
    return await _build_profile(taste_tracks)


def _merge_profiles(queue_profile: dict, taste_profile: dict | None,
                    taste_weight: float = 0.6) -> dict:
    """Blend the current-queue profile with the durable taste profile.

    The queue stays the recency/context signal; taste adds durable direction.
    Returns a new profile dict with merged artist_weights / tags and recomputed
    top_artists / top_tags. When taste_profile is None, returns queue_profile."""
    if not taste_profile:
        return queue_profile

    def _blend(a: dict, b: dict, bw: float) -> dict:
        out = dict(a)
        for k, v in b.items():
            out[k] = out.get(k, 0.0) + v * bw
        return out

    artist_weights = _blend(queue_profile["artist_weights"],
                            taste_profile["artist_weights"], taste_weight)
    total = sum(artist_weights.values()) or 1.0
    artist_weights = {k: v / total for k, v in artist_weights.items()}
    top_artists = sorted(artist_weights.items(), key=lambda kv: -kv[1])[:8]

    tags = _blend(queue_profile["tags"], taste_profile["tags"], taste_weight)
    top_tags = sorted(tags.items(), key=lambda kv: -kv[1])[:5]

    # Same blend on the track-tag centroid. Skipping it here would silently
    # drop the vector from the merged profile and disable tag-vector scoring
    # for exactly the users who have a taste profile.
    tag_vector = tagvec.blend(
        [queue_profile.get("tag_vector") or {}, taste_profile.get("tag_vector") or {}],
        [1.0, taste_weight],
    )

    return {
        "artist_weights": artist_weights,
        "top_artists": top_artists,
        "tags": tags,
        "top_tags": top_tags,
        "tag_vector": tag_vector,
    }


def _weighted_sample_seeds(tracks: list[dict], profile: dict, k: int = 5,
                           rng: random.Random | None = None,
                           vibe: str | None = None) -> list[dict]:
    """Pick seeds weighted by artist frequency (times mood fit), with light
    shuffling.

    `rng` must be a seeded random.Random, not the global `random` module. The
    shuffling is deliberate — endless radio wants a different draw as its
    re-seed window slides — but drawing from the global RNG made the whole
    engine non-reproducible: two identical requests returned different
    recommendations, and the eval harness measured a different pool on every
    run, which made small A/B deltas indistinguishable from noise (a per-artist
    cap sweep produced 7/10/6/7 hits, non-monotonic where it cannot be).
    Callers derive the seed from the input, so variety comes from the input
    changing rather than from ambient randomness — the same discipline as
    djmix.js's salted djb2 jitter.
    """
    if not tracks:
        return []
    if rng is None:
        rng = random.Random(_hash_playlist(tracks))
    weights = []
    for t in tracks:
        a = _norm_artist(t.get("artist") or "")
        w = profile["artist_weights"].get(a, 0.01)
        # Mood is decided here, not only in the reranker: see _vibe_seed_weight.
        # Cache-only vector read; the caller has already prefetched the window.
        tv = tagvec.vector(_norm_key(t)) if (vibe and TAGVEC_ENABLED) else None
        weights.append(w * _vibe_seed_weight(t, vibe, tv))
    # Weighted sampling without replacement
    pool = list(zip(tracks, weights))
    picked: list[dict] = []
    seen_artists: set[str] = set()
    while pool and len(picked) < k:
        total_w = sum(w for _, w in pool)
        if total_w <= 0:
            break
        r = rng.uniform(0, total_w)
        acc = 0.0
        idx = len(pool) - 1  # fallback to last (avoids index-0 bias on tiny rounding)
        for i, (_, w) in enumerate(pool):
            acc += w
            if acc >= r:
                idx = i
                break
        track, _ = pool.pop(idx)
        a = _norm_artist(track.get("artist") or "")
        # Prefer artist diversity in seeds
        if a in seen_artists and len(pool) > 0:
            # 50% chance to skip a duplicate artist
            if rng.random() < 0.5:
                continue
        seen_artists.add(a)
        picked.append(track)
    return picked


def _parse_camelot(code: str | None) -> tuple[int, str] | None:
    """Parse a Camelot code like '8A' into (number, letter)."""
    if not code or not isinstance(code, str):
        return None
    import re as _re
    m = _re.match(r"^(\d{1,2})([AB])$", code.strip(), _re.IGNORECASE)
    if not m:
        return None
    num = int(m.group(1))
    if num < 1 or num > 12:
        return None
    return num, m.group(2).upper()


def _camelot_bonus(seed_camelot: str | None, cand_camelot: str | None) -> float:
    """Harmonic-key bonus mirroring djmix.getTransitionStyle: same/relative key →
    'blend' (best), ±1/±2 on the wheel (same letter) → 'bass_swap', else neutral."""
    a = _parse_camelot(seed_camelot)
    b = _parse_camelot(cand_camelot)
    if not a or not b:
        return 0.0
    # same key or relative major/minor (same number)
    if a[0] == b[0]:
        return 3.0
    if a[1] == b[1]:
        diff = abs(a[0] - b[0])
        dist = min(diff, 12 - diff)
        if dist <= 2:
            return 1.0
    return 0.0


def _seed_tempo_context(seeds: list[dict]) -> tuple[float | None, str | None]:
    """Derive a coherent BPM (median) + dominant Camelot key from seeds, using the
    bpm cache. Only locally-analyzed tracks have BPM; returns (None, None) when no
    seed has known tempo (→ no tempo penalty/bonus applied)."""
    import numpy as _np
    bpms: list[float] = []
    camelots: list[str] = []
    for s in seeds:
        c = bpm_service.get_cached_bpm(s.get("name", ""), s.get("artist", ""))
        if not c:
            continue
        b = c.get("bpm")
        if b and b > 0 and (c.get("confidence") or 0) >= 0.5:
            bpms.append(float(b))
        if c.get("camelot"):
            camelots.append(c["camelot"])
    if not bpms:
        return None, None
    seed_bpm = float(_np.median(bpms))
    # Only treat the key as coherent if the seeds largely agree on it.
    seed_camelot = None
    if camelots:
        top = max(set(camelots), key=camelots.count)
        if camelots.count(top) >= max(1, len(camelots) // 2):
            seed_camelot = top
    return seed_bpm, seed_camelot


def _tempo_coherence_score(track: dict, seed_bpm: float, seed_camelot: str | None) -> float:
    """Confidence-aware tempo/key term (DJ context). Penalizes candidates whose
    BPM falls outside a ±8 band, bonuses harmonic-key matches. Candidate BPM is
    only known for locally-analyzed tracks → no penalty when unknown."""
    BAND = 8.0
    c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
    if not c:
        return 0.0  # unknown BPM → degrade gracefully, no penalty
    cand_bpm = c.get("bpm")
    conf = c.get("confidence") or 0.3
    if not cand_bpm or cand_bpm <= 0 or conf < 0.5:
        return 0.0  # untrusted BPM → treat as unknown
    score = 0.0
    delta = abs(float(cand_bpm) - seed_bpm)
    if delta <= BAND:
        # In-band: small reward scaled by how tight the match is.
        score += 2.0 * (1.0 - delta / BAND)
    else:
        # Out-of-band: penalty grows with distance, capped.
        score -= min(4.0, (delta - BAND) / BAND * 2.0)
    score += _camelot_bonus(seed_camelot, c.get("camelot"))
    return score


def _feature_centroid(tracks: list[dict]) -> tuple[float | None, float | None] | None:
    """Derive a seed/profile energy+danceability centroid from the bpm cache.

    Reads the SAME local audio features (energy, danceability) the analyzer
    stores (bpm.py FEATURE_VERSION). Mirrors _seed_tempo_context: known-only,
    averages over tracks that HAVE the values, ignores missing. Each axis is
    tracked independently: returns None for an axis with no data rather than a
    hardcoded 0.5 substitute. Returns None overall only if BOTH axes have no
    data (nothing to compare against)."""
    import numpy as _np
    energies: list[float] = []
    dances: list[float] = []
    for t in tracks:
        c = bpm_service.get_cached_bpm(t.get("name", ""), t.get("artist", ""))
        if not c:
            continue
        e = c.get("energy")
        d = c.get("danceability")
        if isinstance(e, (int, float)):
            energies.append(float(e))
        if isinstance(d, (int, float)):
            dances.append(float(d))
    if not energies and not dances:
        return None
    mean_e: float | None = float(_np.mean(energies)) if energies else None
    mean_d: float | None = float(_np.mean(dances)) if dances else None
    return mean_e, mean_d


def _feature_coherence_score(
    track: dict, centroid: tuple[float | None, float | None] | None
) -> float:
    """Confidence-aware energy/danceability term, shaped like
    _tempo_coherence_score. Candidate features are only known for
    locally-analyzed tracks → returns 0 when unknown (never penalize for
    missing features, exactly like the tempo pattern).

    Compares ONLY axes present in BOTH the seed centroid AND the candidate —
    a None centroid axis or a missing candidate axis is silently skipped.
    Returns 0.0 when no axis is comparable."""
    if centroid is None:
        return 0.0
    c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
    if not c:
        return 0.0  # unknown features → degrade gracefully, no penalty
    seed_e, seed_d = centroid
    # Distance over axes present in BOTH centroid and candidate.
    diffs: list[float] = []
    e = c.get("energy")
    if seed_e is not None and isinstance(e, (int, float)):
        diffs.append(abs(float(e) - seed_e))
    d = c.get("danceability")
    if seed_d is not None and isinstance(d, (int, float)):
        diffs.append(abs(float(d) - seed_d))
    if not diffs:
        return 0.0  # no comparable axis → treat as unknown
    dist = sum(diffs) / len(diffs)  # mean abs distance in 0..1
    # Closer = higher; bounded reward in [0, 2.0] mirroring the in-band tempo reward.
    return 2.0 * (1.0 - min(1.0, dist))


# Vibe tag sets for the "calm" mode of seed-track radio.
CALM_TAGS = {
    "rnb", "r&b", "soul", "neo soul", "chillout", "downtempo", "acoustic",
    "ballad", "sensual", "lyrical", "slow jam", "zouk love", "cabo love",
    "tarraxinha",
}
ENERGY_TAGS = {"dance", "edm", "club", "electro", "house", "party", "uptempo", "hard"}
_CALM_BPM_LO = 58.0
_CALM_BPM_HI = 86.0


def _calm_bpm_ok(track: dict) -> bool:
    """Calm-vibe BPM gate. Drops a candidate only when its BPM is *known and
    trusted* (cached, conf>=0.5) and neither the BPM nor its /2 or *2 fold lands
    in the calm band. Unknown/untrusted BPM is kept (degrade gracefully)."""
    c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
    if not c:
        return True
    cand_bpm = c.get("bpm")
    conf = c.get("confidence") or 0.3
    if not cand_bpm or cand_bpm <= 0 or conf < 0.5:
        return True
    for b in (float(cand_bpm), float(cand_bpm) / 2.0, float(cand_bpm) * 2.0):
        if _CALM_BPM_LO <= b <= _CALM_BPM_HI:
            return True
    return False


# Absolute energy/danceability ceilings for the "calm" mood axis (0..1 features).
_CALM_ENERGY_MAX = 0.55
_CALM_DANCE_MAX = 0.55


def _calm_features_ok(track: dict) -> bool:
    """Calm-vibe energy gate (true mood axis, not just BPM band). Drops a
    candidate only when its energy/danceability are *known* (locally analyzed)
    AND clearly high. Unknown features are kept → falls back to the BPM/tag
    proxy, exactly like _calm_bpm_ok degrades gracefully."""
    c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
    if not c:
        return True
    e = c.get("energy")
    d = c.get("danceability")
    if isinstance(e, (int, float)) and float(e) > _CALM_ENERGY_MAX:
        return False
    if isinstance(d, (int, float)) and float(d) > _CALM_DANCE_MAX:
        return False
    return True


# ── Shared mood axis (seed-track radio AND the recommendation station) ──
# One implementation so "Calm" means the same thing wherever it is offered.
# Seed bias multipliers for _vibe_seed_weight: a fully aligned track is 2.5x as
# likely to be drawn as a neutral one, a fully opposed one 0.3x.
_VIBE_SEED_BOOST = 2.5
_VIBE_SEED_DAMP = 0.3


def _vibe_ok(track: dict, vibe: str | None) -> bool:
    """Hard gate for a requested mood.

    Only "calm" gates, via the two known-and-clearly-loud checks. "energy" does
    not: a slow track can still be the right energetic pick, and the graded
    steering in _vibe_score expresses that better than a filter would."""
    if vibe != "calm":
        return True
    return _calm_bpm_ok(track) and _calm_features_ok(track)


def _vibe_score(track: dict, cand_tags: set[str], vibe: str | None) -> float:
    """Mood steering term: artist-tag alignment, plus real local energy features
    for "energy". Returns 0 for no vibe, and for a candidate whose tags and
    features are both unknown — so the mood never misranks on missing data."""
    if vibe not in ("calm", "energy"):
        return 0.0
    score = 0.0
    if cand_tags:
        want, avoid = ((CALM_TAGS, ENERGY_TAGS) if vibe == "calm"
                       else (ENERGY_TAGS, CALM_TAGS))
        score += 2.0 * len(cand_tags & want)
        score -= 2.0 * len(cand_tags & avoid)
    if vibe == "energy":
        c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
        if c:
            e = c.get("energy")
            d = c.get("danceability")
            # Centered on 0.5 so an unanalyzed candidate (0) sits BETWEEN a
            # known-energetic and a known-lethargic one. As a one-sided bonus
            # this was really a library-preference knob: cached features exist
            # almost only for local files, which already collect the navidrome
            # source bonus, so a sleepy local track outranked a genuine banger
            # nobody had analyzed.
            if isinstance(e, (int, float)):
                score += 2.0 * (float(e) - 0.5)
            if isinstance(d, (int, float)):
                score += 1.0 * (float(d) - 0.5)
    return score


def _vibe_seed_weight(track: dict, vibe: str | None,
                      tag_vec: dict[str, float] | None = None) -> float:
    """Multiplier that tilts SEED selection toward the input's own calm (or
    energetic) tracks.

    Reranking alone cannot make a mood. Every recall arm is seeded by tracks, so
    a calm request seeded from a playlist's club tracks mines a club candidate
    pool and then has nothing calm left to promote — the gate just empties the
    page. Biasing the seeds tilts recall itself, which is where a mood has to be
    decided. Reads only the local bpm/feature cache, so an unanalyzed track
    stays neutral (1.0) and the sampler degrades to plain artist weighting.

    Each known signal votes +1 (calm) or -1 (energetic); unknown ones abstain.
    `tag_vec` is the track's cached tagvec vector — the vote that carries the
    STREAMED queues this station mostly runs on, since the bpm/feature cache is
    filled by local file analysis only. Both sources are cache-only reads, so a
    mood's seed draw does shift as those caches warm (the eval harness passes no
    vibe, so its reproducibility is unaffected)."""
    if vibe not in ("calm", "energy"):
        return 1.0
    votes: list[float] = []
    if tag_vec:
        # tagvec expands tags into concept dimensions; "calm" and "energetic"
        # are exactly the two this axis needs (see tagvec._CONCEPTS).
        calm_w = tag_vec.get("concept:calm", 0.0)
        energy_w = tag_vec.get("concept:energetic", 0.0)
        if calm_w or energy_w:
            votes.append(1.0 if calm_w > energy_w else -1.0)
    c = bpm_service.get_cached_bpm(track.get("name", ""), track.get("artist", ""))
    if c:
        e = c.get("energy")
        if isinstance(e, (int, float)):
            votes.append(1.0 if float(e) <= _CALM_ENERGY_MAX else -1.0)
        d = c.get("danceability")
        if isinstance(d, (int, float)):
            votes.append(1.0 if float(d) <= _CALM_DANCE_MAX else -1.0)
        bpm = c.get("bpm")
        conf = c.get("confidence") or 0.3
        if bpm and float(bpm) > 0 and conf >= 0.5:
            in_band = any(_CALM_BPM_LO <= b <= _CALM_BPM_HI
                          for b in (float(bpm), float(bpm) / 2.0, float(bpm) * 2.0))
            votes.append(1.0 if in_band else -1.0)
    if not votes:
        return 1.0
    calmness = sum(votes) / len(votes)  # -1 (energetic) .. +1 (calm)
    aligned = calmness if vibe == "calm" else -calmness
    if aligned >= 0:
        return 1.0 + aligned * (_VIBE_SEED_BOOST - 1.0)
    return 1.0 + aligned * (1.0 - _VIBE_SEED_DAMP)


@ytradio.with_budget
async def get_track_radio(
    seed: dict,
    source: str = "combined",
    limit: int = 25,
    exclude: list[dict] | None = None,
    vibe: str | None = None,
    tempo_coherent: bool = True,
) -> list[dict]:
    """Seed-track "More like this" radio.

    Dedicated recall around a single seed track (NOT the taste-blended
    get_playlist_recommendations — that pulls away from the seed's vibe).

    Recall arms (parallel, each degrades to []):
      A. Last.fm similar tracks (primary, carries `match`)
      B. seed's own top tags → per-tag top tracks (collects seed_tags)
      C. Deezer artist radio (artist-level)
      D. Navidrome similar songs (library-grounded)

    Scored synchronously + deterministically, diversified max 2/artist.
    vibe='calm' adds calm/energy tag scoring and a BPM gate.
    """
    seed_name = (seed.get("name") or "").strip()
    seed_artist = (seed.get("artist") or "").strip()
    if not seed_name or not seed_artist:
        return []

    seed_artist_norm = _norm_artist(seed_artist)
    provider = app_settings._settings.get("search_provider", "deezer")
    fallback = app_settings._settings.get("search_fallback", "")

    # ── Recall (parallel) ──────────────────────────────────────────
    async def _arm_similar() -> list[dict]:
        if not musicmeta.available():
            return []
        try:
            sim = await musicmeta.get_similar_tracks(seed_name, seed_artist, 50)
            return await _resolve_lastfm_tracks(sim, provider, fallback)
        except Exception as e:
            logger.warning("Track radio: similar-tracks arm failed: %s", e)
            return []

    seed_tags: set[str] = set()

    async def _arm_seed_tags() -> list[dict]:
        if not musicmeta.available():
            return []
        try:
            raw_tags = await musicmeta.get_track_top_tags(seed_name, seed_artist, 6)
            if not raw_tags:
                raw_tags = await musicmeta.get_artist_top_tags(seed_artist, 6)
            tag_names = [t["name"] for t in raw_tags if t.get("name")][:3]
            for t in raw_tags:
                tn = (t.get("name") or "").lower().strip()
                if tn:
                    seed_tags.add(tn)
            if not tag_names:
                return []
            # Cache-only: a tag not mined yet is mined in the background.
            sub = await asyncio.gather(*[
                musicmeta.get_tag_tracks(tn, limit=15, page=1, allow_network=False)
                for tn in tag_names
            ], return_exceptions=True)
            collected: list[dict] = []
            for r in sub:
                if isinstance(r, list):
                    collected.extend(r)
            return await _resolve_lastfm_tracks(collected, provider, fallback)
        except Exception as e:
            logger.warning("Track radio: seed-tags arm failed: %s", e)
            return []

    async def _arm_deezer() -> list[dict]:
        try:
            return await _get_deezer_radio("", seed_artist, limit)
        except Exception as e:
            logger.warning("Track radio: deezer arm failed: %s", e)
            return []

    async def _arm_navidrome() -> list[dict]:
        if not library.NAVIDROME_PASSWORD:
            return []
        try:
            return await library.get_similar_songs(seed_artist, seed_name, 20)
        except Exception as e:
            logger.warning("Track radio: navidrome arm failed: %s", e)
            return []

    async def _arm_cooccur() -> list[dict]:
        # Anchored on the configured genres only: the arms run concurrently, so
        # the seed's own tags (gathered by _arm_seed_tags) are not available
        # here yet — and artist-name anchoring measured far worse than scene
        # anchoring anyway (Deezer playlist search matches titles, not contents).
        if not COOCCUR_ENABLED:
            return []
        try:
            genres = cooccur.configured_genres()
            cooccur.warm_in_background(genres)
            return await cooccur.mine(genres, limit=COOCCUR_LIMIT, allow_network=False)
        except Exception as e:
            logger.warning("Track radio: cooccur arm failed: %s", e)
            return []

    async def _arm_ytmusic() -> list[dict]:
        # The seed's YouTube Music radio (ytradio guards the cost; [] when
        # parked, cooling down or not cached and not waitable).
        try:
            return await ytradio.radio_for(seed_name, seed_artist)
        except Exception as e:
            logger.warning("Track radio: ytmusic arm failed: %s", e)
            return []

    arm_sources = ["similar", "tag", "deezer", "navidrome", "cooccur", "ytmusic"]
    results = await asyncio.gather(
        _arm_similar(), _arm_seed_tags(), _arm_deezer(), _arm_navidrome(),
        _arm_cooccur(), _arm_ytmusic(),
        return_exceptions=True,
    )

    # ── Aggregate candidates with source tracking + max(match) ──────
    candidates: dict[tuple[str, str], dict] = {}
    for src, res in zip(arm_sources, results):
        if not isinstance(res, list):
            continue
        for t in res:
            k = _norm_key(t)
            if not k[0]:
                continue
            # Skip the seed itself.
            if k[0] == _norm_name(seed_name) and k[1] == seed_artist_norm:
                continue
            entry = candidates.get(k)
            if entry is None:
                entry = {"track": t, "sources": set(), "match": 0.0, "co_count": 0}
                candidates[k] = entry
            # A YouTube Music row is one source however many arms carried it.
            entry["sources"].add(t.get("via") or src)
            m = float(t.get("match") or 0)
            if m > entry["match"]:
                entry["match"] = m
            # co_count rides on the track dict from the cooccur arm; keep it on
            # the entry so it survives a track first seen via another arm.
            co = int(t.get("co_count") or 0)
            if co > entry.get("co_count", 0):
                entry["co_count"] = co

    exclude_keys = {_norm_key(t) for t in (exclude or [])}

    # ── Seed tempo context (prefer seed-provided, else cache) ───────
    seed_bpm: float | None = None
    seed_camelot: str | None = None
    if tempo_coherent:
        sb = seed.get("bpm")
        try:
            if sb and float(sb) > 0:
                seed_bpm = float(sb)
        except (TypeError, ValueError):
            seed_bpm = None
        sc = seed.get("camelot")
        if sc and _parse_camelot(sc):
            seed_camelot = sc
        if seed_bpm is None and seed_camelot is None:
            c = bpm_service.get_cached_bpm(seed_name, seed_artist)
            if c:
                b = c.get("bpm")
                if b and b > 0 and (c.get("confidence") or 0) >= 0.5:
                    seed_bpm = float(b)
                if c.get("camelot"):
                    seed_camelot = c["camelot"]

    # ── Seed energy/danceability centroid (local features; None when unknown) ──
    feature_centroid: tuple[float, float] | None = None
    if tempo_coherent:
        feature_centroid = _feature_centroid([{"name": seed_name, "artist": seed_artist}])

    seed_tags_lc = {s.lower().strip() for s in seed_tags if s}

    # ── Tag vectors: seed + top candidates (replaces seed-tag overlap) ──
    seed_key = _norm_key({"name": seed_name, "artist": seed_artist})
    seed_vec: dict[str, float] = {}
    if TAGVEC_ENABLED:
        await tagvec.prefetch([(seed_key, seed_name, seed_artist)])
        seed_vec = tagvec.vector(seed_key)
        _prefetch_candidate_vectors(candidates, exclude_keys)

    # ── Pre-fetch distinct candidate-artist tags ONCE ──────────────
    # Under TAGVEC_ENABLED these are still needed for the vibe steering below
    # (which scores against artist-level CALM_TAGS/ENERGY_TAGS), but not for
    # plain similarity — so with no vibe requested the calls are skipped.
    artist_tags: dict[str, set[str]] = {}
    if musicmeta.available() and (vibe or not TAGVEC_ENABLED):
        distinct_artists: set[str] = set()
        for key, entry in candidates.items():
            if key in exclude_keys or not entry["sources"]:
                continue
            an = _norm_artist(entry["track"].get("artist") or "")
            if an:
                distinct_artists.add(an)

        async def _fetch_artist_tags(an: str):
            try:
                async with _lastfm_sem:
                    cand_tags = await musicmeta.get_artist_top_tags(an, limit=6)
                artist_tags[an] = {ct["name"].lower().strip() for ct in cand_tags}
            except Exception:
                artist_tags[an] = set()

        await asyncio.gather(*[_fetch_artist_tags(a) for a in distinct_artists])

    # ── Score (sync, deterministic) ────────────────────────────────
    seed_artist_count = 0  # how many seed-artist candidates we've kept

    def _score_one(key: tuple[str, str], entry: dict) -> tuple[float, dict] | None:
        nonlocal seed_artist_count
        if key in exclude_keys:
            return None
        track = entry["track"]
        artist_n = _norm_artist(track.get("artist") or "")
        cand_tags = artist_tags.get(artist_n, set())

        # ── Mood gate (calm: BPM proxy AND, when known, real low-energy) ──
        if not _vibe_ok(track, vibe):
            return None

        score = 0.0
        score += 3.5 * entry["match"]
        score += 2.0 * len(entry["sources"])
        if COOCCUR_ENABLED and entry.get("co_count"):
            score += COOCCUR_WEIGHT * math.log(1 + entry["co_count"])
        # Proximity to the SEED's own tags — per-track cosine under
        # TAGVEC_ENABLED, legacy artist-tag overlap otherwise.
        if TAGVEC_ENABLED:
            if seed_vec:
                score += TAGVEC_WEIGHT * tagvec.cosine(seed_vec, tagvec.vector(key))
        elif seed_tags_lc and cand_tags:
            score += 1.5 * len(cand_tags & seed_tags_lc)
        if "navidrome" in entry["sources"]:
            score += 1.5
        if seed_bpm is not None:
            score += _tempo_coherence_score(track, seed_bpm, seed_camelot)
        # ── Energy/danceability coherence to the seed (local features) ──
        score += 1.5 * _feature_coherence_score(track, feature_centroid)

        # Seed-artist penalty: keep the seed's own catalog from flooding the radio.
        if artist_n == seed_artist_norm:
            if seed_artist_count >= 1:
                score -= 4.0
            seed_artist_count += 1

        # ── Mood steering (tags both ways; real features for energy) ──
        score += _vibe_score(track, cand_tags, vibe)

        return (score, track)

    scored: list[tuple[float, dict]] = []
    for k, v in candidates.items():
        r = _score_one(k, v)
        if r is not None:
            scored.append(r)

    scored.sort(key=lambda x: -x[0])

    return _diversify(scored, limit)


@ytradio.with_budget
async def get_playlist_recommendations(
    tracks: list[dict],
    source: str = "combined",
    limit: int = 20,
    exclude: list[dict] | None = None,
    skipped: list[dict] | None = None,
    accepted: list[dict] | None = None,
    user: dict | None = None,
    tempo_coherent: bool = False,
    variation: int = 0,
    anchors: list[str] | None = None,
    seed_tracks: list[dict] | None = None,
    vibe: str | None = None,
) -> list[dict]:
    """Profile-driven recommendations.

    `tracks` is the profile (and, via `exclude`, what not to recommend back);
    `seed_tracks` is the pool seeds are drawn from — typically a window of
    `tracks` around the listener's position, so recall follows where they ARE
    in a long playlist instead of its tail. Defaults to `tracks`.

    `vibe` ("calm" | "energy" | None) is the mood axis: it biases seed
    selection, gates known-loud candidates for calm, and steers the reranker.

    1. Build playlist profile (artist weights over all of `tracks`; track-tag
       centroid over the window), blended with a durable per-user taste profile
       (Spotify likes/top + Navidrome starred)
    2. Weighted seed selection (mood-biased)
    3. Multi-source recall: per-artist radio, per-tag tracks, similar-artists,
       per-track similar, Navidrome similar (library-grounded)
    4. Score+rerank by tag overlap, multi-source agreement, library bonus,
       optional tempo coherence, feedback
    5. Diversify (max DIVERSIFY_MAX_PER_ARTIST per artist; rows only YT Music
       found take at most YT_ONLY_SHARE of the page and are spread through it)
    """
    if not tracks:
        return []

    # Profile = the whole playlist; seed pool = the caller's window of it.
    window = [t for t in (seed_tracks or []) if t]
    seed_pool = window or tracks

    # The profile is built from `tracks` in their natural order so its cache key
    # is stable as the window MOVES: _build_profile keys on an order-sensitive
    # hash, so folding the window into that list would miss the cache on every
    # cursor advance and rebuild up to 5 Last.fm artist-tag calls per reload.
    # Only the track-tag centroid is window-local — it is bounded to
    # TAGVEC_PROFILE_BUDGET tracks, so computing it over the window is what
    # makes it describe the local context instead of the playlist's first 30.
    # Both tagvec calls are cheap: prefetch and centroid are cached in tagvec.
    queue_profile = await _build_profile(tracks)
    if window and TAGVEC_ENABLED:
        head = window[:TAGVEC_PROFILE_BUDGET]
        head_keys = [_norm_key(t) for t in head]
        await tagvec.prefetch([
            (k, t.get("name") or "", t.get("artist") or "")
            for k, t in zip(head_keys, head)
        ])
        # Copy: never mutate the cached profile dict.
        queue_profile = {**queue_profile, "tag_vector": tagvec.centroid(head_keys)}

    taste_profile = await _build_taste_profile(user)
    profile = _merge_profiles(queue_profile, taste_profile)
    # Seeded from the seed pool, so the same request stays reproducible while a
    # window that has MOVED yields a fresh draw, and switching mood re-draws
    # instead of silently reusing the Default draw. The no-mood string stays
    # byte-identical to the pre-window one, so recall numbers recorded by past
    # eval runs remain reproducible. `variation` lets a caller ask for a
    # different draw from the SAME input (endless radio topping up without
    # sliding its window yet).
    rng_key = f"{_hash_playlist(seed_pool)}:{vibe}:{variation}" if vibe \
        else f"{_hash_playlist(seed_pool)}:{variation}"
    seed_rng = random.Random(rng_key)
    seeds = _weighted_sample_seeds(seed_pool, profile, k=5, rng=seed_rng, vibe=vibe)

    playlist_artists = set(profile["artist_weights"].keys())
    skipped_artists = {_norm_artist(t.get("artist") or "") for t in (skipped or [])}
    skipped_keys = {_norm_key(t) for t in (skipped or [])}
    accepted_artists = {_norm_artist(t.get("artist") or "") for t in (accepted or [])}
    top_tag_names = {t[0] for t in profile["top_tags"]}

    provider = app_settings._settings.get("search_provider", "deezer")
    fallback = app_settings._settings.get("search_fallback", "")

    # ── Candidate recall (parallel) ────────────────────────────────
    tasks: list = []
    source_map: list[str] = []  # parallel list: which source each task belongs to

    # A) per-seed radio (existing combined radio)
    for seed in seeds[:3]:
        tasks.append(get_radio_tracks(
            source if source != "spotify" else "combined",
            seed.get("name", ""),
            _norm_artist(seed.get("artist") or ""),
            seed.get("id", ""),
            limit=10,
            allow_network=False,
        ))
        source_map.append("seed_radio")

    # B) per-top-artist radio for variety
    for name, _w in profile["top_artists"][:3]:
        tasks.append(_get_deezer_radio("", name, 10))
        source_map.append("artist_radio")

    # C) per-tag top tracks (centroid). Cache-only: an unmined tag is mined in
    # the background and contributes from the next request on.
    if musicmeta.available():
        for tname, _score in profile["top_tags"][:3]:
            async def _tag_resolve(tn=tname):
                raw = await musicmeta.get_tag_tracks(tn, limit=15, page=1,
                                                     allow_network=False)
                return await _resolve_lastfm_tracks(raw, provider, fallback)
            tasks.append(_tag_resolve())
            source_map.append("tag")

    # D) similar-artists chain for top artist. Cache-only Deezer answers (related
    # artists, their top tracks); misses are filled in the background.
    if musicmeta.available() and profile["top_artists"]:
        top_name = profile["top_artists"][0][0]
        async def _sim_artists_chain(name=top_name):
            sim = await musicmeta.get_similar_artists(name, 6, allow_network=False)
            sub = await asyncio.gather(*[
                musicmeta.get_artist_top_tracks(s["name"], 3, artist_id=s.get("id") or "",
                                                allow_network=False)
                for s in sim[:6]
            ], return_exceptions=True)
            collected = []
            for r in sub:
                if isinstance(r, list):
                    collected.extend(r)
            return await _resolve_lastfm_tracks(collected, provider, fallback)
        tasks.append(_sim_artists_chain())
        source_map.append("similar_artists")

    # E) YouTube Music radio of the same seeds. Its cost is guarded in ytradio:
    # cache first, at most 3 calls and ~3 s of waiting per request (one seed may
    # be waited for, the rest fill in the background), never while YouTube is
    # cooling down playback, and its own breaker.
    async def _yt_seeds(ss=seeds[:3]):
        sub = await asyncio.gather(*[
            ytradio.radio_for(s.get("name", ""), s.get("artist", "")) for s in ss
        ], return_exceptions=True)
        collected: list[dict] = []
        for r in sub:
            if isinstance(r, list):
                collected.extend(r)
        return collected
    tasks.append(_yt_seeds())
    source_map.append("ytmusic")

    # F) Navidrome similar songs per seed (library-grounded recall; degrades to [])
    if library.NAVIDROME_PASSWORD:
        for seed in seeds[:3]:
            tasks.append(library.get_similar_songs(
                _norm_artist(seed.get("artist") or ""),
                seed.get("name", ""),
                count=15,
            ))
            source_map.append("navidrome")

    # G) Playlist co-occurrence — what other people group with this scene.
    # Anchored on user-stated genres first, profile tags second: the scene is not
    # inferable from the tracks themselves (see cooccur.py's module docstring).
    if COOCCUR_ENABLED:
        # Caller-supplied anchors first (a playlist name describes its scene far
        # better than a tag centroid does), then the user's configured genres,
        # and profile tags only as a last resort — for a playlist defined by how
        # its tracks are USED rather than what genre they are, the tag centroid
        # is generic pop and mines nothing useful.
        mine_anchors = list(anchors or []) + cooccur.configured_genres()
        if not mine_anchors:
            mine_anchors = [t for t, _ in profile["top_tags"][:3]]
        # Cache-only on the request path, mining off it: a cold anchor otherwise
        # adds up to ~9s to the response, and the arm's value does not depend on
        # being available the very first time it is asked for.
        tasks.append(cooccur.mine(mine_anchors, limit=COOCCUR_LIMIT, allow_network=False))
        source_map.append("cooccur")
        cooccur.warm_in_background(mine_anchors)

    results = await asyncio.gather(*tasks, return_exceptions=True)

    # ── Aggregate candidates with source tracking ──────────────────
    # candidate_key -> {"track": dict, "sources": set, "lastfm_match": float}
    candidates: dict[tuple[str, str], dict] = {}
    for src, res in zip(source_map, results):
        if not isinstance(res, list):
            continue
        for t in res:
            k = _norm_key(t)
            if not k[0]:
                continue
            entry = candidates.get(k)
            if entry is None:
                entry = {"track": t, "sources": set(), "match": 0.0, "co_count": 0}
                candidates[k] = entry
            # A YouTube Music row is one source however many arms carried it.
            entry["sources"].add(t.get("via") or src)
            m = float(t.get("match") or 0)
            if m > entry["match"]:
                entry["match"] = m
            # co_count rides on the track dict from the cooccur arm; keep it on
            # the entry so it survives a track first seen via another arm.
            co = int(t.get("co_count") or 0)
            if co > entry.get("co_count", 0):
                entry["co_count"] = co

    # ── Exclude already-in-playlist + skipped ──────────────────────
    exclude_keys = {_norm_key(t) for t in (exclude or [])}
    exclude_keys |= skipped_keys

    # ── Tempo context for DJ-style coherence (gated by tempo_coherent) ──
    seed_bpm, seed_camelot = (_seed_tempo_context(seeds) if tempo_coherent else (None, None))

    # ── Tag vectors for the top candidates (replaces artist-tag overlap) ──
    profile_vec: dict[str, float] = profile.get("tag_vector") or {}
    if TAGVEC_ENABLED:
        _prefetch_candidate_vectors(candidates, exclude_keys)

    # ── Pre-fetch candidate artist tags ONCE per distinct artist ────
    # (avoids an N+1 Last.fm lookup inside scoring; one call per distinct
    # non-excluded candidate artist that has >=1 source, run concurrently)
    # Skipped under TAGVEC_ENABLED: the cosine term supersedes this signal, so
    # the per-artist calls would be pure cost — EXCEPT when a mood is requested,
    # since _vibe_score scores against the artist-level CALM_TAGS/ENERGY_TAGS.
    artist_tags: dict[str, set[str]] = {}
    legacy_overlap = bool(top_tag_names) and not TAGVEC_ENABLED
    if musicmeta.available() and (vibe or legacy_overlap):
        # A mood is a filter chip on a list the user is READING, so its fan-out
        # is budgeted: fetching every candidate artist synchronously is the
        # pattern _prefetch_candidate_vectors documents at ~30s worst case.
        # Ranked by the two signals known before scoring (source agreement, then
        # Last.fm match), so the budget goes to the candidates that could
        # plausibly reach the output; the rest steer on 0, exactly as they do
        # when Last.fm is unavailable.
        #
        # Budgeted on `vibe` ALONE, never on legacy_overlap. Keying the skip off
        # legacy_overlap made the budget dead code wherever TAGVEC_ENABLED is
        # off — which is the default — so a mood tap there still fetched every
        # candidate artist, the exact 31s response the budget exists to prevent.
        # The cost is that under the legacy path a mood request now computes the
        # tag-overlap term from the top 25 candidates only; a request with no
        # mood keeps its unbudgeted fetch, so the measured legacy behavior of
        # the default station is untouched.
        budgeted = bool(vibe)
        ranked = [
            (k, e) for k, e in candidates.items()
            if k not in exclude_keys and e["sources"]
        ]
        if budgeted:
            ranked.sort(key=lambda kv: (-len(kv[1]["sources"]), -kv[1]["match"]))
        distinct_artists: set[str] = set()
        for key, entry in ranked:
            an = _norm_artist(entry["track"].get("artist") or "")
            if not an:
                continue
            distinct_artists.add(an)
            if budgeted and len(distinct_artists) >= VIBE_ARTIST_TAG_BUDGET:
                break

        async def _fetch_artist_tags(an: str):
            try:
                async with _lastfm_sem:
                    cand_tags = await musicmeta.get_artist_top_tags(an, limit=6)
                artist_tags[an] = {ct["name"].lower().strip() for ct in cand_tags}
            except Exception:
                artist_tags[an] = set()

        await asyncio.gather(*[_fetch_artist_tags(a) for a in distinct_artists])

    # ── Score candidates (synchronous, deterministic) ──────────────
    def _score_one(key: tuple[str, str], entry: dict) -> tuple[float, dict] | None:
        if key in exclude_keys:
            return None
        track = entry["track"]
        artist_n = _norm_artist(track.get("artist") or "")
        # Mood gate (calm only) — drops candidates known to be loud/fast.
        if not _vibe_ok(track, vibe):
            return None
        score = 0.0
        # Multi-source agreement (strongest signal)
        score += len(entry["sources"]) * 2.0
        # Playlist co-occurrence: how many mined playlists group this track with
        # the scene. Log-scaled — a track in 20 playlists is stronger evidence
        # than one in 5, but not four times stronger, and a globally popular
        # track must not sweep the whole page.
        if COOCCUR_ENABLED and entry.get("co_count"):
            score += COOCCUR_WEIGHT * math.log(1 + entry["co_count"])
        # Last.fm direct similarity score
        score += entry["match"] * 3.0
        # Similarity to the playlist's tag centroid. Under TAGVEC_ENABLED this is
        # IDF-weighted cosine over per-TRACK tags; otherwise the legacy integer
        # overlap of per-ARTIST tags. Both contribute 0 when tags are unknown, so
        # a cold cache or a missing Last.fm key degrades instead of misranking.
        if TAGVEC_ENABLED:
            if profile_vec:
                score += TAGVEC_WEIGHT * tagvec.cosine(profile_vec, tagvec.vector(key))
        elif top_tag_names and musicmeta.available() and len(entry["sources"]) >= 1:
            cand_tag_set = artist_tags.get(artist_n, set())
            overlap = len(cand_tag_set & top_tag_names)
            score += overlap * 1.5
        # Slight bonus if artist already in playlist (familiar) but not too strong
        if artist_n in playlist_artists:
            score += 0.5
        # Library-grounded bonus: tracks Navidrome surfaced as similar are "in your library"
        if "navidrome" in entry["sources"]:
            score += 1.5
        # Tempo coherence (DJ context only): confidence-aware, degrades when BPM unknown
        if seed_bpm is not None:
            score += _tempo_coherence_score(track, seed_bpm, seed_camelot)
        # Penalty for skipped artists
        if artist_n in skipped_artists:
            score -= 4.0
        # Boost for accepted artists (user-confirmed direction)
        if artist_n in accepted_artists:
            score += 2.0
        # Mood steering (tags both ways; real features for energy)
        score += _vibe_score(track, artist_tags.get(artist_n, set()), vibe)
        return (score, track)

    # Deterministic: iterate candidates in insertion order, sync scoring
    scored: list[tuple[float, dict]] = []
    for k, v in candidates.items():
        r = _score_one(k, v)
        if r is not None:
            scored.append(r)

    scored.sort(key=lambda x: -x[0])

    yt_only = {id(v["track"]) for v in candidates.values() if v["sources"] == {"ytmusic"}}
    return _diversify(scored, limit, share_ids=yt_only, share=YT_ONLY_SHARE)
