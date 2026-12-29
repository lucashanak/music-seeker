"""Music metadata facade: Last.fm when it works, free sources when it does not.

Since 2026-12-01 Last.fm answers every read method for a non-Pro key with
HTTP 403 / error 33 ("Pro Required"). Everything that used to ask Last.fm now
asks this module, which exposes the same functions and return shapes as
`lastfm.py` and picks the source per call:

  1. Last.fm, when a key is set AND Last.fm is not locked. A "Pro Required"
     answer (error 33, HTTP 401/403) locks it for 24 h — logged once — and no
     further Last.fm calls are made meanwhile. A timeout or 5xx does not lock.
  2. Otherwise, or when Last.fm failed or had nothing, the free sources:
       * similar artists / artist top tracks — Deezer (`/artist/{id}/related`,
         `/artist/{id}/top`), cached in memory;
       * similar tracks — tracks that share mined playlists with the seed in the
         co-occurrence cache (`cooccur.py`), offline;
       * tags — scene tags (which mined-playlist QUERY a track's playlists came
         from, filtered to known scene/genre terms), MusicBrainz artist tags
         (strict name match) and the Deezer album genre;
       * tag tracks / albums / artists — Deezer playlist mining for the tag.

The request path never waits on MusicBrainz, and with `allow_network=False`
never on Deezer either: it reads what is cached and queues the misses for ONE
background worker (bounded queue, paced: MusicBrainz 1 req / 1.1 s, Deezer one
job / 1 s on top of the shared Deezer limiter). The next request finds them.
"""

import asyncio
import json
import logging
import os
import re
import time
import unicodedata
from collections import deque
from pathlib import Path

import httpx

from app.services import cooccur
from app.services import jsonstore
from app.services import lastfm
from app.services import search_providers

logger = logging.getLogger("musicseeker")

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
CACHE_FILE = DATA_DIR / "musicmeta.json"


# ── Last.fm lock (circuit breaker) ──────────────────────────────────
LOCK_SECONDS = 24 * 3600
_locked_until = 0.0


def lastfm_usable() -> bool:
    return bool(lastfm.LASTFM_API_KEY) and time.time() >= _locked_until


def available() -> bool:
    """Recommendations/Discover metadata is available without any key."""
    return True


def _lock_reason(e: Exception) -> str | None:
    """Why this failure means "Last.fm will not answer us", or None if transient.

    Never returns the exception text itself for HTTP errors: httpx puts the
    request URL — with the API key in it — into the message.
    """
    if isinstance(e, httpx.HTTPStatusError):
        code = e.response.status_code if e.response is not None else 0
        return f"HTTP {code}" if code in (401, 403) else None
    msg = str(e)
    if "error 33" in msg or "Pro Required" in msg:
        return "error 33 (Pro Required)"
    return None


def _lock(reason: str) -> None:
    global _locked_until
    was_locked = time.time() < _locked_until
    _locked_until = time.time() + LOCK_SECONDS
    if not was_locked:
        logger.warning("Last.fm refuses our key (%s): locked for 24 h, "
                       "using Deezer / MusicBrainz / playlist mining instead", reason)


async def _lastfm(fn, *args, **kw) -> tuple[bool, object]:
    """(answered, result). answered=False: not usable, or the call failed."""
    if not lastfm_usable():
        return False, None
    try:
        return True, await fn(*args, **kw)
    except Exception as e:
        reason = _lock_reason(e)
        if reason:
            _lock(reason)
        else:
            logger.debug("Last.fm call %s failed: %s", getattr(fn, "__name__", fn),
                         type(e).__name__)
        return False, None


# ── Names ───────────────────────────────────────────────────────────
# The app joins several artists with " • "; providers use ", " and " & ".
_SPLIT_RE = re.compile(r"\s+•\s+|\s*,\s+|\s+&\s+|(?i:\s+(?:feat|ft)\.\s+)|\s+x\s+")


def _norm(s: str | None) -> str:
    return " ".join(unicodedata.normalize("NFC", s or "").casefold().split())


def split_artists(artist: str | None) -> list[str]:
    """The artists inside a joined credit, primary first."""
    raw = unicodedata.normalize("NFC", artist or "").strip()
    if not raw:
        return []
    parts = [p.strip() for p in _SPLIT_RE.split(raw) if p and p.strip()]
    return parts or [raw]


def primary_artist(artist: str | None) -> str:
    parts = split_artists(artist)
    return parts[0] if parts else ""


def _artist_candidates(artist: str | None) -> list[str]:
    """Names to try for a credit: primary first, then the others.

    The whole credit is tried first when it has no " • " — "Earth, Wind & Fire"
    is one artist — but a " • " join is always the app's own and never a name.
    """
    whole = unicodedata.normalize("NFC", artist or "").strip()
    parts = split_artists(whole)
    out: list[str] = []
    if len(parts) > 1 and "•" not in whole:
        out.append(whole)
    out.extend(parts)
    seen: set[str] = set()
    uniq = []
    for n in out:
        k = _norm(n)
        if k and k not in seen:
            seen.add(k)
            uniq.append(n)
    return uniq


_TITLE_PAREN = re.compile(r"\s*[\(\[][^\)\]]*[\)\]]")
_TITLE_DASH = re.compile(r"\s+-\s+.*$")


def _norm_title(name: str | None, *, dash: bool = True) -> str:
    """Loose title: every bracket and (dash=True) everything after " - " goes.
    Right for catalogue rows ("Gypsy - Radio Edit"); wrong for YouTube uploads,
    where "Rihanna - Diamonds (Kizomba Remix)" by one uploader and "Rihanna -
    Umbrella (…)" by the same uploader are different songs — see `_fkey`."""
    n = _norm(name)
    n = _TITLE_PAREN.sub("", n)
    if dash:
        n = _TITLE_DASH.sub("", n)
    return " ".join(n.split())


def _tkey(name: str | None, artist: str | None) -> tuple[str, str]:
    return (_norm_title(name), _norm(primary_artist(artist)))


# Bracketed video noise on YouTube titles: "(Official Music Video)", "[Lyric
# Video]", "(Visualizer)", "(HD)". A remix / live / edit bracket is NOT noise:
# it names a different recording.
_VIDEO_NOISE = re.compile(
    r"\s*[\(\[]\s*(?:official\s+)?(?:(?:music|lyrics?|hd|4k)\s+)?"
    r"(?:video(?:\s*clip)?|videoclip|audio|visuali[sz]er|lyrics?)(?:\s+video)?"
    r"(?:\s+(?:hd|4k))?\s*[\)\]]"
    r"|\s*[\(\[]\s*(?:official|hd|hq|4k)\s*[\)\]]",
    re.IGNORECASE)
# Versions that are the same recording for a listener (and for the player).
_VERSION = (r"(?:radio edit|radio version|edit|single version|album version"
            r"|(?:\d{4} )?remaster(?:ed)?(?: \d{4})?(?: version)?)")
_VERSION_PAREN = re.compile(r"\s*[\(\[]\s*" + _VERSION + r"\s*[\)\]]")
_VERSION_DASH = re.compile(r"\s+-\s+" + _VERSION + r"$")


def clean_title(name: str | None) -> str:
    """A title without bracketed video noise, case kept (for display rows)."""
    return " ".join(_VIDEO_NOISE.sub("", name or "").split())


def _full_title(name: str | None) -> str:
    n = _norm(clean_title(name))
    n = _VERSION_PAREN.sub("", n)
    n = _VERSION_DASH.sub("", n)
    return " ".join(n.split())


def _fkey(name: str | None, artist: str | None) -> tuple[str, str]:
    """Strict track key: the whole title (only video noise and "(Radio
    Edit)"-style version markers removed) + primary artist. Used for YouTube
    Music rows, where the loose `_tkey` would merge an uploader's different
    "Artist - Title" uploads into one."""
    return (_full_title(name), _norm(primary_artist(artist)))


# ── Known scene/genre terms (the scene-tag noise filter) ────────────
# Mirrors ZOUK_PRESETS in static/js/discover.js.
DISCOVER_PRESETS = ("zouk", "zouk love", "brazilian zouk", "kizomba", "cabo love",
                    "tarraxinha", "lambada", "ghetto zouk")
# Deezer's genre list is effectively static; the live list (when the genre wall
# has been opened since start) is added on top.
DEEZER_GENRES = (
    "pop", "rap/hip hop", "reggaeton", "rock", "dance", "r&b", "alternative",
    "electro", "folk", "reggae", "jazz", "country", "salsa", "classical",
    "metal", "soul & funk", "african music", "blues", "brazilian music",
    "cumbia", "latin music", "indian music", "asian music",
)

# (tag-cache identity + size + write generation, genre-list identity) -> the
# known-terms set; rebuilt only when one changes, since scene tags are looked
# up per scored track. The generation matters: a refill in place (retry, the
# 30-day refresh) keeps the size, and a stale set made a tag the cloud shows
# unminable (an empty page on click).
_tagcache_vocab: tuple[tuple, frozenset] = ((), frozenset())


def _known_terms() -> frozenset:
    global _tagcache_vocab
    from app.services import tagvec  # tagvec imports this module
    tagvec._load()
    hit = search_providers._genre_list_cache.get("genres")
    stamp = (id(tagvec._cache), len(tagvec._cache), tagvec._gen, id(hit))
    if _tagcache_vocab[0] == stamp:
        return _tagcache_vocab[1]
    terms = set(tagvec._TAG_CONCEPTS) | set(tagvec._CONCEPTS)
    terms.update(DISCOVER_PRESETS)
    terms.update(DEEZER_GENRES)
    if hit:
        terms.update(_norm(g.get("name")) for g in (hit[0] or []) if g.get("name"))
    for entry in tagvec._cache.values():
        for t in entry.get("t") or []:
            if t and t[0]:
                terms.add(t[0])
    _tagcache_vocab = (stamp, frozenset(terms))
    return _tagcache_vocab[1]


# ── Co-occurrence index (offline; built from cooccur's cache) ───────
# A build over ~35k mined rows takes ~0.2 s of CPU and ~17 MB, so it runs in a
# worker thread: `_index()` never builds on the event loop, it answers with the
# previous index (empty before the first build) and starts a rebuild when the
# cooccur cache changed, at most every INDEX_MIN_AGE seconds — a background
# mining burst changes it once per playlist.
INDEX_MIN_AGE = 60.0
_EMPTY_INDEX = {"gen": -1, "at": 0.0, "pid_queries": {}, "pid_tracks": {},
                "track_pids": {}, "artist_pids": {}}
_idx: dict | None = None
_idx_task: asyncio.Task | None = None


def _build_index(items: list, gen: int) -> dict:
    """Pure function of a snapshot of cooccur's cache — safe in a thread: the
    cache's values are replaced, never mutated, so the snapshot cannot change
    under it."""
    pid_queries: dict[str, set[str]] = {}
    pid_tracks: dict[str, list[tuple[tuple[str, str], dict]]] = {}
    track_pids: dict[tuple[str, str], list[str]] = {}
    artist_pids: dict[str, set[str]] = {}
    for k, v in items:
        if not isinstance(v, dict):
            continue
        if k.startswith("q:"):
            q = k[2:].rpartition(":")[0]
            for pl in v.get("playlists") or []:
                pid = str(pl.get("id") or "")
                if pid:
                    pid_queries.setdefault(pid, set()).add(q)
        elif k.startswith("p:"):
            pid = k[2:]
            rows = []
            seen: set[tuple[str, str]] = set()
            for t in v.get("tracks") or []:
                tk = _tkey(t.get("name"), t.get("artist"))
                if not tk[0] or tk in seen:
                    continue
                seen.add(tk)
                rows.append((tk, t))
                track_pids.setdefault(tk, []).append(pid)
                if tk[1]:
                    artist_pids.setdefault(tk[1], set()).add(pid)
            pid_tracks[pid] = rows
    return {"gen": gen, "at": time.monotonic(), "pid_queries": pid_queries,
            "pid_tracks": pid_tracks, "track_pids": track_pids,
            "artist_pids": artist_pids}


async def refresh_index() -> dict:
    """Build the index off the event loop and install it."""
    global _idx
    gen = cooccur._gen
    snapshot = list(cooccur._cache.items())  # on the loop: no concurrent mutation
    built = await asyncio.to_thread(_build_index, snapshot, gen)
    _idx = built
    return built


async def _ensure_index() -> None:
    """Before the very first index exists, wait for it — in its thread, so
    the event loop keeps running. Later calls use whatever is installed."""
    global _idx_task
    if _idx is not None:
        return
    loop = asyncio.get_running_loop()
    task = _idx_task
    if task is None or task.done() or task.get_loop() is not loop:
        # Stored BEFORE the first await: concurrent first callers share it.
        task = _idx_task = loop.create_task(refresh_index())
    await asyncio.shield(task)


def _index() -> dict:
    global _idx, _idx_task
    cur = _idx
    stale = cur is None or (cur["gen"] != cooccur._gen
                            and time.monotonic() - cur["at"] >= INDEX_MIN_AGE)
    if stale and not (_idx_task is not None and not _idx_task.done()):
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is None:
            # No event loop to protect (scripts, sync callers): build in place.
            _idx = _build_index(list(cooccur._cache.items()), cooccur._gen)
            return _idx
        _idx_task = loop.create_task(refresh_index())
    return cur if cur is not None else _EMPTY_INDEX


def _scene_counts(pids) -> dict[str, int]:
    """Known scene terms whose mined playlists hold these pids, with counts."""
    if not pids:
        return {}
    idx = _index()
    known = _known_terms()
    counts: dict[str, int] = {}
    for pid in pids:
        for q in idx["pid_queries"].get(pid, ()):
            if q in known:
                counts[q] = counts.get(q, 0) + 1
    return counts


def scene_tags_for_track(name: str, artist: str) -> list[dict]:
    pids = _index()["track_pids"].get(_tkey(name, artist))
    return _scaled(_scene_counts(pids), 100)


def scene_tags_for_artist(artist: str) -> list[dict]:
    idx = _index()
    for cand in _artist_candidates(artist):
        pids = idx["artist_pids"].get(_norm(cand))
        if pids:
            return _scaled(_scene_counts(pids), 100)
    return []


def _scaled(counts: dict[str, int], top: int) -> list[dict]:
    if not counts:
        return []
    mx = max(counts.values())
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])
    return [{"name": n, "count": max(1, round(top * c / mx))} for n, c in ranked]


# ── Persistent cache: MusicBrainz artist tags, Deezer track genres ──
POS_TTL = 180 * 24 * 3600
NEG_TTL = 30 * 24 * 3600
_mcache: dict[str, dict] = {}
_mloaded = False
_mdirty = 0


def _mload() -> None:
    global _mcache, _mloaded
    if _mloaded:
        return
    _mloaded = True
    try:
        if CACHE_FILE.exists():
            data = json.loads(CACHE_FILE.read_text())
            if isinstance(data, dict):
                _mcache = data
    except Exception as e:
        logger.warning("musicmeta: cache load failed, starting empty (%s)", e)
        _mcache = {}


def _mget(key: str) -> dict | None:
    """A fresh entry ({"t": [[tag, count], ...], "ts": float}) or None."""
    _mload()
    e = _mcache.get(key)
    if not e:
        return None
    ttl = POS_TTL if e.get("t") else NEG_TTL
    return e if time.time() - (e.get("ts") or 0) < ttl else None


def _mput(key: str, tags: list[list]) -> None:
    global _mdirty
    _mload()
    _mcache[key] = {"t": tags, "ts": time.time()}
    _mdirty += 1


_saver = jsonstore.AtomicJsonFile(".musicmeta.")


async def flush() -> None:
    """Atomic write, like tagvec: this file is hours of rate-limited lookups.
    Serialised and written in a thread (jsonstore), never on the loop."""
    global _mdirty
    if not _mdirty:
        return
    n, _mdirty = _mdirty, 0
    try:
        await _saver.save(CACHE_FILE, _mcache)
    except Exception as e:
        _mdirty += n
        logger.warning("musicmeta: cache flush failed (%s)", e)


# ── MusicBrainz ─────────────────────────────────────────────────────
MB_URL = "https://musicbrainz.org/ws/2/artist/"
MB_USER_AGENT = "MusicSeeker/1.0 (self-hosted music app)"
MB_INTERVAL = 1.1
_mb_next = 0.0
_MB_TAGS = 15
# MusicBrainz tags describe the ARTIST, so in a track's tags they weigh like
# tagvec's ARTIST_SRC_DISCOUNT (0.6) relative to the track-level scene tags.
MB_TRACK_SCALE = 60


async def _mb_wait() -> None:
    """Global 1 req / 1.1 s. Only the single worker calls MusicBrainz, so at
    most one request is ever in flight."""
    global _mb_next
    now = time.monotonic()
    if _mb_next > now:
        await asyncio.sleep(_mb_next - now)
    _mb_next = time.monotonic() + MB_INTERVAL


def _mb_pick_tags(name: str, data: dict) -> list[list]:
    """Tags of the ONE artist whose name is exactly this one, with score 100.

    MusicBrainz search ranks fuzzy matches high: "Well" found a metalcore band,
    "Spike" a jazz musician. A wrong artist's tags are worse than none, so a
    near match, or more than one exact match, yields nothing.
    """
    want = _norm(name)
    exact = [a for a in (data.get("artists") or [])
             if _norm(a.get("name")) == want and int(a.get("score") or 0) == 100]
    if len(exact) != 1:
        return []
    counts: dict[str, int] = {}
    a = exact[0]
    for t in (a.get("tags") or []) + (a.get("genres") or []):
        n = _norm(t.get("name"))
        c = int(t.get("count") or 0)
        if n and c > 0:
            counts[n] = max(counts.get(n, 0), c)
    if not counts:
        return []
    mx = max(counts.values())
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])[:_MB_TAGS]
    return [[n, max(1, round(100 * c / mx))] for n, c in ranked]


async def _mb_fetch(name: str) -> list[list]:
    await _mb_wait()
    q = 'artist:"%s"' % name.replace("\\", "\\\\").replace('"', '\\"')
    async with httpx.AsyncClient(timeout=15, headers={
            "User-Agent": MB_USER_AGENT, "Accept": "application/json"}) as client:
        resp = await client.get(MB_URL, params={"query": q, "fmt": "json", "limit": 10})
        resp.raise_for_status()
        data = resp.json()
    return _mb_pick_tags(name, data)


def mb_artist_tags_cached(artist: str) -> tuple[list[dict], bool]:
    """(tags 0..100, complete). Misses are queued for the worker, never awaited."""
    complete = True
    for cand in _artist_candidates(artist):
        key = "mb:" + _norm(cand)
        e = _mget(key)
        if e is None:
            complete = False
            _schedule(key, ("mb", cand))
            continue
        if e.get("t"):
            return [{"name": t, "count": c} for t, c in e["t"]], complete
    return [], complete


# ── Deezer album genre of a track ───────────────────────────────────
DEEZER_GENRE_COUNT = 20  # low weight: Deezer genres are broad ("Pop", "Dance")


async def _deezer_track_genres(name: str, artist: str) -> list[list]:
    prim = primary_artist(artist)
    rows = await search_providers.deezer_search(f"{prim} {name}", "track", 5)
    want_t = _norm_title(name)
    want_a = _norm(prim)
    pick = None
    for r in rows:
        if _norm_title(r.get("name")) == want_t and want_a in [
                _norm(x) for x in split_artists(r.get("artist"))]:
            pick = r
            break
    if not pick or not pick.get("album_id"):
        return []
    async with httpx.AsyncClient(timeout=10) as client:
        await search_providers._deezer_limit()
        # Deezer localises genre names by the caller's IP (see deezer_genres).
        resp = await client.get(f"{search_providers.DEEZER_BASE}/album/{pick['album_id']}",
                                headers={"Accept-Language": "en"})
        resp.raise_for_status()
        data = resp.json()
    if "error" in data:
        raise RuntimeError(f"Deezer error: {data['error'].get('message', '')}")
    out = []
    for g in ((data.get("genres") or {}).get("data") or []):
        n = _norm(g.get("name"))
        if n and n not in [o[0] for o in out]:
            out.append([n, DEEZER_GENRE_COUNT])
    return out


def deezer_genre_cached(name: str, artist: str) -> tuple[list[dict], bool]:
    tk = _tkey(name, artist)
    if not tk[0] or not tk[1]:
        return [], True
    key = f"dzg:{tk[0]}\x1f{tk[1]}"
    e = _mget(key)
    if e is None:
        _schedule(key, ("dzg", name, artist))
        return [], False
    return [{"name": t, "count": c} for t, c in e.get("t") or []], True


# ── Deezer related artists / top tracks (in-memory caches) ──────────
DEEZER_TTL = 6 * 3600
_DEEZER_CACHE_MAX = 512
_TOP_KEEP = 10
_related: dict[str, tuple[float, list[dict]]] = {}
_top: dict[str, tuple[float, list[dict]]] = {}


def _mem_get(store: dict, key: str):
    hit = store.get(key)
    if hit and time.time() - hit[0] < DEEZER_TTL:
        return hit[1]
    return None


def _mem_put(store: dict, key: str, value) -> None:
    store.pop(key, None)
    if len(store) >= _DEEZER_CACHE_MAX:
        store.pop(next(iter(store)), None)
    store[key] = (time.time(), value)


async def _deezer_artist_id(artist: str) -> str:
    for cand in _artist_candidates(artist):
        a = await search_providers._deezer_artist_by_name(cand)
        if a and a.get("id"):
            return str(a["id"])
    return ""


async def _fetch_related(artist: str) -> list[dict]:
    """Deezer related artists of the credit's artist; raises on Deezer failure."""
    key = _norm(artist)
    aid = await _deezer_artist_id(artist)
    rows: list[dict] = []
    if aid:
        rel = await search_providers.deezer_related_artists(aid)
        rows = [{
            "name": r.get("name", ""), "artist": r.get("name", ""),
            "image": r.get("image", ""), "type": "artist", "id": r.get("id", ""),
            # Deezer gives an order, not a score: synthesize Last.fm's `match`.
            "match": round(max(0.2, 1.0 - i * 0.04), 3),
        } for i, r in enumerate(rel) if r.get("name")]
    _mem_put(_related, key, rows)
    return rows


async def _fetch_top(artist: str, artist_id: str = "") -> list[dict]:
    key = artist_id or "n:" + _norm(artist)
    aid = artist_id or await _deezer_artist_id(artist)
    rows: list[dict] = []
    if aid:
        rows = (await search_providers._deezer_artist_top_cached(aid))[:_TOP_KEEP]
    _mem_put(_top, key, rows)
    return rows


# ── Background worker ───────────────────────────────────────────────
QUEUE_MAX = 500
# One Deezer job (1-2 calls) per second: at most ~10 of the limiter's 35
# calls per 5 s, so background fills never starve a request.
DEEZER_JOB_INTERVAL = 1.0
RELATED_TOP_PREFETCH = 6
RETRY_AFTER = 600.0
_queue: deque = deque()
_queued: set[str] = set()
_retry_after: dict[str, float] = {}
_worker: asyncio.Task | None = None
_dz_next = 0.0


def _schedule(key: str, job: tuple) -> bool:
    if key in _queued:
        return True
    if len(_queue) >= QUEUE_MAX:
        return False
    t = _retry_after.get(key)
    if t is not None and time.monotonic() < t:
        return False
    _queue.append((key, job))
    _queued.add(key)
    _ensure_worker()
    return True


def _ensure_worker() -> None:
    global _worker
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    if _worker is not None and not _worker.done() and _worker.get_loop() is loop:
        return
    _worker = loop.create_task(_drain())


async def _dz_wait() -> None:
    global _dz_next
    now = time.monotonic()
    if _dz_next > now:
        await asyncio.sleep(_dz_next - now)
    _dz_next = time.monotonic() + DEEZER_JOB_INTERVAL


async def _run_job(job: tuple) -> None:
    kind = job[0]
    if kind == "mb":
        _mput("mb:" + _norm(job[1]), await _mb_fetch(job[1]))
    elif kind == "dzg":
        await _dz_wait()
        tk = _tkey(job[1], job[2])
        _mput(f"dzg:{tk[0]}\x1f{tk[1]}", await _deezer_track_genres(job[1], job[2]))
    elif kind == "related":
        await _dz_wait()
        rows = await _fetch_related(job[1])
        # The callers of related artists ask for their top tracks next (radio
        # arm D, the similar-artist fallback): queue those too, so one round of
        # background work is enough for the next request.
        for r in rows[:RELATED_TOP_PREFETCH]:
            if r.get("id") and _mem_get(_top, r["id"]) is None:
                _schedule("top:" + r["id"], ("top", r["name"], r["id"]))
    elif kind == "top":
        await _dz_wait()
        await _fetch_top(job[1], job[2])
    elif kind == "tag":
        await _dz_wait()
        await _tag_rows(job[1], allow_network=True)


async def _drain() -> None:
    done = 0
    try:
        while _queue:
            key, job = _queue.popleft()
            try:
                await _run_job(job)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                _retry_after[key] = time.monotonic() + RETRY_AFTER
                if len(_retry_after) > 2000:
                    now = time.monotonic()
                    for k in [k for k, t in _retry_after.items() if t < now]:
                        _retry_after.pop(k, None)
                logger.debug("musicmeta: %s lookup failed (%s)", job[0], type(e).__name__)
            finally:
                _queued.discard(key)
            done += 1
            if done % 20 == 0:
                await flush()
    finally:
        await flush()


def pending() -> int:
    return len(_queue)


# ── Merging ─────────────────────────────────────────────────────────
def _merge(sources: list[tuple[str, list[dict]]], limit: int) -> tuple[list[dict], str]:
    best: dict[str, int] = {}
    used: set[str] = set()
    for src, tags in sources:
        for t in tags:
            n = _norm(t.get("name"))
            if not n:
                continue
            used.add(src)
            c = int(t.get("count") or 0)
            if c > best.get(n, -1):
                best[n] = c
    ranked = sorted(best.items(), key=lambda kv: -kv[1])[:limit]
    return ([{"name": n, "count": c} for n, c in ranked],
            "+".join(sorted(used)) if used else "none")


# ── Public API (lastfm.py's shapes) ─────────────────────────────────
async def lookup_artist_tags(artist: str, limit: int = 10) -> dict:
    """{"tags", "src", "complete"} — complete=False means a source failed or is
    still being filled in the background, so the answer must not be cached as
    final."""
    ok, res = await _lastfm(lastfm.get_artist_top_tags, artist, limit, strict=True)
    if ok and res:
        return {"tags": res[:limit], "src": "artist", "complete": True}
    transient = not ok and lastfm_usable()
    await _ensure_index()
    mb, mb_done = mb_artist_tags_cached(artist)
    tags, src = _merge([("scene", scene_tags_for_artist(artist)), ("mb", mb)], limit)
    return {"tags": tags, "src": src, "complete": mb_done and not transient}


async def lookup_track_tags(track: str, artist: str, limit: int = 10, *,
                            free_only: bool = False) -> dict:
    """free_only: skip Last.fm (re-asking the free sources about a track that
    Last.fm already had nothing for)."""
    if free_only:
        ok, res = False, None
    else:
        ok, res = await _lastfm(lastfm.get_track_top_tags, track, artist, limit, strict=True)
    if ok and res:
        return {"tags": res[:limit], "src": "track", "complete": True}
    transient = not ok and not free_only and lastfm_usable()
    if ok and artist:
        ok2, res2 = await _lastfm(lastfm.get_artist_top_tags, artist, limit, strict=True)
        if ok2 and res2:
            return {"tags": res2[:limit], "src": "artist", "complete": True}
        transient = transient or (not ok2 and lastfm_usable())
    await _ensure_index()
    mb, mb_done = mb_artist_tags_cached(artist) if artist else ([], True)
    mb = [{"name": t["name"], "count": max(1, round(t["count"] * MB_TRACK_SCALE / 100))}
          for t in mb]
    dz, dz_done = deezer_genre_cached(track, artist)
    tags, src = _merge([("scene", scene_tags_for_track(track, artist)),
                        ("mb", mb), ("deezer", dz)], limit)
    return {"tags": tags, "src": src,
            "complete": mb_done and dz_done and not transient}


async def get_artist_top_tags(artist: str, limit: int = 10) -> list[dict]:
    return (await lookup_artist_tags(artist, limit))["tags"]


async def get_track_top_tags(track: str, artist: str, limit: int = 10) -> list[dict]:
    return (await lookup_track_tags(track, artist, limit))["tags"]


def _merge_ranked(a: list[dict], b: list[dict], key) -> list[dict]:
    """Union of two ranked lists by `key`. A row both sources found comes
    before every row only one found (agreement is the strongest evidence), with
    match = 1 - (1-ma)(1-mb); it keeps the first list's row (Deezer ids)."""
    merged: dict = {}
    hits: dict = {}
    order: list = []
    for rows in (a, b):
        seen: set = set()
        for r in rows:
            k = key(r)
            if not k or k in seen:
                continue
            seen.add(k)
            m = float(r.get("match") or 0)
            if k in merged:
                prev = merged[k]
                prev["match"] = round(1 - (1 - float(prev.get("match") or 0)) * (1 - m), 4)
                hits[k] += 1
            else:
                merged[k] = dict(r)
                hits[k] = 1
                order.append(k)
    order.sort(key=lambda k: (-hits[k], -float(merged[k].get("match") or 0)))  # stable
    return [merged[k] for k in order]


async def get_similar_artists(artist: str, limit: int = 20, *,
                              allow_network: bool = True) -> list[dict]:
    """Deezer related artists merged with YouTube Music's (cache-only: a YT
    miss is queued for ytradio's guarded background worker)."""
    from app.services import ytradio
    ok, res = await _lastfm(lastfm.get_similar_artists, artist, limit)
    if ok and res:
        return res
    cached = _mem_get(_related, _norm(artist))
    if cached is None:
        if not allow_network:
            _schedule("related:" + _norm(artist), ("related", artist))
            cached = []
        else:
            try:
                cached = await _fetch_related(artist)
            except Exception as e:
                logger.debug("musicmeta: related artists failed (%s)", type(e).__name__)
                cached = []
    yt = ytradio.related_cached(artist)
    return _merge_ranked(cached, yt, lambda r: _norm(r.get("name")))[:limit]


async def get_artist_top_tracks(artist: str, limit: int = 10, *, artist_id: str = "",
                                allow_network: bool = True) -> list[dict]:
    ok, res = await _lastfm(lastfm.get_artist_top_tracks, artist, limit)
    if ok and res:
        return res
    key = artist_id or "n:" + _norm(artist)
    cached = _mem_get(_top, key)
    if cached is None:
        if not allow_network:
            _schedule("top:" + key, ("top", artist, artist_id))
            return []
        try:
            cached = await _fetch_top(artist, artist_id)
        except Exception as e:
            logger.debug("musicmeta: artist top failed (%s)", type(e).__name__)
            return []
    return [dict(r) for r in cached[:limit]]


def _cooccur_similar(track: str, artist: str, limit: int) -> list[dict]:
    idx = _index()
    seed = _tkey(track, artist)
    pids = idx["track_pids"].get(seed)
    if not pids:
        return []
    counts: dict[tuple[str, str], int] = {}
    rows: dict[tuple[str, str], dict] = {}
    for pid in pids:
        for tk, row in idx["pid_tracks"].get(pid, ()):
            if tk == seed:
                continue
            counts[tk] = counts.get(tk, 0) + 1
            rows.setdefault(tk, row)
    # Damped by one: a seed found in a single playlist makes every co-member a
    # 1-of-1 match, which is weak evidence, not a perfect one.
    n = len(pids) + 1
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])[:limit]
    return [{
        "name": rows[k].get("name", ""), "artist": rows[k].get("artist", ""),
        "album": rows[k].get("album", ""), "image": rows[k].get("image", ""),
        "type": "track", "match": round(c / n, 4),
        "duration_ms": rows[k].get("duration_ms") or 0,
    } for k, c in ranked]


async def get_similar_tracks(track: str, artist: str, limit: int = 25) -> list[dict]:
    """Mined-playlist neighbours merged with the seed's YouTube Music radio.

    The YT half goes through ytradio's guards (cache first, the request's
    budget, never during a YouTube cool-down); a track both find ranks higher.
    """
    from app.services import ytradio
    ok, res = await _lastfm(lastfm.get_similar_tracks, track, artist, limit)
    if ok and res:
        return res
    await _ensure_index()
    co = _cooccur_similar(track, artist, max(limit, 50))
    yt = await ytradio.radio_for(track, artist)
    # Strict key: YouTube uploads "Rihanna - Diamonds (…)" and "Rihanna -
    # Umbrella (…)" by one uploader are two songs, not one.
    merged = _merge_ranked(co, yt, lambda r: _fkey(r.get("name"), r.get("artist"))
                           if r.get("name") else None)
    return merged[:limit]


# The Discover tag page takes any string. Mining one costs a playlist search
# plus a fetch per playlist and keeps their rows, so: a length cap, network
# only for terms the app knows (scene/genre vocabulary, Discover presets, the
# `discovery_genres` setting — everything the tag cloud offers), and a bound
# on what tag pages may keep in the co-occurrence cache.
TAG_MAX_LEN = 64
TAG_QUERY_MAX = 40       # tag-page queries kept (oldest evicted beyond)
TAG_ROWS_MAX = 20000     # rows in playlists only tag pages fetched


def tag_may_mine(tag: str) -> bool:
    n = _norm(tag)
    if not n or len(n) > TAG_MAX_LEN:
        return False
    return n in _known_terms() or n in {_norm(g) for g in cooccur.configured_genres()}


def _mark_tag_entry(key: str) -> None:
    """Flag a cooccur entry this tag page created (replaced, not mutated: a
    flush thread may be serialising the old dict)."""
    e = cooccur._cache.get(key)
    if isinstance(e, dict) and not e.get("tag"):
        cooccur._cache[key] = {**e, "tag": 1}
        cooccur._dirty += 1


def _bound_tag_entries() -> int:
    """Evict the oldest tag-page queries beyond TAG_QUERY_MAX / TAG_ROWS_MAX,
    with the tag-page playlists no remaining query lists. Entries the scene
    mining (anchors) wrote are never flagged, so never evicted here."""
    cache = cooccur._cache
    tagq = sorted(((k, v) for k, v in cache.items()
                   if k.startswith("q:") and isinstance(v, dict) and v.get("tag")),
                  key=lambda kv: kv[1].get("ts") or 0)
    tag_p = {k: len(v.get("tracks") or []) for k, v in cache.items()
             if k.startswith("p:") and isinstance(v, dict) and v.get("tag")}
    rows = sum(tag_p.values())
    if len(tagq) <= TAG_QUERY_MAX and rows <= TAG_ROWS_MAX:
        return 0
    refs: dict[str, int] = {}
    for k, v in cache.items():
        if k.startswith("q:") and isinstance(v, dict):
            for pl in v.get("playlists") or []:
                pk = f"p:{pl.get('id')}"
                refs[pk] = refs.get(pk, 0) + 1
    evicted = 0
    while tagq and (len(tagq) > TAG_QUERY_MAX or rows > TAG_ROWS_MAX):
        k, v = tagq.pop(0)
        cache.pop(k, None)
        evicted += 1
        for pl in v.get("playlists") or []:
            pk = f"p:{pl.get('id')}"
            refs[pk] = refs.get(pk, 1) - 1
            if refs[pk] <= 0 and pk in tag_p:
                rows -= tag_p.pop(pk)
                cache.pop(pk, None)
    cooccur._dirty += 1
    cooccur._gen += 1
    return evicted


_tag_inflight: dict[str, asyncio.Task] = {}


async def _tag_rows(tag: str, allow_network: bool) -> list[dict]:
    """Mined tracks for exactly this tag query, strongest co-occurrence first.

    An unknown tag answers from the cache only (usually: nothing). Concurrent
    mining of one tag (two clicks, a page and the background job) is one run."""
    q = (tag or "").strip().lower()
    if not q or len(q) > TAG_MAX_LEN:
        return []
    may_mine = tag_may_mine(q)
    if not (allow_network and may_mine):
        return await _tag_rows_run(q, False, may_mine)
    loop = asyncio.get_running_loop()
    task = _tag_inflight.get(q)
    if task is None or task.done() or task.get_loop() is not loop:
        task = loop.create_task(_tag_rows_run(q, True, True))
        _tag_inflight[q] = task

        def _gone(t, q=q):
            if _tag_inflight.get(q) is t:
                _tag_inflight.pop(q, None)
        task.add_done_callback(_gone)
    return await asyncio.shield(task)


async def _tag_rows_run(q: str, allow_network: bool, may_mine: bool) -> list[dict]:
    per = cooccur.DEFAULT_PER_QUERY
    qkey = f"q:{q}:{per}"
    if allow_network:
        was_fresh = cooccur._fresh(cooccur._cache.get(qkey), cooccur.QUERY_TTL)
        playlists = await cooccur._search_playlists(q, per)
        if not was_fresh:
            _mark_tag_entry(qkey)
    else:
        entry = cooccur._cache.get(qkey)
        playlists = (entry or {}).get("playlists") or []
        if may_mine and not cooccur._fresh(entry, cooccur.QUERY_TTL):
            _schedule("tag:" + q, ("tag", q))
    counts: dict[tuple[str, str], int] = {}
    tracks: dict[tuple[str, str], dict] = {}
    for pl in playlists[:cooccur.DEFAULT_MAX_PLAYLISTS]:
        pid = pl.get("id")
        if not pid:
            continue
        if allow_network:
            was_fresh = cooccur._fresh(cooccur._cache.get(f"p:{pid}"), cooccur.PLAYLIST_TTL)
            got = await cooccur._playlist_tracks(pid)
            if not was_fresh:
                _mark_tag_entry(f"p:{pid}")
        else:
            got = (cooccur._cache.get(f"p:{pid}") or {}).get("tracks") or []
        seen: set[tuple[str, str]] = set()
        for t in got:
            # Versions of one song ("Gypsy" / "Gypsy (Radio Edit)") are one row.
            k = _tkey(t.get("name"), t.get("artist"))
            if not k[0] or k in seen:
                continue
            seen.add(k)
            counts[k] = counts.get(k, 0) + 1
            tracks.setdefault(k, t)
    if allow_network:
        _bound_tag_entries()
        await cooccur.flush_async()
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])
    return [{**tracks[k], "co_count": c} for k, c in ranked]


def _page(rows: list, limit: int, page: int) -> list:
    start = max(0, (page - 1) * limit)
    return rows[start:start + limit]


async def get_tag_tracks(tag: str, limit: int = 20, page: int = 1, *,
                         allow_network: bool = True) -> list[dict]:
    ok, res = await _lastfm(lastfm.get_tag_tracks, tag, limit, page)
    if ok and res:
        return res
    rows = await _tag_rows(tag, allow_network)
    return [{
        "name": r.get("name", ""), "artist": r.get("artist", ""),
        "album": r.get("album", ""), "image": r.get("image", ""),
        "type": "track", "url": "", "listeners": 0, "co_count": r["co_count"],
        "duration_ms": r.get("duration_ms") or 0,
    } for r in _page(rows, limit, page)]


async def get_tag_artists(tag: str, limit: int = 20, page: int = 1, *,
                          allow_network: bool = True) -> list[dict]:
    ok, res = await _lastfm(lastfm.get_tag_artists, tag, limit, page)
    if ok and res:
        return res
    score: dict[str, int] = {}
    names: dict[str, str] = {}
    for r in await _tag_rows(tag, allow_network):
        name = primary_artist(r.get("artist"))
        k = _norm(name)
        if not k:
            continue
        score[k] = score.get(k, 0) + r["co_count"]
        names.setdefault(k, name)
    ranked = sorted(score.items(), key=lambda kv: -kv[1])
    # No artist picture in a mined row (only the album cover): the Discover
    # router's fill_missing_art supplies the portrait.
    return [{"name": names[k], "artist": names[k], "image": "", "type": "artist", "url": ""}
            for k, _ in _page(ranked, limit, page)]


async def get_tag_albums(tag: str, limit: int = 20, page: int = 1, *,
                         allow_network: bool = True) -> list[dict]:
    ok, res = await _lastfm(lastfm.get_tag_albums, tag, limit, page)
    if ok and res:
        return res
    score: dict[tuple[str, str], int] = {}
    rows: dict[tuple[str, str], dict] = {}
    for r in await _tag_rows(tag, allow_network):
        k = (_norm(r.get("album")), _norm(r.get("artist")))
        if not k[0]:
            continue
        score[k] = score.get(k, 0) + r["co_count"]
        rows.setdefault(k, r)
    ranked = sorted(score.items(), key=lambda kv: -kv[1])
    return [{"name": rows[k].get("album", ""), "artist": rows[k].get("artist", ""),
             "image": rows[k].get("image", ""), "type": "album", "url": ""}
            for k, _ in _page(ranked, limit, page)]


# Tags that name a nationality, a country or a role instead of a genre: a tile for
# them in the cloud opens a random mix. The cloud alone leaves them out; they stay
# known terms for the recommender and for a tag page opened by name.
CLOUD_STOP = frozenset((
    "all", "richard", "yandex music", "singer", "songwriter", "singer songwriter",
    "vocalist", "vocalists", "male vocalist", "male vocalists", "female vocalist",
    "female vocalists", "american", "australian", "austrian", "belgian", "british",
    "canadian", "cuban", "czech", "danish", "dutch", "english", "finnish", "french",
    "german", "greek", "hungarian", "icelandic", "irish", "italian", "japanese",
    "norwegian", "polish", "portuguese", "romanian", "russian", "scottish", "slovak",
    "spanish", "swedish", "swiss", "turkish", "ukrainian", "welsh",
    "usa", "uk", "united states", "united kingdom", "canada", "cuba", "czech republic",
    "france", "germany", "italy", "poland", "spain", "sweden", "zimbabwe",
))


def _cloud_key(tag: str) -> str:
    """One key for the spellings of one genre: "hip-hop" = "hip hop", "r&b" = "rnb"."""
    return " ".join(tag.replace("-", " ").replace("r&b", "rnb").split())


async def get_top_tags(limit: int = 50) -> list[dict]:
    """The tag cloud: the user's own world rather than Last.fm's global chart.

    Tags in the tag-vector cache (counted per track), scene queries in the
    co-occurrence cache (counted per mined track, known terms only) and the
    `discovery_genres` setting (always present).
    """
    ok, res = await _lastfm(lastfm.get_top_tags, limit)
    if ok and res:
        return res
    from app.services import tagvec
    tagvec._load()
    await _ensure_index()
    counts: dict[str, int] = {}
    for entry in tagvec._cache.values():
        for t in entry.get("t") or []:
            if t and t[0]:
                counts[t[0]] = counts.get(t[0], 0) + 1
    idx = _index()
    known = _known_terms()
    per_query: dict[str, set] = {}
    for pid, qs in idx["pid_queries"].items():
        for q in qs:
            if q in known:
                per_query.setdefault(q, set()).update(
                    tk for tk, _ in idx["pid_tracks"].get(pid, ()))
    for q, tks in per_query.items():
        counts[q] = counts.get(q, 0) + len(tks)
    # Only tags a click can open: the tag page mines nothing else (the same
    # rule as `tag_may_mine`, with the sets computed once).
    genres = {_norm(g) for g in cooccur.configured_genres()}

    def offered(n: str) -> bool:
        return bool(n) and len(n) <= TAG_MAX_LEN and (n in known or n in genres)

    # Spellings of one genre are one tile, under the most used spelling (each is a
    # known term, so it opens) and with that spelling's count. The user's own genres
    # are neither folded nor left out; another spelling of one is not added to it.
    picked: list[str] = []
    for g in cooccur.configured_genres():
        n = _norm(g)
        if offered(n) and n not in picked:
            picked.append(n)
            counts.setdefault(n, 0)
    seen = {_cloud_key(n) for n in picked}
    for n, _c in sorted(counts.items(), key=lambda kv: -kv[1]):
        if len(picked) >= limit:
            break
        k = _cloud_key(n)
        if k in seen or k in CLOUD_STOP or not offered(n):
            continue
        seen.add(k)
        picked.append(n)
    picked = picked[:max(limit, 0)]
    picked.sort(key=lambda n: -counts.get(n, 0))
    return [{"name": n, "count": counts.get(n, 0)} for n in picked]
