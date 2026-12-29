"""YouTube Music as a recommendation source — guarded so it can never cost playback.

Probed 2026-12-07 from the production container: `search(filter="songs")` then
`get_watch_playlist(videoId, radio=True)` returns ~50 "radio" tracks that fit
this library's scene (kizomba remixes, zouk covers, Romanian pop around Carla's
Dreams) far better than Deezer's artist radio.

But YouTube has rate-limited this server twice (2026-11-02, 2026-11-05), and
while it does, NOTHING un-downloaded plays (see CLAUDE.md, "A track nobody owns
plays from YouTube"). Recommendations are a nicety; playback is not. So:

  * no call at all while `player.youtube_rate_limited()` — playback's own
    cool-down — is on;
  * an own breaker: an answer that looks like rate limiting or a bot check
    (429, "Sign in to confirm", consent redirect), or FAIL_LIMIT failures in a
    row, parks THIS source for PARK_SECONDS, logged once. It never touches the
    playback cool-down;
  * one call in flight, PACE seconds between calls, process-wide;
  * answers cached persistently (seed videoId, radio, related artists);
  * per request (`Budget`, a ContextVar set by radio.py's entry points): at most
    REQUEST_MAX_CALLS calls and REQUEST_BUDGET_S seconds of waiting, and only
    ONE seed may be waited for; every other miss goes to a bounded background
    queue and helps the NEXT request.

Rows: `artists[0].name` is the artist, the (video-ish) title the name. The
videoId is NOT kept: playback resolves by name + artist and cannot use it.
"""

import asyncio
import contextvars
import functools
import json
import logging
import os
import time
from collections import deque
from pathlib import Path

from app.services import jsonstore
from app.services import musicmeta
from app.services import search_providers

logger = logging.getLogger("musicseeker")

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
CACHE_FILE = DATA_DIR / "ytmusic_reco.json"

PACE = 2.0                  # seconds between two YT Music calls, process-wide
PARK_SECONDS = 30 * 60      # breaker: how long the source stays off
FAIL_LIMIT = 3              # failures in a row that park it too
REQUEST_MAX_CALLS = 3
REQUEST_BUDGET_S = 3.0
RADIO_LIMIT = 25            # get_watch_playlist(limit=25) answers ~50 tracks
QUEUE_MAX = 100
HOURLY_MAX = 300            # last fuse: calls per rolling hour, whatever else allows

RADIO_TTL = 72 * 3600       # ≥ 48 h
SEED_TTL = 30 * 24 * 3600
NEG_TTL = 48 * 3600         # "no such song" / "no such artist"
BAD_TTL = 6 * 3600          # an answer we could not read: not re-asked per request
RELATED_TTL = 7 * 24 * 3600
MAX_RADIO_ENTRIES = 500     # ~50 lean rows each; oldest dropped beyond this
MAX_SEED_ENTRIES = 3000     # a videoId each
MAX_RELATED_ENTRIES = 1000  # ~20 artist rows each

# What YouTube says when it has had enough of us (lower-cased substrings).
_BOT_MARKERS = ("429", "too many requests", "sign in to confirm", "not a bot",
                "consent.youtube", "consent.google", "unusual traffic", "captcha")


class Unavailable(Exception):
    """The source is parked, or playback's YouTube cool-down is on."""

# ── Per-request budget ──────────────────────────────────────────────
class Budget:
    def __init__(self, calls: int | None = None, seconds: float | None = None):
        self.calls = REQUEST_MAX_CALLS if calls is None else calls
        self.deadline = time.monotonic() + (REQUEST_BUDGET_S if seconds is None else seconds)
        self.waited = False

    def remaining(self) -> float:
        return self.deadline - time.monotonic()


_budget: contextvars.ContextVar[Budget | None] = contextvars.ContextVar(
    "ytmusic_budget", default=None)


def with_budget(fn):
    """Give one request its YT Music budget — unless an outer call already did
    (recommendations call get_radio_tracks per seed: one budget for all)."""
    @functools.wraps(fn)
    async def wrapper(*args, **kwargs):
        if _budget.get() is not None:
            return await fn(*args, **kwargs)
        token = _budget.set(Budget())
        try:
            return await fn(*args, **kwargs)
        finally:
            _budget.reset(token)
    return wrapper


# ── Breaker, pace, one in flight ────────────────────────────────────
_parked_until = 0.0
_fails = 0
_busy = False
_next_at = 0.0
_hour: deque = deque()      # monotonic stamps of the calls of the last hour


def _hourly_ok() -> bool:
    now = time.monotonic()
    while _hour and now - _hour[0] >= 3600:
        _hour.popleft()
    return len(_hour) < HOURLY_MAX


def usable() -> bool:
    if time.monotonic() < _parked_until or not _hourly_ok():
        return False
    from app.services import player  # heavy module; only its flag is needed
    return not player.youtube_rate_limited()


def _park(reason: str) -> None:
    global _parked_until
    first = time.monotonic() >= _parked_until
    _parked_until = time.monotonic() + PARK_SECONDS
    if first:
        logger.warning("YouTube Music recommendations parked for %d min (%s); "
                       "playback is not affected", PARK_SECONDS // 60, reason)


async def _call(fn, *args):
    """Run one blocking ytmusicapi call: paced, one at a time, breaker-aware."""
    global _busy, _next_at, _fails
    while True:
        if not usable():
            raise Unavailable()
        now = time.monotonic()
        if not _busy and now >= _next_at:
            break
        await asyncio.sleep(0.05 if _busy else max(0.01, _next_at - now))
    _busy = True
    _hour.append(time.monotonic())
    try:
        res = await asyncio.to_thread(fn, *args)
    except Exception as e:
        msg = str(e).lower()
        if any(m in msg for m in _BOT_MARKERS):
            _park("rate limited / bot check")
            _fails = 0
        else:
            _fails += 1
            if _fails >= FAIL_LIMIT:
                _park(f"{_fails} failures in a row")
                _fails = 0
        raise
    else:
        _fails = 0
        return res
    finally:
        _busy = False
        _next_at = time.monotonic() + PACE


_bad = 0  # unreadable answers in a row (a successful call does not reset it)


def _unreadable(what: str) -> None:
    """A call that succeeded but whose answer we could not read. FAIL_LIMIT of
    them in a row park the source like failures do: a changed response shape
    must not turn into one call per request."""
    global _bad
    _bad += 1
    logger.debug("ytradio: unreadable %s answer", what)
    if _bad >= FAIL_LIMIT:
        _park(f"{_bad} unreadable answers in a row")
        _bad = 0


def _readable() -> None:
    global _bad
    _bad = 0


def _client():
    return search_providers._get_ytmusic()


def _search_songs(query: str):
    return _client().search(query, filter="songs", limit=5)


def _watch(video_id: str):
    return _client().get_watch_playlist(videoId=video_id, radio=True, limit=RADIO_LIMIT)


def _search_artists(query: str):
    return _client().search(query, filter="artists", limit=5)


def _artist_page(browse_id: str):
    return _client().get_artist(browse_id)


# ── Persistent cache ────────────────────────────────────────────────
_c: dict[str, dict] = {}
_cloaded = False
_cdirty = 0


def _cload() -> None:
    global _c, _cloaded
    if _cloaded:
        return
    _cloaded = True
    try:
        if CACHE_FILE.exists():
            data = json.loads(CACHE_FILE.read_text())
            if isinstance(data, dict):
                _c = data
    except Exception as e:
        logger.warning("ytradio: cache load failed, starting empty (%s)", e)
        _c = {}


def _cget(key: str, ttl: float, neg_ttl: float = NEG_TTL) -> dict | None:
    _cload()
    e = _c.get(key)
    if not e:
        return None
    if e.get("bad"):
        limit = BAD_TTL
    elif not e.get("v") and not e.get("rows"):
        limit = neg_ttl
    else:
        limit = ttl
    age = time.time() - (e.get("ts") or 0)
    return e if age < limit else None


def _cput(key: str, **fields) -> None:
    global _cdirty
    _cload()
    _c[key] = {"ts": time.time(), **fields}
    _cdirty += 1


_saver = jsonstore.AtomicJsonFile(".ytmusic_reco.")
_CAPS = (("radio:", "MAX_RADIO_ENTRIES"), ("seed:", "MAX_SEED_ENTRIES"),
         ("related:", "MAX_RELATED_ENTRIES"))


def _trim() -> None:
    """Drop the oldest entries of each kind beyond its cap."""
    for prefix, cap_name in _CAPS:
        cap = globals()[cap_name]
        keys = [k for k in _c if k.startswith(prefix)]
        if len(keys) > cap:
            keys.sort(key=lambda k: _c[k].get("ts") or 0)
            for k in keys[:len(keys) - cap]:
                _c.pop(k, None)


async def flush() -> None:
    """Atomic write, serialised in a thread (jsonstore), never on the loop."""
    global _cdirty
    if not _cdirty:
        return
    _trim()
    n, _cdirty = _cdirty, 0
    try:
        await _saver.save(CACHE_FILE, _c)
    except Exception as e:
        _cdirty += n
        logger.warning("ytradio: cache flush failed (%s)", e)


# ── Normalisation ───────────────────────────────────────────────────
def _thumb(item: dict) -> str:
    thumbs = item.get("thumbnail") or item.get("thumbnails") or []
    return (thumbs[-1] or {}).get("url", "") if thumbs else ""


def _pick_seed(name: str, artist: str, results: list) -> str:
    """The videoId of THIS song by THIS artist, or "" (no guessing)."""
    # The whole credit counts too: "Tyler, The Creator" is one artist whose
    # name the ", " split cuts in two (" • " is the app's own join).
    want_a = {musicmeta._norm(musicmeta.primary_artist(artist)),
              musicmeta._norm((artist or "").split("•")[0])}
    # Brackets go, " - " stays: "Rihanna - Diamonds (…)" and "Rihanna -
    # Umbrella (…)" by one uploader are different songs.
    want_t = musicmeta._norm_title(musicmeta.clean_title(name), dash=False)
    for r in results or []:
        vid = r.get("videoId")
        if not vid:
            continue
        names = [musicmeta._norm(a.get("name")) for a in (r.get("artists") or [])]
        if not want_a & set(names):
            continue
        got_t = musicmeta._norm_title(musicmeta.clean_title(r.get("title")), dash=False)
        if got_t and (got_t == want_t or want_t in got_t or got_t in want_t):
            return vid
    return ""


def rows_from_watch(data: dict, seed_key: tuple[str, str] | None = None,
                    seed_vid: str = "") -> list[dict]:
    """Radio tracks as app rows: artist = first credited artist, name = the
    title without bracketed video noise ("Hello (Official Music Video)" is
    "Hello", so an owned or queued "Hello" is recognised; a remix bracket stays).

    Dropped: rows without a videoId, podcast episodes, rows without an artist,
    versions of the seed (same title outside brackets, same artist) and
    duplicates by the strict key (`musicmeta._fkey`). Raises on an answer of
    an unexpected shape.
    """
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    seed_loose = None
    if seed_key:
        seed_loose = (" ".join(musicmeta._TITLE_PAREN.sub("", seed_key[0]).split()), seed_key[1])
    for t in (data or {}).get("tracks") or []:
        vid = t.get("videoId")
        if not vid or vid == seed_vid:
            continue
        vtype = (t.get("videoType") or "").upper()
        if "PODCAST" in vtype or "EPISODE" in vtype:
            continue
        artists = t.get("artists") or []
        artist = (artists[0] or {}).get("name") if artists else ""
        raw = t.get("title") or ""
        name = musicmeta.clean_title(raw) or raw
        if not artist or not name:
            continue
        a = musicmeta._norm(musicmeta.primary_artist(artist))
        if seed_loose and (musicmeta._norm_title(name, dash=False), a) == seed_loose:
            continue
        k = musicmeta._fkey(name, artist)
        if k in seen:
            continue
        seen.add(k)
        # "via" lets radio.py count a YT Music row as ONE source ("ytmusic")
        # whichever arm carried it (it also reaches arm A through the facade's
        # similar tracks and the combined radio).
        out.append({"name": name, "artist": artist,
                    "album": (t.get("album") or {}).get("name", "") or "",
                    "image": _thumb(t), "type": "track", "via": "ytmusic",
                    "duration_ms": search_providers._parse_duration(t.get("length") or "")})
    for i, r in enumerate(out):
        r["match"] = round(max(0.2, 1.0 - i * 0.016), 3)
    return out


# ── Fill (network) ──────────────────────────────────────────────────
def _seed_key(tk: tuple[str, str]) -> str:
    return f"seed:{tk[0]}\x1f{tk[1]}"


def _spend(budget: Budget | None) -> bool:
    if budget is None:
        return True
    if budget.calls <= 0:
        return False
    budget.calls -= 1
    return True


async def _fill_radio(name: str, artist: str, budget: Budget | None) -> None:
    tk = musicmeta._fkey(name, artist)
    seed = _cget(_seed_key(tk), SEED_TTL)
    if seed is None:
        if not _spend(budget):
            _enqueue(("radio", name, artist))
            return
        found = await _call(_search_songs, f"{musicmeta.primary_artist(artist)} {name}")
        try:
            _cput(_seed_key(tk), v=_pick_seed(name, artist, found))
            _readable()
        except Exception:
            _unreadable("search")
            _cput(_seed_key(tk), v="", bad=1)
        seed = _c[_seed_key(tk)]
    vid = seed.get("v") or ""
    if not vid or _cget("radio:" + vid, RADIO_TTL) is not None:
        await flush()
        return
    if not _spend(budget):
        _enqueue(("radio", name, artist))
        await flush()
        return
    data = await _call(_watch, vid)
    try:
        _cput("radio:" + vid, rows=rows_from_watch(data, tk, vid))
        _readable()
    except Exception:
        _unreadable("radio")
        _cput("radio:" + vid, rows=[], bad=1)
    await flush()


async def _fill_related(artist: str) -> None:
    key = "related:" + musicmeta._norm(artist)
    want = musicmeta._norm(musicmeta.primary_artist(artist))
    found = await _call(_search_artists, musicmeta.primary_artist(artist))
    rows: list[dict] = []
    try:
        exact = [a["browseId"] for a in (found or [])
                 if musicmeta._norm(a.get("artist")) == want and a.get("browseId")]
    except Exception:
        exact = None
    if exact and len(exact) == 1:
        page = await _call(_artist_page, exact[0])  # its failures count in _call
        try:
            rel = ((page or {}).get("related") or {}).get("results") or []
            rows = [{"name": r.get("title", ""), "artist": r.get("title", ""),
                     "image": _thumb(r), "type": "artist",
                     "match": round(max(0.2, 1.0 - i * 0.04), 3)}
                    for i, r in enumerate(rel) if r.get("title")]
        except Exception:
            rows = None
    if exact is None or rows is None:
        _unreadable("artist")
        _cput(key, rows=[], bad=1)
    else:
        _cput(key, rows=rows)
        _readable()
    await flush()


# ── In-flight dedup and the background queue ───────────────────────
_inflight: dict[str, asyncio.Task] = {}
_queue: deque = deque()
_queued: set[str] = set()
_worker: asyncio.Task | None = None


def _live(task: asyncio.Task | None) -> bool:
    if task is None or task.done():
        return False
    try:
        return task.get_loop() is asyncio.get_running_loop()
    except RuntimeError:
        return False


def _start(key: str, coro) -> asyncio.Task:
    task = _inflight.get(key)
    if _live(task):
        coro.close()
        return task
    task = asyncio.get_running_loop().create_task(coro)
    _inflight[key] = task

    def _done(t, k=key):
        if _inflight.get(k) is t:
            _inflight.pop(k, None)
        if not t.cancelled() and t.exception() is not None:
            logger.debug("ytradio: %s failed (%s)", k, type(t.exception()).__name__)
    task.add_done_callback(_done)
    return task


def _job_key(job: tuple) -> str:
    if job[0] == "radio":
        tk = musicmeta._fkey(job[1], job[2])
        return f"radio:{tk[0]}\x1f{tk[1]}"
    return "related:" + musicmeta._norm(job[1])


def _enqueue(job: tuple) -> None:
    key = _job_key(job)
    if key not in _queued and len(_queue) < QUEUE_MAX:
        _queue.append(job)
        _queued.add(key)
    # Always, also for a duplicate or a full queue: a worker that ended must
    # never leave queued keys behind that nothing will ever run.
    _ensure_worker()


def _ensure_worker() -> None:
    global _worker
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    if _live(_worker):
        return
    _worker = loop.create_task(_drain())


async def _drain() -> None:
    try:
        while _queue and usable():
            job = _queue.popleft()
            key = _job_key(job)
            try:
                if job[0] == "radio":
                    task = _start(key, _fill_radio(job[1], job[2], None))
                else:
                    task = _start(key, _fill_related(job[1]))
                await task
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.debug("ytradio: background %s failed (%s)", job[0], type(e).__name__)
            finally:
                _queued.discard(key)
    finally:
        # Parked, cooling down, over the hourly fuse or cancelled: what is left
        # is dropped, not stranded. Requests queue their misses again, and a
        # burst of old work right after a park is what the park is against.
        if _queue:
            _queue.clear()
            _queued.clear()


def pending() -> int:
    return len(_queue)


# ── Public API ──────────────────────────────────────────────────────
def cached_radio(name: str, artist: str) -> list[dict] | None:
    """Cached radio rows; None when not known yet ([] = known: nothing)."""
    tk = musicmeta._fkey(name, artist)
    if not tk[0] or not tk[1]:
        return []
    seed = _cget(_seed_key(tk), SEED_TTL)
    if seed is None:
        return None
    vid = seed.get("v") or ""
    if not vid:
        return []
    radio = _cget("radio:" + vid, RADIO_TTL)
    return None if radio is None else [dict(r) for r in radio.get("rows") or []]


def _worth_waiting(tk: tuple[str, str], budget: Budget) -> bool:
    """May this request wait for this seed?

    Only the first miss of a request, only when the seed's videoId is already
    known (ONE call: a radio answer takes 1.0-1.7 s), and only when the pace
    lets that call start now-ish. An unresolved seed needs two calls PACE apart
    (~4.5 s): no request budget fits that, so waiting would only add ~3 s for
    nothing — it goes to the background and the next request has it.
    """
    if budget.waited or budget.calls < 1 or _busy:
        return False
    seed = _cget(_seed_key(tk), SEED_TTL)
    if seed is None or not seed.get("v"):
        return False
    pace_wait = max(0.0, _next_at - time.monotonic())
    return budget.remaining() - pace_wait > 0.5


async def radio_for(name: str, artist: str) -> list[dict]:
    """YT Music radio of one seed track. Never raises.

    Cache hit: no call. Miss: within the current request's budget, ONE seed
    whose videoId is known may be waited for (one call, ≤ the budget's
    seconds); anything else is queued for the background and answers [] now.
    """
    rows = cached_radio(name, artist)
    if rows is not None:
        return rows
    if not usable():
        return []
    tk = musicmeta._fkey(name, artist)
    key = f"radio:{tk[0]}\x1f{tk[1]}"
    budget = _budget.get()
    task = _inflight.get(key)
    try:
        if _live(task):
            # Another arm of this request (or the worker) is already on it.
            if budget is not None and budget.remaining() > 0:
                await asyncio.wait_for(asyncio.shield(task), budget.remaining())
        elif budget is not None and _worth_waiting(tk, budget):
            budget.waited = True
            task = _start(key, _fill_radio(name, artist, budget))
            await asyncio.wait_for(asyncio.shield(task), budget.remaining())
        else:
            _enqueue(("radio", name, artist))
    except (asyncio.TimeoutError, Unavailable):
        pass
    except Exception as e:
        logger.debug("ytradio: radio failed (%s)", type(e).__name__)
    return cached_radio(name, artist) or []


def related_cached(artist: str) -> list[dict]:
    """Cached related artists; a miss is queued (never awaited)."""
    key = "related:" + musicmeta._norm(artist)
    if not musicmeta._norm(artist):
        return []
    e = _cget(key, RELATED_TTL)
    if e is None:
        if usable():
            _enqueue(("related", artist))
        return []
    return [dict(r) for r in e.get("rows") or []]
