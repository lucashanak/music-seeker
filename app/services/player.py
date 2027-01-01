"""Audio streaming and queue persistence for the in-browser player."""
import asyncio
import glob
import json
import logging
import os
import re
import signal
import tempfile
import threading
import time
import unicodedata
from pathlib import Path

import httpx

from app.services import library, ytpick, ytcache

logger = logging.getLogger("musicseeker.player")

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
PLAYER_DIR = DATA_DIR / "player"
MUSIC_DIR = Path(os.environ.get("MUSIC_DIR", "/music"))

# In-memory cache for resolved YouTube stream URLs (4h TTL)
_url_cache: dict[str, tuple[dict, float]] = {}
_URL_TTL = 4 * 3600  # 4 hours
_URL_CACHE_MAX = 500  # bound memory — keys derive from user-supplied track/artist names

# ── Keeping YouTube willing to answer ────────────────────────────────────────
# Resolving one track that is not in the library costs a YouTube search plus up to five
# audio-URL extractions. Nothing used to remember a failure, so playing an album nobody
# owns ran that dance for every track, and the player's own retry and auto-advance ran
# it again. YouTube answers that volume with 429 and "Sign in to confirm you're not a
# bot", and from then on EVERY track that is not downloaded fails until the address
# cools down — measured on 2026-11-02, when a whole album resolved to 404 while the
# same queries worked again twenty minutes later.
#
# So: a track that just failed is not retried for a while, and an answer that says we
# are being rate-limited stops the YouTube arm outright until the cool-down passes.
# Both only ever skip the YouTube fallback — a local file or a Navidrome song is found
# before either is consulted, so a download landing mid-cool-down plays at once.
YT_FAIL_TTL = 300.0        # how long one track's failure is remembered
YT_GONE_TTL = 24 * 3600.0  # ... when YouTube itself says every upload of it is unavailable
YT_FAIL_MAX = 500          # bound: keys come from user-supplied names
YT_COOLDOWN = 300.0        # how long we stay off YouTube after a rate-limit answer
_yt_failed: dict[str, float] = {}
_yt_blocked_until = 0.0

# What YouTube says when it has had enough of us.
# ("Sign in to confirm your age" is about one video, not about us.)
_RATE_LIMITED = ("http error 429", "too many requests", "not a bot")


def youtube_rate_limited() -> bool:
    return time.monotonic() < _yt_blocked_until


def note_youtube_rate_limit(detail: str = "") -> None:
    global _yt_blocked_until
    first = not youtube_rate_limited()
    _yt_blocked_until = time.monotonic() + YT_COOLDOWN
    if first:
        logger.warning("YouTube is rate-limiting us; pausing the fallback for %ds. %s",
                       int(YT_COOLDOWN), detail[:200])


def _note_ytdlp_stderr(what: str, err: str) -> None:
    """Surface what yt-dlp actually said. It used to go to /dev/null, so a dead
    YouTube fallback showed up only as a bare 404 with no reason anywhere."""
    if not err:
        return
    low = err.lower()
    if any(m in low for m in _RATE_LIMITED):
        note_youtube_rate_limit(err.strip().splitlines()[-1] if err.strip() else "")
    else:
        # WARNING: INFO of this logger is not written out, and this line is the only
        # trace of why a track did not play. Bounded by the failure memory (YT_FAIL_TTL).
        logger.warning("yt-dlp %s: %s", what, err.strip().splitlines()[-1][:200] if err.strip() else "")


def _yt_recently_failed(key: str) -> bool:
    exp = _yt_failed.get(key)
    if exp is None:
        return False
    if exp <= time.monotonic():
        _yt_failed.pop(key, None)
        return False
    return True


def _note_yt_failure(key: str, ttl: float | None = None) -> None:
    now = time.monotonic()
    if len(_yt_failed) >= YT_FAIL_MAX:
        for k in [k for k, exp in _yt_failed.items() if exp <= now]:
            del _yt_failed[k]
        while _yt_failed and len(_yt_failed) >= YT_FAIL_MAX:
            _yt_failed.pop(next(iter(_yt_failed)))
    _yt_failed[key] = now + (YT_FAIL_TTL if ttl is None else ttl)

# On-disk temp cache size caps (bytes). Files are evicted oldest-first by mtime
# once a cache dir exceeds its cap, except files touched within EVICT_RECENCY_SEC.
NAV_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024   # ms-nav-cache (transcoded MP3 / FLAC)
BPM_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024   # ms-bpm-cache (FLAC for BPM analysis)
LOCAL_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024  # ms-local-cache (transcoded local FLAC→MP3)
OFFLINE_CACHE_MAX_BYTES = 200 * 1024 * 1024  # ms-offline-cache: each file is fetched once and forgotten
EVICT_RECENCY_SEC = 5 * 60  # never delete a file modified/accessed in the last 5 min


def touch_cache_file(path: str) -> None:
    """Record that a cache file was just chosen to be served.

    The eviction guard above trusts max(mtime, atime), but a `relatime` mount does not
    move atime on a read — so a file a deck is playing right now looked untouched and
    could be evicted, and the deck's next Range request then met a different
    representation (local) or a rebuild/404 (Navidrome/YouTube). Bump atime only and
    leave mtime as it is."""
    try:
        os.utime(path, (time.time(), os.stat(path).st_mtime))
    except OSError:
        pass


# Cache files a response is sending RIGHT NOW (path -> number of responses). A touch
# when a request starts protects a file for EVICT_RECENCY_SEC only, and a receiver
# playing a two-hour mix reads one GET for two hours: the file was unlinked under it,
# the open response survived, but the next seek (or resume after a pause) found no
# file and waited for a full re-download. Eviction now skips what is still being sent,
# and the end of a response counts as a touch, so a short pause keeps it too.
_serving: dict[str, int] = {}


def _serve_key(path: str) -> str:
    return os.path.normpath(os.path.abspath(path))


def serving_begin(path: str) -> None:
    k = _serve_key(path)
    _serving[k] = _serving.get(k, 0) + 1


def serving_end(path: str) -> None:
    k = _serve_key(path)
    n = _serving.get(k, 0) - 1
    if n > 0:
        _serving[k] = n
    else:
        _serving.pop(k, None)
    touch_cache_file(path)


def being_served(path: str) -> bool:
    return _serve_key(path) in _serving


def is_audio_response(resp) -> bool:
    """True when an upstream answer really carries audio. Subsonic reports errors as
    HTTP 200 with a JSON/XML body, which `raise_for_status()` lets through; writing
    that ~200-byte body into a cache would serve it as audio/mpeg until evicted."""
    ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
    # video/* and application/ogg are how some servers label m4a/ogg audio; the thing
    # to keep out is a text body (json/xml/html), not an unusual container.
    return (ctype.startswith(("audio/", "video/"))
            or ctype in ("application/octet-stream", "application/ogg"))


def evict_cache_dir(path: str, max_bytes: int, skip=None) -> None:
    """Best-effort LRU-ish sweep of an on-disk temp cache directory.

    When the directory's total size exceeds ``max_bytes``, delete files
    oldest-first (by mtime) until back under the cap. Any file modified or
    accessed within ``EVICT_RECENCY_SEC`` is skipped so we never remove a file
    that may be mid-stream or freshly written. This function must never raise:
    it runs after a cache write on the stream hot path, so all errors are
    swallowed and it simply gives up on anything it can't handle.
    """
    try:
        now = time.time()
        entries = []
        total = 0
        with os.scandir(path) as it:
            for entry in it:
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                total += st.st_size
                # Use the most recent of mtime/atime as the "last touched" time.
                last_touch = max(st.st_mtime, st.st_atime)
                entries.append((last_touch, st.st_size, entry.path))
        if total <= max_bytes:
            return
        # Oldest first.
        entries.sort(key=lambda e: e[0])
        for last_touch, size, fpath in entries:
            if total <= max_bytes:
                break
            if now - last_touch < EVICT_RECENCY_SEC:
                continue  # too recently touched — may be mid-stream/just-written
            if being_served(fpath):
                continue  # a response is still sending it (a long mix on a receiver)
            if skip is not None and skip(fpath):
                continue  # the caller keeps this one (a part of a set that is still in use)
            try:
                os.unlink(fpath)
                total -= size
            except OSError:
                # File vanished or is locked; ignore and keep sweeping.
                continue
    except Exception:
        # Sweep is opportunistic and must never break a stream response.
        pass


# Per-cache-target in-flight build locks. Pre-warm and the real stream GET can
# hit the same uncached song concurrently; without this both would transcode
# (double CPU). The lock serializes builds per key so the second caller reuses
# the first's result (double-checked existence inside the lock).
#
# Refcount design: _get_build_lock increments a per-key counter (synchronously,
# no await between ++ and store, so a plain int is safe in asyncio). The lock is
# only removed from the dict when the refcount reaches 0, preventing the race
# where locked() returns False between holder exit and waiter resume — which
# would cause a new caller to create a fresh lock and double-transcode.
_build_locks: dict[str, asyncio.Lock] = {}
_build_lock_refs: dict[str, int] = {}


def _get_build_lock(key: str) -> asyncio.Lock:
    lock = _build_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _build_locks[key] = lock
    _build_lock_refs[key] = _build_lock_refs.get(key, 0) + 1
    return lock


def _release_build_lock(key: str) -> None:
    """Decrement refcount; pop lock from the dict only when it reaches 0.
    This keeps the dict bounded while never orphaning a lock a waiter still
    holds — unlike a locked()-check which races between holder exit and waiter
    resume."""
    count = _build_lock_refs.get(key, 1) - 1
    if count <= 0:
        _build_locks.pop(key, None)
        _build_lock_refs.pop(key, None)
    else:
        _build_lock_refs[key] = count


def nfc(text: str) -> str:
    """One spelling for one title.

    The same track reaches us in two different Unicode spellings depending on where
    its metadata came from: "Divoká" arrives both precomposed and as "Divoka" plus a
    combining acute — measured in one album's worth of requests on 2026-11-05, where
    both forms appear side by side. Those are different bytes, so without folding them
    together they are two cache keys, two YouTube lookups and two downloads of the same
    song, and a file on disk (every one of the 3700 in the library is precomposed) does
    not match the decomposed spelling at all.
    """
    return unicodedata.normalize("NFC", text or "")


def _cache_key(name: str, artist: str) -> str:
    return f"{nfc(artist).lower().strip()}:{nfc(name).lower().strip()}"


def _cache_put(key: str, result: dict) -> None:
    """Store a resolved source, evicting the oldest entry when the cache is full."""
    if key not in _url_cache and len(_url_cache) >= _URL_CACHE_MAX:
        oldest = min(_url_cache, key=lambda k: _url_cache[k][1])
        _url_cache.pop(oldest, None)
    _url_cache[key] = (result, time.time())


def _sanitize(s: str) -> str:
    """Match downloader.py sanitization for filename lookup."""
    return re.sub(r'[/\\:*?"<>|]', '_', s).strip().rstrip('.')


# path -> time.monotonic() of the last request for it: who replaces a file (upgrade.py) waits
# until nobody is listening to it.
last_asked: dict[str, float] = {}


def _note_asked(result: dict) -> None:
    if result.get("source") == "local":
        if len(last_asked) > 5000:
            old = time.monotonic() - 3600
            for path in [p for p, at in last_asked.items() if at < old]:
                del last_asked[path]
        last_asked[result["path"]] = time.monotonic()


def _resolve_local_file(name: str, artist: str) -> dict | None:
    """Check if track exists as a downloaded file in any user's folder."""
    if not MUSIC_DIR.is_dir():
        return None
    safe_title = _sanitize(name) if name else ""
    safe_artist = _sanitize(artist) if artist else ""
    if not safe_title:
        return None
    # Generate title variants to handle different sanitization styles
    title_variants = {safe_title}
    # Also try with spaces instead of underscores (older downloads)
    alt = re.sub(r'[/\\:*?"<>|]', ' ', name).strip().rstrip('.')
    alt = re.sub(r'\s+', ' ', alt)  # collapse multiple spaces
    title_variants.add(alt)

    # Search across all user dirs: /music/{user}/{artist}/{album}/{title}.ext
    # Pass 1: match artist dir if exists. Pass 2: search all dirs (fallback).
    for broad_search in (False, True):
        for user_dir in MUSIC_DIR.iterdir():
            if not user_dir.is_dir() or user_dir.name.startswith('.'):
                continue
            if not broad_search and safe_artist:
                artist_dir = user_dir / safe_artist
                if not artist_dir.is_dir():
                    continue
                search_dirs = [artist_dir]
            else:
                search_dirs = [user_dir]
            for search_dir in search_dirs:
                for title in title_variants:
                    # A title like "Live [2024]" is a character class to rglob and
                    # would never match its own file; only the literal part is escaped.
                    pattern_title = glob.escape(title)
                    for ext in ("flac", "mp3", "opus", "m4a"):
                        for p in search_dir.rglob(f"{pattern_title}.{ext}"):
                            # Containment guard: never return a path outside MUSIC_DIR.
                            try:
                                p.resolve().relative_to(MUSIC_DIR.resolve())
                            except ValueError:
                                continue
                            return {"source": "local", "path": str(p)}
        if not safe_artist:
            break  # no point doing broad search again without artist
    return None


def find_track_file(name: str, artist: str) -> str | None:
    """Find the file path of a downloaded track. Returns path or None."""
    result = _resolve_local_file(name, artist)
    return result["path"] if result else None


def delete_track_file(name: str, artist: str) -> bool:
    """Delete a downloaded track file from disk."""
    path = find_track_file(name, artist)
    if not path:
        return False
    try:
        os.remove(path)
        # Clean up empty parent dirs
        parent = Path(path).parent
        while parent != MUSIC_DIR and parent.is_dir() and not any(parent.iterdir()):
            parent.rmdir()
            parent = parent.parent
        # Invalidate URL cache
        key = _cache_key(name, artist)
        _url_cache.pop(key, None)
        return True
    except Exception:
        return False


def delete_album_files(artist: str, album: str) -> int:
    """Delete all files for an album. Returns count of deleted files."""
    if not MUSIC_DIR.is_dir() or not artist or not album:
        return 0
    safe_artist = _sanitize(artist)
    deleted = 0
    for user_dir in MUSIC_DIR.iterdir():
        if not user_dir.is_dir() or user_dir.name.startswith('.'):
            continue
        artist_dir = user_dir / safe_artist
        if not artist_dir.is_dir():
            continue
        album_dir = artist_dir / _sanitize(album)
        if album_dir.is_dir():
            import shutil
            shutil.rmtree(album_dir)
            deleted += 1
        else:
            # Check for files matching album in subdirs
            for f in artist_dir.rglob("*"):
                if f.is_file() and _sanitize(album).lower() in f.parent.name.lower():
                    f.unlink()
                    deleted += 1
    # Clean up empty dirs
    for user_dir in MUSIC_DIR.iterdir():
        if not user_dir.is_dir() or user_dir.name.startswith('.'):
            continue
        artist_dir = user_dir / safe_artist
        if artist_dir.is_dir() and not any(artist_dir.iterdir()):
            artist_dir.rmdir()
    return deleted


async def resolve_stream(name: str, artist: str) -> dict | None:
    """Resolve a track to a streamable source. Local file > Navidrome > YouTube."""
    import asyncio
    # Fold the spelling once, here, so the cache key, the filename glob, the Navidrome
    # search and the YouTube query all agree on what this track is called.
    name, artist = nfc(name), nfc(artist)
    # Check cache first
    key = _cache_key(name, artist)
    cached = _url_cache.get(key)
    if cached and time.time() - cached[1] < _URL_TTL:
        _note_asked(cached[0])
        return cached[0]

    # Try local downloaded files first (run in thread pool — rglob blocks on NAS)
    loop = asyncio.get_event_loop()
    result = await loop.run_in_executor(None, _resolve_local_file, name, artist)
    if result:
        _note_asked(result)
        _cache_put(key, result)
        return result

    # Try Navidrome
    result = await _resolve_navidrome(name, artist)
    if result:
        _cache_put(key, result)
        return result

    # Already fetched from YouTube once: no lookup at all, also while YouTube refuses us.
    stored = await asyncio.to_thread(ytcache.find, name, artist)
    if stored:
        result = {"source": "youtube", "path": stored}
        _cache_put(key, result)
        return result

    # Fall back to YouTube — unless asking again is known to be pointless right now.
    if youtube_rate_limited() or _yt_recently_failed(key):
        return None
    try:
        result = await _resolve_youtube(name, artist)
    except NotOnYouTube:
        _note_yt_failure(key, YT_GONE_TTL)
        return None
    if result:
        _cache_put(key, result)
        return result

    _note_yt_failure(key)
    return None


async def resolve_owned(name: str, artist: str) -> dict | None:
    """resolve_stream without YouTube: None = the library does not hold it. A bulk caller must
    never spend the YouTube lookups playback lives on. Raises when Navidrome cannot say."""
    name, artist = nfc(name), nfc(artist)
    key = _cache_key(name, artist)
    cached = _url_cache.get(key)
    if cached and time.time() - cached[1] < _URL_TTL and cached[0].get("source") != "youtube":
        return cached[0]
    result = await asyncio.to_thread(_resolve_local_file, name, artist)
    if not result:
        song = await library.find_song(name, artist)
        if song and song.get("id"):
            result = _navidrome_result(song)
        elif await library.subsonic_error("ping") is not None:
            raise RuntimeError("Navidrome refused the lookup")
    if result:
        _cache_put(key, result)
    return result


async def _resolve_navidrome(name: str, artist: str) -> dict | None:
    """Check if track exists in Navidrome and return stream info."""
    try:
        song = await library.find_song(name, artist)
        return _navidrome_result(song) if song and song.get("id") else None
    except Exception:
        return None


def _navidrome_result(song: dict) -> dict:
    result = {"source": "navidrome", "song_id": song["id"]}
    raw_ext = nav_raw_ext(song)
    if raw_ext:
        result["raw_ext"] = raw_ext
    ext = nav_ext(song)
    if ext:
        result["ext"] = ext      # the original's own format — what a lossless stream sends
    return result


# Bounds on YouTube resolution. The deadline covers the whole attempt — search
# plus every candidate extraction — because the caller is a browser waiting to
# start playback: a lookup that takes longer than this has already failed as far
# as the listener is concerned, whatever it eventually returns.
YT_SEARCH_TIMEOUT = 15      # the one flat search request
YTM_TIMEOUT = 6             # the exact-match lookup on YouTube Music
YT_EXTRACT_TIMEOUT = 20     # a single candidate's audio URL
YT_RESOLVE_DEADLINE = 45    # everything, end to end


# Every extraction starts a deno next to yt-dlp, ~250 MB together. Without a cap, twenty
# tracks nobody owns asked for at once filled the 3 GB limit and the container was
# OOM-killed twice in two minutes (2026-12-25). The rest wait, YT_RESOLVE_DEADLINE at most.
YT_EXTRACT_PARALLEL = 4
_yt_extract_slots = asyncio.Semaphore(YT_EXTRACT_PARALLEL)


def _kill_group(proc) -> None:
    """Kill yt-dlp AND the deno it started: killing only the parent leaves deno running."""
    if proc.returncode is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


class NotOnYouTube(Exception):
    """Every upload found for a song is gone, by YouTube's own word (not a refusal of us)."""


_GONE = ("video unavailable", "not available", "private video", "has been removed", "no longer available")


async def _ytdlp_audio(target: str, timeout: float, gone: list | None = None) -> dict | None:
    """{"url", "ext", "video"} of the original audio of one video (or search expression), or
    None. An upload YouTube calls unavailable is added to `gone`.

    With no URL, what yt-dlp said is noted: YouTube can answer the search and refuse
    only the extraction (429 / "not a bot"), and that has to start the cool-down too.

    `-i` keeps yt-dlp going past entries it cannot extract. Skipping sets a
    non-zero exit status, so the exit code must NOT be the success test: what
    matters is whether a URL was printed.
    """
    try:
        await asyncio.wait_for(_yt_extract_slots.acquire(), timeout=YT_RESOLVE_DEADLINE)
    except asyncio.TimeoutError:
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            "yt-dlp", "-f", ytcache.FORMAT, "--print", "%(id)s\t%(acodec)s\t%(url)s", "-i",
            "--no-playlist", target,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            _kill_group(proc)
            await proc.wait()
            return None
        finally:
            _kill_group(proc)      # a cancelled request must not leave it running
    finally:
        _yt_extract_slots.release()
    for line in (stdout or b"").decode(errors="replace").splitlines():
        video, _, rest = line.strip().partition("\t")
        acodec, _, url = rest.partition("\t")
        if url.startswith("http"):
            return {"url": url, "ext": ytcache.ext_of(acodec), "video": video}
    err = (stderr or b"").decode(errors="replace")
    _note_ytdlp_stderr(f"extract {target[:80]}", err)
    low = err.lower()
    # "Requested format is not available" is yt-dlp failing at the extraction, not a dead video.
    if gone is not None and "try again" not in low and "requested format" not in low and any(m in low for m in _GONE):
        gone.append(target)
    return None


def _plain(title) -> str:
    return " ".join(re.findall(r"\w+", ytpick._fold(title or "").replace("'", "").replace("’", "")))


async def _ytmusic_match(name: str, artist: str) -> str | None:
    """Watch URL of the song YouTube Music lists under exactly this title and artist."""
    from app.services import ytradio
    if not artist or not ytradio.usable():
        return None
    try:
        found = await asyncio.wait_for(
            asyncio.to_thread(ytradio._search_songs, f"{artist} {name}"), timeout=YTM_TIMEOUT)
        # The same title to the letter first: a version ("… (Jazz Version)") is another
        # recording, which the reco matcher (made for finding a seed) would let through.
        same = [r for r in found or [] if _plain(r.get("title")) == _plain(name)]
        video_id = ytradio._pick_seed(name, artist, same)
    except Exception as e:
        logger.warning("YouTube Music lookup failed: %s", repr(e)[:200])
        return None
    return _watch_url(video_id)


async def _resolve_youtube(name: str, artist: str) -> dict | None:
    """Get a direct audio URL from YouTube via yt-dlp.

    One cheap flat search lists the top few matches, `ytpick` puts the ones that
    look like live/karaoke/cover variants last, and we extract them in that order
    until one plays. Taking *only* YouTube's first hit used to make tracks both
    unplayable and undownloadable whenever that upload was blocked — e.g.
    "Christina Aguilera - Loyal Brave True", where results 1, 2 and 5 answer
    "This video is not available", 3 resolves, and 4 is a live recording.

    Everything is bounded by `YT_RESOLVE_DEADLINE`, so a track nothing can
    resolve fails in a knowable time instead of walking the whole result list.
    """
    query = f"{artist} {name}" if artist else name
    deadline = time.monotonic() + YT_RESOLVE_DEADLINE
    bad = ytcache.rejected(name, artist)
    gone: list = []
    tried = 0

    async def attempt(url: str, timeout: float) -> dict | None:
        nonlocal tried
        tried += 1
        got = await _ytdlp_audio(url, timeout, gone)
        return {"source": "youtube", **got} if got else None

    try:
        # The video this song came from last time (its audio was evicted since), then
        # YouTube Music: it knows songs, not videos, and an exact title + artist match there
        # is the recording itself. The plain search often has it nowhere in its first five.
        known = ytcache.video(name, artist)
        seen = set()
        for find in ((lambda: asyncio.sleep(0, _watch_url(known))), (lambda: _ytmusic_match(name, artist))):
            url = await find()
            vid = (url or "").rsplit("=", 1)[-1]
            if not url or vid in bad or vid in seen:
                continue
            seen.add(vid)
            got = await attempt(url, YT_EXTRACT_TIMEOUT)
            if got:
                return got
            if youtube_rate_limited():
                return None
        candidates = await ytpick.search(
            query, limit=5, timeout=min(YT_SEARCH_TIMEOUT, YT_RESOLVE_DEADLINE),
            on_stderr=lambda err: _note_ytdlp_stderr(f"search {query[:60]}", err),
        )
        ranked = ytcache.last_choice(ytpick.rank(ytpick.drop_long(candidates, query), query), bad)
        for cand in ranked:
            left = deadline - time.monotonic()
            if left <= 1 or youtube_rate_limited():
                return None     # refused: the other uploads would only be refused too
            if cand["id"] in seen:
                continue
            got = await attempt(cand["url"], min(YT_EXTRACT_TIMEOUT, left))
            if got:
                return got
        if not candidates and not youtube_rate_limited():
            # The search itself failed (yt-dlp change, network hiccup). Fall back
            # to letting yt-dlp search and extract in one go — no title ranking,
            # but better than reporting the track unplayable.
            left = deadline - time.monotonic()
            if left > 1:
                return await attempt(f"ytsearch5:{query}", left)
    except Exception:
        return None
    if ranked and len(gone) == tried:
        raise NotOnYouTube(query)
    return None


def _watch_url(video_id: str) -> str | None:
    return f"https://www.youtube.com/watch?v={video_id}" if video_id else None


async def stream_local_file(file_path: str):
    """Stream a local audio file, transcoding to MP3 if needed via ffmpeg."""
    ext = Path(file_path).suffix.lower()
    if ext == ".mp3":
        # Stream MP3 directly without transcoding
        with open(file_path, "rb") as f:
            while True:
                chunk = f.read(8192)
                if not chunk:
                    break
                yield chunk
    else:
        # Transcode to MP3 via ffmpeg
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-i", file_path,
            "-f", "mp3", "-ab", "192k", "-vn",
            "-y", "pipe:1",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            while True:
                chunk = await proc.stdout.read(8192)
                if not chunk:
                    break
                yield chunk
        finally:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()


# A Navidrome song that is already compact and plays in every browser is fetched AS IT
# IS (`format=raw`), not as a 320k MP3. The transcode made such a file bigger, and for a
# long one it never finished in time: a 2 h 24 min AAC set (172 MB as MP3) took minutes
# to transcode, the client gave up after 45 s and the track "would not play" — measured
# on production 2026-11-17. A raw copy of the same file arrives in a second or two.
# ALAC hides in .m4a too and no browser but Safari decodes it; its bitrate gives it away.
_NAV_RAW_EXT = {"mp3", "m4a", "aac"}


def nav_raw_ext(song: dict) -> str | None:
    """Suffix under which this Subsonic song can be served untouched, or None."""
    ext = str(song.get("suffix") or "").lower()
    if ext not in _NAV_RAW_EXT:
        return None
    try:
        if int(song.get("bitRate") or 0) > 400:      # lossless in a lossy-looking container
            return None
    except (TypeError, ValueError):
        return None
    return ext


def nav_ext(song: dict) -> str | None:
    """The song's own file suffix (lower case), or None. It ends up in a cache file
    name, so anything but a short alphanumeric suffix is ignored."""
    ext = str(song.get("suffix") or "").lower()
    return ext if re.fullmatch(r"[a-z0-9]{1,5}", ext) else None


# A lossless request (the DLNA cast) gets the song's ORIGINAL bytes. Only a FLAC may be
# stored and served as <id>.flac: an m4a/mp3/opus original used to land there and went
# out as audio/flac — in the HTTP answer and in the DIDL — which a renderer may refuse.
# These originals are fetched with format=raw into <id>.raw.<ext> (the same file the
# deck's raw path uses for mp3/m4a/aac: the same bytes) and served with their own type.
# Anything else (flac, unknown, no suffix) keeps the old <id>.flac.
_NAV_LOSSLESS_RAW_EXT = {"mp3", "m4a", "mp4", "aac", "wav", "aif", "aiff"}

_EXT_MIME = {"flac": "audio/flac", "opus": "audio/ogg", "ogg": "audio/ogg", "oga": "audio/ogg",
             "m4a": "audio/mp4", "mp4": "audio/mp4", "aac": "audio/aac", "wav": "audio/wav",
             "aif": "audio/aiff", "aiff": "audio/aiff"}


def mime_for_path(path: str) -> str:
    """Content-Type the stream endpoint answers for a file, by its extension."""
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    return _EXT_MIME.get(ext, "audio/mpeg")


def nav_cache_target(song_id: str, lossless: bool = False, raw_ext: str | None = None,
                     ext: str | None = None) -> tuple[str, dict]:
    """(cache file, Subsonic stream params) for this song — ONE place, so the builder,
    the "is it finished" check and the router's progressive follower agree.

    Whichever representation is ALREADY on disk wins, raw first: the BPM analysis
    builds the MP3 for the same song id on its own schedule, and a stream URL must not
    change which bytes it serves because a second file happened to appear.

    `ext` is the song's own suffix (resolve_stream's `ext`); only a lossless request
    reads it. A lossless target depends on nothing on disk, so it never changes."""
    cache_dir = os.path.join(tempfile.gettempdir(), "ms-nav-cache")
    # Opus goes out as MP3 also when the original is asked for: receivers refuse it.
    if lossless and not is_opus(f"x.{ext or raw_ext}"):
        orig = ext or raw_ext
        if orig in _NAV_LOSSLESS_RAW_EXT:
            return (os.path.join(cache_dir, f"{song_id}.raw.{orig}"),
                    library._params(id=song_id, format="raw"))
        return os.path.join(cache_dir, f"{song_id}.flac"), library._params(id=song_id)
    mp3 = os.path.join(cache_dir, f"{song_id}.mp3")
    if raw_ext in _NAV_RAW_EXT:
        raw = os.path.join(cache_dir, f"{song_id}.raw.{raw_ext}")
        have_raw = os.path.exists(raw) and os.path.getsize(raw) > 0
        have_mp3 = os.path.exists(mp3) and os.path.getsize(mp3) > 0
        if have_raw or not have_mp3:
            return raw, library._params(id=song_id, format="raw")
    return mp3, library._params(id=song_id, format="mp3", maxBitRate=320)


def navidrome_cache_path(song_id: str, lossless: bool = False, raw_ext: str | None = None,
                         ext: str | None = None) -> str | None:
    """The finished Navidrome cache file for this song, or None. Never builds."""
    p, _ = nav_cache_target(song_id, lossless, raw_ext, ext)
    return p if os.path.exists(p) and os.path.getsize(p) > 0 else None


def navidrome_stream_mime(res: dict, lossless: bool = False) -> str:
    """The Content-Type GET /api/player/stream answers for this Navidrome resolution
    (a resolve_stream result with source "navidrome"). For the DIDL of a cast, so the
    renderer is told the type it will really get. Never builds or fetches anything."""
    path, _ = nav_cache_target(res["song_id"], lossless, res.get("raw_ext"), res.get("ext"))
    return mime_for_path(path)


def _fresh_tmp(tmp_path: str) -> None:
    """A build always starts on a NEW inode. A .tmp left by a killed process would
    otherwise be truncated and rewritten in place, and a follower already reading it
    (follow_build) would splice the old bytes onto the new file."""
    try:
        os.unlink(tmp_path)
    except OSError:
        pass


def cached_resolution(name: str, artist: str) -> dict | None:
    """What this track is ALREADY resolved to, or None. Never resolves — a caller that
    only wants to know about a finished file must not be able to start a lookup."""
    hit = _url_cache.get(_cache_key(nfc(name), nfc(artist)))
    return hit[0] if hit else None


def youtube_refusing(name: str, artist: str) -> bool:
    """YouTube is parked, or this very track just failed there."""
    return youtube_rate_limited() or _yt_recently_failed(_cache_key(nfc(name), nfc(artist)))


_duration_memo: dict[tuple, float] = {}


def audio_duration(path: str) -> float | None:
    """Length in seconds of a finished audio file, read from the file itself."""
    try:
        st = os.stat(path)
        key = (path, st.st_size, st.st_mtime_ns)
        if key in _duration_memo:
            return _duration_memo[key]
        import mutagen
        f = mutagen.File(path)
        dur = float(f.info.length) if f is not None and f.info and f.info.length else None
        if dur and dur > 0:
            if len(_duration_memo) > 2000:
                _duration_memo.clear()
            _duration_memo[key] = dur
            return dur
    except Exception:
        pass
    return None


async def follow_build(task: "asyncio.Task", cache_path: str):
    """Serve a cache file WHILE it is being built: the bytes written so far, then each
    new one as it lands, until the build task finishes.

    A track that is not on disk (Navidrome-only, YouTube) used to send nothing until
    its whole file had been fetched and transcoded — 5 to 30 s of silence with a deck
    that looked frozen, which the stall watchdog then skipped. The build writes to
    `<cache>.tmp` and renames it when done; a rename keeps the inode, so one open file
    descriptor follows the file across it.

    The build runs as its own task and outlives this response: a listener who skips
    away still leaves a finished cache file behind for the next play. If the build
    FAILS, this raises — the connection is cut rather than closed cleanly, so the
    client sees an error and not a track that just happens to be short."""
    tmp = cache_path + ".tmp"
    f = None
    serving_begin(cache_path)       # a deck can follow a long build for its whole length
    try:
        while f is None:
            for p in (tmp, cache_path):
                try:
                    f = open(p, "rb")
                    break
                except OSError:
                    continue
            if f is None:
                if task.done():
                    raise RuntimeError("stream build produced no file")
                await asyncio.sleep(0.1)
        while True:
            chunk = f.read(65536)
            if chunk:
                yield chunk
                continue
            if task.done():
                chunk = f.read(65536)   # whatever landed between the read and the check
                if chunk:
                    yield chunk
                    continue
                if task.cancelled() or task.exception() or not task.result():
                    raise RuntimeError("stream build failed")
                # The file we followed must BE the file that was finished. When the
                # build we latched onto failed and a second one (waiting on the same
                # lock) then succeeded, our descriptor is the first one's unlinked
                # .tmp: we would end cleanly, half-way through the song.
                try:
                    same = os.fstat(f.fileno()).st_ino == os.stat(task.result()).st_ino
                except OSError:
                    same = False
                if not same:
                    raise RuntimeError("followed a build that was replaced")
                return
            await asyncio.sleep(0.15)
    finally:
        if f is not None:
            f.close()
        serving_end(cache_path)


async def cache_navidrome_stream(song_id: str, lossless: bool = False, raw_ext: str | None = None,
                                 ext: str | None = None) -> str | None:
    """Download Navidrome stream to temp file and return path.
    Cached files enable Content-Length, Range requests, and correct duration."""
    import tempfile
    cache_dir = os.path.join(tempfile.gettempdir(), "ms-nav-cache")
    os.makedirs(cache_dir, exist_ok=True)
    try:
        os.chmod(cache_dir, 0o700)  # keep cached audio private to the app user
    except OSError:
        pass
    cache_path, params = nav_cache_target(song_id, lossless, raw_ext, ext)
    if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
        return cache_path
    # Serialize per-target so a concurrent pre-warm + stream GET don't both
    # transcode. Re-check existence inside the lock (double-checked locking):
    # the second caller reuses the first build's result.
    lock_key = f"nav:{cache_path}"
    lock = _get_build_lock(lock_key)
    try:
        async with lock:
            if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
                return cache_path
            url = f"{library.NAVIDROME_URL}/rest/stream"
            try:
                async with httpx.AsyncClient(timeout=120, follow_redirects=True) as client:
                    async with client.stream("GET", url, params=params) as resp:
                        resp.raise_for_status()
                        if not is_audio_response(resp):
                            logger.warning("Navidrome answered song %s with %r, not audio — not caching",
                                           song_id, resp.headers.get("content-type"))
                            return None
                        _fresh_tmp(cache_path + ".tmp")
                        with open(cache_path + ".tmp", "wb") as f:
                            async for chunk in resp.aiter_bytes(8192):
                                f.write(chunk)
                os.rename(cache_path + ".tmp", cache_path)
                evict_cache_dir(cache_dir, NAV_CACHE_MAX_BYTES)
                return cache_path
            except Exception:
                # Cleanup partial file
                for p in (cache_path + ".tmp", cache_path):
                    if os.path.exists(p):
                        os.unlink(p)
                return None
    finally:
        _release_build_lock(lock_key)


# ── Raw-representation pins (local files) ──
# One stream URL must keep answering with the SAME file for as long as a playback
# of it can still be in flight. The local path would otherwise flip mid-track: a
# cold GET answers with the raw FLAC (e.g. 27 MB) while the background transcode
# builds a 320k MP3 (9 MB) that the SAME URL starts serving ~3s later. When the
# browser then comes back with `Range: bytes=21797613-` to finish the track, that
# offset does not exist in the now-current MP3 → 416, and no more audio data ever
# arrives. The FLAC's STREAMINFO already told the decoder the full duration, so
# the timeline keeps running to the end over silence — the track audibly cuts out
# somewhere in its last stretch. `_prewarmFirst()` (upnext.js) prewarms the track
# it is about to play, so this raced every cold local play, not just rare ones.
#
# Fix: once raw has been served for a path, keep serving raw until the pin lapses.
# Every raw response refreshes the pin, so a play in progress can never have the
# file swapped underneath it. The cached MP3 takes over on the next play that
# starts more than RAW_PIN_SEC after the last raw byte was served.
# A pin belongs to the clients of one format: those playing Opus and those playing MP3 ask
# under different URLs, and one's cold start must not turn the other's running stream into FLAC.
_raw_pins: dict[tuple[str, int], float] = {}
RAW_PIN_SEC = 15 * 60  # comfortably longer than the longest single track


def pin_raw_local(path: str, opus: int = 0) -> None:
    """Mark *path* as currently being served raw (refreshes an existing pin)."""
    now = time.time()
    _raw_pins[(path, opus)] = now + RAW_PIN_SEC
    if len(_raw_pins) > 64:  # opportunistic prune — keeps the dict bounded
        for p, expiry in list(_raw_pins.items()):
            if expiry <= now:
                _raw_pins.pop(p, None)


def raw_pinned(path: str, opus: int | None = None) -> bool:
    """True while *path* must keep being served raw (see pin_raw_local); None = to anybody."""
    now = time.time()
    return any(_raw_pins.get((path, o), 0) > now for o in ((0, 1, 2) if opus is None else (opus,)))


def local_transcode_cache_path(path: str, opus: int = 0) -> str | None:
    """Where the transcoded MP3 (or the Opus, for a client that plays it) for *path* lives (it may not exist). The ONE place the
    key is derived — sha1(abspath + mtime) — so the cache code and the tag-write
    carry-over below cannot drift apart. None when the source cannot be stat'ed."""
    import hashlib
    try:
        abspath = os.path.abspath(path)
        mtime = os.path.getmtime(path)
    except OSError:
        return None
    key = hashlib.sha1(f"{abspath}{mtime}".encode()).hexdigest()
    return os.path.join(tempfile.gettempdir(), "ms-local-cache", f"{key}.{('mp3', 'opus', 'm4a')[opus]}")


# Local files that are ALREADY compact and that every browser plays are served as they
# are. The 320k MP3 transcode exists to shrink a 28 MB FLAC into a 9 MB prefetch blob;
# applied to an .m4a it made the file BIGGER, and for an hour-long mix it could not
# even finish — every play and every prewarm burned its whole ffmpeg timeout and then
# served the raw file anyway.
_SERVE_RAW_EXT = {"mp3", "m4a", "aac", "mp4"}


_alac_memo: dict[tuple, bool] = {}


def _is_alac(path: str) -> bool:
    """An .m4a can hold ALAC (lossless) instead of AAC. Chrome and Firefox cannot decode
    it, and it is as bulky as FLAC — it wants the transcode like any lossless file."""
    try:
        st = os.stat(path)
        key = (path, st.st_size, st.st_mtime_ns)
        if key not in _alac_memo:
            from mutagen.mp4 import MP4
            if len(_alac_memo) > 2000:
                _alac_memo.clear()
            _alac_memo[key] = (MP4(path).info.codec or "").lower().startswith("alac")
        return _alac_memo[key]
    except Exception:
        return False


def is_opus(path: str) -> bool:
    return path.lower().endswith((".opus", ".ogg", ".oga"))


_transcodes: set = set()


async def playable_file(path: str, opus: bool) -> str | None:
    """The file to send for *path*: itself, or the MP3 made from it for a client that did not
    say it plays Ogg Opus (`opus=1`): WebKit, a receiver, a page older than this."""
    if opus or not is_opus(path):
        return path
    # Its own task: a client that gives up on an hour-long file finds it ready next time.
    task = asyncio.create_task(cache_local_transcode(path))
    _transcodes.add(task)
    task.add_done_callback(_transcodes.discard)
    return await asyncio.shield(task)


async def boxed(path: str | None, opus: int, bulk: bool = False, source: str | None = None) -> str | None:
    """`opus=2` (WebKit): the same Opus in an MP4 instead of Ogg, copied, not encoded again.
    macOS only estimates the length of an Ogg and stops there: 1.5-6 s of the end were cut.
    Kept under the key of *source* (the FLAC the Opus was made from), so that it is found, and carried
    over a tag write, without the Opus in between."""
    if int(opus) != 2 or not path or not is_opus(path):
        return path
    out = local_transcode_cache_path(source or path, 2)
    if not out:
        return None
    cache_dir = os.path.join(tempfile.gettempdir(), "ms-offline-cache" if bulk else "ms-local-cache")
    os.makedirs(cache_dir, exist_ok=True)
    out = os.path.join(cache_dir, os.path.basename(out))
    lock = _get_build_lock(f"box:{out}")
    try:
        async with lock:
            if os.path.exists(out) and os.path.getsize(out) > 0:
                touch_cache_file(out)
                return out
            tmp, proc = f"{out}.tmp", None
            try:
                proc = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-v", "error", "-i", path, "-vn", "-c:a", "copy", "-map_metadata", "-1",
                    "-fflags", "+bitexact", "-movflags", "+faststart", "-f", "mp4", "-y", tmp,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                await asyncio.wait_for(proc.wait(), timeout=120)
                if proc.returncode == 0 and os.path.getsize(tmp) > 0:
                    os.replace(tmp, out)
                    evict_cache_dir(cache_dir, OFFLINE_CACHE_MAX_BYTES if bulk else LOCAL_CACHE_MAX_BYTES)
                    return out
            except (OSError, asyncio.TimeoutError) as e:
                logger.warning("Opus to MP4 failed for %s: %s", path, e)
            finally:
                if proc is not None and proc.returncode is None:
                    proc.kill()
                    await proc.wait()
                if os.path.exists(tmp):
                    os.unlink(tmp)
            return None
    finally:
        _release_build_lock(f"box:{out}")


def sent_mime(res: dict) -> str:
    """Content-Type a cast (lossless, no `opus=1`) gets for a local or YouTube resolution."""
    path = res.get("path") or f"x.{res.get('ext') or 'mp3'}"
    return "audio/mpeg" if is_opus(path) else mime_for_path(path)


def wants_local_transcode(path: str) -> bool:
    ext = path.rsplit(".", 1)[-1].lower() if "." in path else ""
    if ext not in _SERVE_RAW_EXT:
        return True
    return ext in ("m4a", "mp4") and _is_alac(path)


def local_transcode_timeout(path: str) -> float:
    """20 s was enough for a 4-minute FLAC on an idle box and for nothing longer: a
    killed encode leaves no cache, so the next play is cold again — forever. Scale
    with the input instead (≈0.75 s per MB, measured headroom ×2), capped. Opus is ten times
    smaller per minute: there the length counts (an hour took ~80 s on production's CPU)."""
    if is_opus(path):
        return min(900.0, 30.0 + (audio_duration(path) or 600) / 15)
    try:
        mb = os.path.getsize(path) / 1e6
    except OSError:
        mb = 0
    return min(300.0, 20.0 + 0.75 * mb)


def carry_local_transcode(old_cache_path: str | None, path: str) -> None:
    """Re-key a cached transcode after *path* was rewritten in place (new mtime).

    A tag write does not change the audio, but the mtime in the key makes the old MP3
    unfindable: the next Range request on the SAME stream URL then got raw FLAC bytes
    while the browser was mid-way through decoding the MP3. Call with the path taken
    BEFORE the rewrite. Never raises."""
    try:
        for opus in (0, 1, 2):
            old = old_cache_path and os.path.splitext(old_cache_path)[0] + (".mp3", ".opus", ".m4a")[opus]
            new = local_transcode_cache_path(path, opus)
            if old and new and new != old and os.path.exists(old):
                os.replace(old, new)
                touch_cache_file(new)  # in use right now — not the next file to evict
    except Exception:
        pass


def local_transcode_cached_path(path: str, opus: int = 0) -> str | None:
    """Return the ms-local-cache path for *path* IFF it already exists and is
    non-empty. Never builds, never awaits — safe to call from HEAD or the GET
    fast path to decide whether to serve the cached MP3 or fall through to
    progressive streaming."""
    cache_path = local_transcode_cache_path(path, opus)
    if cache_path and os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
        return cache_path
    return None


async def cache_local_transcode(path: str, bulk: bool = False, opus: int = 0) -> str | None:
    """Transcode a local non-MP3 file (e.g. FLAC) to a cached 320k MP3 and return
    its path. Mirrors cache_navidrome_stream: keyed by sha1(abspath + mtime) so a
    re-downloaded/re-tagged file re-transcodes, uses the per-target in-flight build
    lock + double-checked existence (so prefetch×3 + prewarm + the real GET collapse
    to a single ffmpeg run), writes atomically (.tmp then os.rename), and evicts the
    cache dir after the rename. Returns None on failure (caller falls back to raw).
    `bulk` (offline downloads) builds into a small cache of its own: hundreds of tracks
    nobody is playing here must not push out the ones made ready for playback.
    `opus`: Opus 160k instead, half the size and quicker to make, for a client that plays it."""
    if opus == 2:
        return (None if is_opus(path) else local_transcode_cached_path(path, 2)) or await boxed(
            path if is_opus(path) else await cache_local_transcode(path, bulk, 1), 2, bulk, source=path)
    ready = local_transcode_cached_path(path, opus) if bulk else None
    if ready:
        return ready
    cache_dir = os.path.join(tempfile.gettempdir(), "ms-offline-cache" if bulk else "ms-local-cache")
    os.makedirs(cache_dir, exist_ok=True)
    try:
        os.chmod(cache_dir, 0o700)  # keep cached audio private to the app user
    except OSError:
        pass
    cache_path = local_transcode_cache_path(path, opus)
    if cache_path is None:
        return None
    if bulk:
        cache_path = os.path.join(cache_dir, os.path.basename(cache_path))
    if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
        return cache_path
    # Serialize per-target so concurrent prefetch/prewarm/stream GET don't all
    # transcode. Re-check existence inside the lock (double-checked locking):
    # later callers reuse the first build's result.
    lock_key = f"local:{cache_path}"
    lock = _get_build_lock(lock_key)
    try:
        async with lock:
            if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
                return cache_path
            proc = None
            try:
                # Transcode the WHOLE file (not a stream fragment) so the output
                # MP3 has a valid header → correct duration on the client deck.
                proc = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-i", path,
                    *(("-c:a", "libopus", "-b:a", "160k", "-f", "ogg") if opus else ("-f", "mp3", "-ab", "320k")),
                    "-vn", "-y", cache_path + ".tmp",
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await asyncio.wait_for(proc.wait(), timeout=local_transcode_timeout(path))
                if proc.returncode == 0 and os.path.exists(cache_path + ".tmp"):
                    os.rename(cache_path + ".tmp", cache_path)
                    evict_cache_dir(cache_dir, OFFLINE_CACHE_MAX_BYTES if bulk else LOCAL_CACHE_MAX_BYTES)
                    return cache_path
            except Exception:
                pass
            finally:
                # Kill the child if it is still running (timeout or other error).
                if proc is not None and proc.returncode is None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    try:
                        await proc.wait()
                    except Exception:
                        pass
            for p in (cache_path + ".tmp", cache_path):
                if os.path.exists(p):
                    try:
                        os.unlink(p)
                    except Exception:
                        pass
            return None
    finally:
        _release_build_lock(lock_key)


async def stream_navidrome(song_id: str, lossless: bool = False):
    """Yield audio chunks from Navidrome Subsonic stream endpoint."""
    if lossless:
        params = library._params(id=song_id)  # No format/bitrate = original
    else:
        params = library._params(id=song_id, format="mp3", maxBitRate=320)
    url = f"{library.NAVIDROME_URL}/rest/stream"
    async with httpx.AsyncClient(timeout=60, follow_redirects=True) as client:
        async with client.stream("GET", url, params=params) as resp:
            resp.raise_for_status()
            async for chunk in resp.aiter_bytes(8192):
                yield chunk


_FF_DURATION = re.compile(r"Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)")
_FF_TIME = re.compile(r"time=\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)")


def _hms(m) -> float:
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def ffmpeg_cut_short(stderr_text: str) -> tuple[float, float] | None:
    """(declared, encoded) seconds when ffmpeg encoded materially LESS than the input
    said it held, else None. ffmpeg treats a read error on a network input as end of
    file and exits 0, so a download YouTube dropped half-way looked like a success —
    and was cached as the whole track, with a header for the short length: the deck
    then faded out at the truncation point on every play until the file was evicted.
    Both numbers come from ffmpeg's own log: the input's `Duration:` and the last
    `time=` it reported. Unknown either way → None (no verdict, keep the file)."""
    d = _FF_DURATION.search(stderr_text or "")
    times = _FF_TIME.findall(stderr_text or "")
    if not d or not times:
        return None
    declared = _hms(d)
    h, m, s = times[-1]
    encoded = int(h) * 3600 + int(m) * 60 + float(s)
    if declared <= 0:
        return None
    if encoded < declared - 3 and encoded < declared * 0.98:
        return declared, encoded
    return None


# A freshly extracted address can answer 403 for the first seconds and then work: measured
# 2026-12-24, refused at +0 s and served in full at +4 s. Giving up at once was a 502.
# Short steps first: on 2027-01-01 one address answered 0.5 s after two refusals.
YT_403_WAITS = (1.0, 2.0, 3.0, 4.0)

# The audio is copied, not encoded (a 4.7 MB song took 0.7 s). MP3 only for a codec that is
# neither Opus nor AAC.
_YT_OUT = {"opus": ["-c:a", "copy", "-f", "ogg"],
           "m4a": ["-c:a", "copy", "-movflags", "+faststart", "-f", "mp4"],
           "mp3": ["-c:a", "libmp3lame", "-b:a", "320k", "-f", "mp3"]}


YT_FETCH_TIMEOUT = 300       # a copy takes about a second; an hour-long one a few dozen


def _settle_youtube_file(path: str) -> None:
    """Give the page cache back (the memory limit counts it) and keep the store under its cap."""
    from app.services import mixes
    mixes.release_page_cache(path)
    ytcache.evict()


async def cache_youtube_stream(src: dict, name: str, artist: str) -> str | None:
    """Store a resolved song's original audio (services/ytcache.py). Returns the file."""
    stored = ytcache.find(name, artist)
    if stored:
        return stored
    if not src.get("url"):
        return None
    cache_dir = ytcache.folder()
    os.makedirs(cache_dir, exist_ok=True)
    try:
        os.chmod(cache_dir, 0o700)  # keep cached audio private to the app user
    except OSError:
        pass
    ext = src.get("ext") if src.get("ext") in _YT_OUT else "mp3"
    cache_path = f"{ytcache.base(name, artist)}.{ext}"
    # Serialize per-target so a concurrent pre-warm + stream GET don't both
    # download/transcode. Re-check existence inside the lock (double-checked
    # locking): the second caller reuses the first build's result.
    bad = ytcache.rejected(name, artist)    # a rejected upload may still be all there is
    lock_key = f"yt:{ytcache.base(name, artist)}"
    lock = _get_build_lock(lock_key)
    try:
        async with lock:
            stored = ytcache.find(name, artist)
            if stored:
                return stored
            proc = None
            try:
                for wait in (*YT_403_WAITS, None):
                    _fresh_tmp(cache_path + ".tmp")
                    proc = await asyncio.create_subprocess_exec(
                        "ffmpeg", "-reconnect", "1", "-reconnect_streamed", "1",
                        "-i", src["url"],
                        "-map", "0:a:0", *_YT_OUT[ext],
                        "-y", cache_path + ".tmp",
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    # communicate(), not wait(): the log is read as it is written, so a
                    # chatty ffmpeg can never block on a full pipe.
                    _, err_b = await asyncio.wait_for(proc.communicate(), timeout=YT_FETCH_TIMEOUT)
                    err = (err_b or b"").decode("utf-8", "replace").replace("\r", "\n")
                    if proc.returncode == 0 or "403 Forbidden" not in err or wait is None:
                        break
                    await asyncio.sleep(wait)
                cut = ffmpeg_cut_short(err) if proc.returncode == 0 else None
                if src.get("video") and src["video"] in ytcache.rejected(name, artist) - bad:
                    invalidate_cache(name, artist)      # called wrong while it was on its way
                elif proc.returncode == 0 and not cut and os.path.exists(cache_path + ".tmp"):
                    os.rename(cache_path + ".tmp", cache_path)
                    ytcache.remember(name, artist, src.get("video") or "")
                    await asyncio.to_thread(_settle_youtube_file, cache_path)
                    return cache_path
                if cut:
                    logger.warning("YouTube download of %r cut short: %.0fs of %.0fs — not caching",
                                   f"{artist} - {name}"[:80], cut[1], cut[0])
                if proc.returncode != 0 or cut:
                    # What ffmpeg said goes where yt-dlp's stderr goes: a 429/403 here is the
                    # same refusal and has to park the YouTube arm the same way.
                    tail = "\n".join(l for l in err.splitlines() if l.strip() and "time=" not in l)[-600:]
                    _note_ytdlp_stderr(f"download {artist} - {name}"[:80], tail)
                    # ffmpeg gave up on the URL (403, expired, refused): the resolution is
                    # dead — forget it and leave the track alone for a while. (After a
                    # timeout the address is kept: slow is not dead.)
                    forget_dead_youtube(name, artist)
            except asyncio.TimeoutError:
                # Every retry would pull the same minutes from YouTube again.
                _note_yt_failure(_cache_key(nfc(name), nfc(artist)))
            except Exception:
                pass
            finally:
                # After a timeout the first ffmpeg would keep downloading into a file
                # we are about to unlink, right when we are closest to the rate limit.
                # Kill it (the same finally cache_local_transcode has).
                if proc is not None and proc.returncode is None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    try:
                        await proc.wait()
                    except Exception:
                        pass
            for p in (cache_path + ".tmp", cache_path):
                if os.path.exists(p):
                    try:
                        os.unlink(p)
                    except Exception:
                        pass
            return None
    finally:
        _release_build_lock(lock_key)


def invalidate_cache(name: str, artist: str):
    """Remove a cached URL (e.g. on stream error for re-resolution)."""
    key = _cache_key(nfc(name), nfc(artist))  # resolve_stream stores under the folded spelling
    _url_cache.pop(key, None)


async def wrong_version(name: str, artist: str) -> str:
    """The listener says the recording is another one. "busy" = YouTube
    refuses us now, so the only playable copy stays; "library" = it does not come from
    YouTube's store, nothing was done; "unknown" = nothing stored; else "rejected"."""
    name, artist = nfc(name), nfc(artist)
    if await asyncio.to_thread(_resolve_local_file, name, artist) or await _resolve_navidrome(name, artist):
        return "library"
    if youtube_rate_limited():
        return "busy"
    mp3 = None
    path = ytcache.find(name, artist)
    if path:
        mp3 = local_transcode_cached_path(path)
    hit = _url_cache.get(_cache_key(name, artist))
    if hit and hit[0].get("video"):
        ytcache.remember(name, artist, hit[0]["video"])
    done = await asyncio.to_thread(ytcache.reject, name, artist)
    if mp3:
        try:
            os.unlink(mp3)
        except OSError:
            pass
    if not done:
        return "unknown"
    invalidate_cache(name, artist)
    _yt_failed.pop(_cache_key(name, artist), None)
    return "rejected"


def forget_dead_youtube(name: str, artist: str) -> None:
    """A resolved YouTube URL whose download failed: drop it, AND leave the track
    alone for YT_FAIL_TTL. Dropping it alone would send the very next request for
    this track straight back to YouTube (one search plus up to five extractions) —
    and a download that fails is most often YouTube refusing us already. Asking
    harder at that moment is how the address got parked twice in November 2026."""
    invalidate_cache(name, artist)
    _note_yt_failure(_cache_key(nfc(name), nfc(artist)))


# ── Queue Persistence ──

def _ensure_player_dir():
    PLAYER_DIR.mkdir(parents=True, exist_ok=True)


def _queue_path(username: str, device_id: str = "default") -> Path:
    """`PLAYER_DIR/users/<username>/<device>.json`. The old flat name
    `<username>_<device>.json` let user `claude` with device `test_x` read and write
    user `claude_test`'s device `x` (`_` is legal in both). Creates the user's dir."""
    # Under `users/`, never next to the old flat files: a user named `a.json`
    # would otherwise need a directory where user `a`'s legacy FILE `a.json` is.
    d = PLAYER_DIR / "users" / username
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{device_id or 'default'}.json"


class QueueUnreadable(Exception):
    """The device's queue file exists but cannot be read (mid-write, damaged)."""


# One writer at a time for the queue files of this process: the client's PUT and the
# cast follower's pointer update (update_queue) must not interleave their writes.
_queue_lock = threading.Lock()



def _legacy_flat_path(username: str, device_id: str = "default") -> Path | None:
    """The device's pre-directory flat file — read, never written again — or None
    when it may be another user's. `claude_test_x.json` is user `claude` + device
    `test_x` AND user `claude_test` + device `x`; the registered devices decide:
    it is this user's only if no other user claims it (another user's device
    registered under that remainder, or another user's own default file) and,
    when the name is ambiguous at all, the device is registered to this user."""
    from app.services import auth
    users = auth._load_users()
    is_default = not device_id or device_id == "default"
    stem = username if is_default else f"{username}_{device_id}"

    def registered(user: str, dev: str) -> bool:
        return dev in ((users.get(user) or {}).get("devices") or {})

    ambiguous = False
    for other in users:
        if other == username:
            continue
        if stem == other:
            ambiguous = True
            return None                    # another user's own default file
        if stem.startswith(other + "_"):
            ambiguous = True
            if registered(other, stem[len(other) + 1:]):
                return None                # another user's registered device
    if ambiguous and not is_default and not registered(username, device_id):
        return None                        # nobody can prove it; refuse
    return PLAYER_DIR / f"{stem}.json"


def _queue_fallbacks(username: str, device_id: str = "default", default_device: bool = True) -> list[Path]:
    """Where a device without its own file reads from, in order: its legacy flat
    file, then (another device) the default device's queue, as it did when that
    was the flat `<username>.json`."""
    out = [_legacy_flat_path(username, device_id)]
    if default_device and device_id and device_id != "default":
        out += [_queue_path(username, "default"), _legacy_flat_path(username, "default")]
    return [p for p in out if p is not None]


def load_queue(username: str, device_id: str = "default", strict: bool = False, *, fallback: bool = True) -> dict:
    """The saved queue. `strict`: a device file that exists but cannot be read raises
    QueueUnreadable instead of falling back to another file — that file may be another
    device's, and the cast follower must not advance by it. `fallback=False`: only this
    device's own file (or its own legacy one), and `{}` when there is none — never the
    default device's queue, whose volume and playlist would become another device's."""
    _ensure_player_dir()
    own = _queue_path(username, device_id)
    if own.exists():
        try:
            return json.loads(own.read_text())
        except (json.JSONDecodeError, OSError) as e:
            if strict:
                raise QueueUnreadable(str(own)) from e
    for path in _queue_fallbacks(username, device_id, fallback):
        if path.exists():
            try:
                return json.loads(path.read_text())
            except (json.JSONDecodeError, OSError):
                pass
    if not fallback:
        return {}
    return {"queue": [], "current_index": -1, "position_seconds": 0.0, "volume": 1.0}


def _write_queue_file(path: Path, data: dict) -> None:
    """Atomic: a reader sees the old file or the new one, never half of one.
    Compact: `indent=2` forces the pure-Python encoder (~75 ms for 5000 items)."""
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(data, separators=(",", ":")))
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def save_queue(username: str, data: dict, device_id: str = "default"):
    _ensure_player_dir()
    path = _queue_path(username, device_id)
    with _queue_lock:
        _write_queue_file(path, data)


def update_queue(username: str, device_id: str, mutate, strict: bool = True, *,
                 fallback: bool = True) -> bool:
    """Read the device's queue, let `mutate(data)` change it in place, write it back —
    all under the queue lock, so a client save cannot land between the read and the
    write and be lost. `mutate` returns False to leave the file alone. With `strict`
    an unreadable device file raises QueueUnreadable like load_queue(strict=True).
    `fallback=False`: only this device's own file — a device without one gets `{}`, never
    the default device's queue written back as its own.

    Blocking (file I/O and a threading lock): call it from a worker thread."""
    _ensure_player_dir()
    with _queue_lock:
        data = load_queue(username, device_id, strict=strict, fallback=fallback)
        if mutate(data) is False:
            return False
        _write_queue_file(_queue_path(username, device_id), data)
        return True


def clear_queue(username: str, device_id: str = "default"):
    # The device's own legacy flat file goes too, or the next load would bring the
    # cleared queue back from it. Never a file whose name another user could own.
    for path in (_queue_path(username, device_id), _legacy_flat_path(username, device_id)):
        if path is not None and path.exists():
            path.unlink()
