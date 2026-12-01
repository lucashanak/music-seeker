"""The "New from DJs you follow" feed, and the per-DJ uploads cache behind it.

A DJ's first page of uploads is remembered per (site, DJ) so that nothing the user
opens re-reads the sites: the follow check stores what it fetched (`fetch_and_store`), a DJ
page stores its first page, and the feed only ever READS the cache. A DJ with no fresh entry
is refreshed by ONE background task per user (a bounded few at a time, the yt-dlp
pools underneath still cap the processes), never inside the request: opening the feed
answers at once with what is known and says how many DJs are still being read
(`pending`: the stale ones plus whatever the running task has not finished), and the page
asks again a little later. Two users following the same DJ share one read (`_read`).

A failed read is remembered as well (`FAIL_TTL`), so a DJ whose site is down or
rate-limiting is not asked again on every open — except our own "pool busy" timeout, which
says nothing about the site and is simply retried on the next ask. Memory only: a restart
starts with an empty cache and refreshes in the background on the first open.

The feed shows what is NEW: dated uploads of the last `FEED_DAYS` days. A site that gives no
date (YouTube's flat listing) contributes at most `UNDATED_PER_DJ` rows, after the dated ones.
"""

import asyncio
import logging
import time
from datetime import date, timedelta

from app.services import mix_follows, mix_sources

logger = logging.getLogger(__name__)

FEED_TTL = 3 * 3600          # how old a DJ's uploads may be before the feed refreshes them
PAGE_TTL = 600               # a DJ page reuses a first page this fresh
FAIL_TTL = 900               # a failed read is not repeated sooner
MANUAL_MIN_AGE = 120         # "Refresh" skips DJs read less than this long ago
FEED_ITEMS = 30
PER_DJ = 5                   # one prolific DJ must not fill the feed
FEED_DAYS = 30               # "new" = uploaded within this many days
UNDATED_PER_DJ = 2
PARALLEL = mix_follows.PARALLEL_DJS
CACHE_MAX = 2000

# (source, user_id) -> {"at": monotonic, "items": [...], "done": bool|None} | {..., "error": "..."}
# `done`: the site's own answer said there is no page 2 (None = not known: filled by the follow check).
_cache: dict[tuple, dict] = {}
_running: dict[str, asyncio.Task] = {}
_todo: dict[str, set] = {}            # username -> DJs the running task has not finished
_inflight: dict[tuple, asyncio.Future] = {}


def _now() -> float:
    return time.monotonic()


def _store(key: tuple, entry: dict) -> None:
    if key not in _cache and len(_cache) >= CACHE_MAX:
        _cache.pop(min(_cache, key=lambda k: _cache[k]["at"]), None)
    _cache[key] = entry


def put(source: str, user_id: str, items: list[dict], done: bool | None = None) -> None:
    _store((source, user_id), {"at": _now(), "items": [dict(it) for it in items], "done": done})


def put_error(source: str, user_id: str, message: str) -> None:
    old = _cache.get((source, user_id)) or {}
    # Keep the items we had: an old feed beats an empty one.
    _store((source, user_id), {"at": _now(), "items": old.get("items") or [], "done": old.get("done"),
                               "error": message})


def get(source: str, user_id: str, max_age: float) -> list[dict] | None:
    """The cached first page if it was read successfully within `max_age` seconds."""
    e = _cache.get((source, user_id))
    if e and "error" not in e and _now() - e["at"] < max_age:
        return [dict(it) for it in e["items"]]
    return None


def get_page(source: str, user_id: str, max_age: float) -> tuple[list[dict], bool] | None:
    """(rows, done) of a cached first page whose `done` the SITE decided; None otherwise."""
    e = _cache.get((source, user_id))
    if e and "error" not in e and e.get("done") is not None and _now() - e["at"] < max_age:
        return [dict(it) for it in e["items"]], e["done"]
    return None


def clear() -> None:
    _cache.clear()
    _running.clear()
    _todo.clear()
    _inflight.clear()


async def fetch_and_store(source: str, user_id: str, limit: int, page: int = 1) -> list[dict]:
    """`mix_sources.uploads` that remembers a first page. The follow check fetches through this,
    so its 6-hourly read is what the feed shows."""
    items = await (mix_sources.uploads(source, user_id, limit) if page == 1
                   else mix_sources.uploads(source, user_id, limit, page))
    if page == 1 and limit == mix_follows.CHECK_LIMIT:
        put(source, user_id, items)
    return items


async def fetch_dj_page(source: str, user_id: str, limit: int, page: int) -> tuple[list[dict], bool]:
    """(rows, done) for the DJ page. `done` is the site's own answer — fewer entries than asked
    for — never the number of rows that survived parsing. A first page is remembered."""
    items, raw = await mix_sources.uploads_page(source, user_id, limit, page)
    done = raw < limit or page >= mix_sources.UPLOADS_MAX_PAGE
    if page == 1 and limit == mix_follows.CHECK_LIMIT:
        put(source, user_id, items, done)
    return items, done


async def _read(source: str, user_id: str) -> list[dict]:
    """One read of a DJ's first page, shared by everyone who asks for it at the same time."""
    key = (source, user_id)
    fut = _inflight.get(key)
    if fut is None:
        fut = _inflight[key] = asyncio.ensure_future(mix_sources.uploads(source, user_id, mix_follows.CHECK_LIMIT))
        fut.add_done_callback(lambda _f: _inflight.pop(key, None))
    return await asyncio.shield(fut)


def _stale(f: dict, manual: bool) -> bool:
    e = _cache.get((f["source"], f["user_id"]))
    if e is None:
        return True
    age = _now() - e["at"]
    if manual:
        return age >= MANUAL_MIN_AGE
    return age >= (FAIL_TTL if "error" in e else FEED_TTL)


def merge(follows: list[dict], today: date | None = None) -> list[dict]:
    """Recent uploads of the followed DJs, newest first, undated ones last. Per DJ: dated rows of
    the last FEED_DAYS days (at most PER_DJ) and at most UNDATED_PER_DJ undated ones; FEED_ITEMS in
    all. Pure over the cache."""
    cutoff = ((today or date.today()) - timedelta(days=FEED_DAYS)).isoformat()
    dated, undated = [], []
    for f in follows:
        e = _cache.get((f["source"], f["user_id"]))
        items = (e or {}).get("items") or []
        dated.extend(dict(it) for it in [i for i in items if i.get("date") and i["date"] >= cutoff][:PER_DJ])
        undated.extend(dict(it) for it in [i for i in items if not i.get("date")][:UNDATED_PER_DJ])
    dated.sort(key=lambda it: it["date"], reverse=True)
    seen, out = set(), []
    for it in dated + undated:
        if it["url"] in seen:
            continue
        seen.add(it["url"])
        out.append(it)
    return out[:FEED_ITEMS]


async def _refresh(username: str, follows: list[dict]) -> None:
    slots = asyncio.Semaphore(PARALLEL)
    todo = _todo[username] = {(f["source"], f["user_id"]) for f in follows}

    async def one(f):
        key = (f["source"], f["user_id"])
        async with slots:
            try:
                put(f["source"], f["user_id"], await _read(f["source"], f["user_id"]))
            except Exception as e:
                if str(e) != mix_sources.BUSY_TEXT:   # our pool was full: not the site's failure
                    put_error(f["source"], f["user_id"], mix_sources._err_text(e))
                logger.info("Feed read of %s/%s failed: %s", f["source"], f["user_id"], e)
            finally:
                todo.discard(key)

    try:
        await asyncio.gather(*(one(f) for f in follows))
    finally:
        _running.pop(username, None)
        _todo.pop(username, None)


def feed(username: str, manual: bool = False) -> dict:
    """The feed from the cache, starting a background refresh of what is stale. Never waits for a
    site. Must run inside the event loop (it creates the task)."""
    follows = mix_follows.get_follows(username)
    stale = [f for f in follows if _stale(f, manual)]
    task = _running.get(username)
    if stale and (task is None or task.done()):
        _running[username] = asyncio.create_task(_refresh(username, stale))
    # Still to be read: what is stale now plus what the running task has not finished — a poll
    # that is not a manual refresh must not think the manual one is over.
    pending = {(f["source"], f["user_id"]) for f in stale} | _todo.get(username, set())
    errors = {f"{f['source']}/{f['user_id']}": _cache[(f["source"], f["user_id"])]["error"]
              for f in follows if "error" in (_cache.get((f["source"], f["user_id"])) or {})}
    return {"items": merge(follows), "following": len(follows), "pending": len(pending), "errors": errors}
