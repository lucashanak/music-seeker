import asyncio
import json
import logging
import os
import re
import tempfile
import time
from collections import deque

from fastapi import APIRouter, HTTPException, Depends, Query, Request
from fastapi.responses import StreamingResponse, FileResponse, JSONResponse, Response

from app.models import QueueState, AddToQueueRequest, RecommendationRequest, PrewarmRequest, TrackRef
from app.services import auth, mixes, player, radio, mix_stream, settings as app_settings
from app.dependencies import _stream_auth, _get_device_id, bind_navidrome_creds

router = APIRouter(prefix="/api/player", tags=["player"])
logger = logging.getLogger("musicseeker.mixstream")

# Retains references to fire-and-forget pre-warm tasks so they are not GC'd
# mid-flight (asyncio only weakly references unawaited tasks).
_prewarm_tasks: set[asyncio.Task] = set()


def _mime_for_path(path: str) -> str:
    """Return correct MIME type based on file extension."""
    return player.mime_for_path(path)


class _ServedFile(FileResponse):
    """A cache file that counts as in use for as long as it is being SENT, not only at
    the moment it was chosen: a receiver reads a two-hour mix through one GET, and the
    eviction sweep must not unlink it meanwhile (player.serving_begin). Only for cache
    files — the end of a response bumps the file's atime, which a library file does
    not need."""

    async def __call__(self, scope, receive, send):
        player.serving_begin(self.path)
        try:
            await super().__call__(scope, receive, send)
        finally:
            player.serving_end(self.path)


async def _resolve_alive(name: str, artist: str) -> dict | None:
    """resolve_stream, but a resolution that points at a local file that is gone is
    forgotten and resolved afresh — once. Otherwise the 4 h URL cache keeps handing
    out the dead path and FileResponse turns it into a 500."""
    result = await player.resolve_stream(name, artist)
    if result and result.get("path") and not os.path.exists(result["path"]):
        player.invalidate_cache(name, artist)
        result = await player.resolve_stream(name, artist)
        if result and result.get("path") and not os.path.exists(result["path"]):
            return None
    return result


# Another upload may replace it ("Wrong version"), so the browser asks each time.
_YT_HEADERS = {"X-Stream-Source": "youtube", "Cache-Control": "private, no-cache"}


async def _youtube_file(result: dict, name: str, artist: str, opus: int) -> str:
    """The file to send for a song from YouTube, fetched on the first play. 502 when it
    cannot be: the build has just been told no, asking again live would only add traffic."""
    path = await player.cache_youtube_stream(result, name, artist)
    sent = await player.boxed(await player.playable_file(path, bool(opus)), opus) if path else None
    if not sent:
        raise HTTPException(502, "Stream could not be fetched")
    player.touch_cache_file(path)           # also when its MP3 is what goes out
    player.touch_cache_file(sent)
    return sent


@router.head("/stream")
async def player_stream_head(name: str, artist: str = "", quality: str = "standard", opus: int = Query(0, ge=0, le=2),
                              user: dict = Depends(_stream_auth)):
    """HEAD request for DLNA renderers to check MIME type before fetching."""
    lossless = quality == "lossless"
    result = await _resolve_alive(name, artist)
    if not result:
        raise HTTPException(404, "Could not resolve stream for this track")
    sent = None
    if result["source"] == "youtube":
        sent = await _youtube_file(result, name, artist, opus)
    elif result["source"] == "local" and player.is_opus(result["path"]):
        sent = await player.boxed(await player.playable_file(result["path"], bool(opus)), opus)
        if not sent:
            raise HTTPException(502, "Stream could not be prepared")
    if sent:
        return Response(content=b"", media_type=_mime_for_path(sent), headers={
            "X-Stream-Source": result["source"], "Accept-Ranges": "bytes",
            "Content-Length": str(os.path.getsize(sent))})
    mime = "audio/mpeg"
    headers = {"X-Stream-Source": result["source"], "Accept-Ranges": "bytes"}
    if result["source"] == "local":
        path = result["path"]
        is_mp3 = not player.wants_local_transcode(path)  # mp3 and other compact files: served raw
        # Match GET: non-mp3 local files are served as a cached 320k MP3 unless
        # lossless was requested, so report that file's MIME + Content-Length.
        if not is_mp3 and not lossless:
            # Non-blocking: report cached MP3 size/MIME if already built;
            # otherwise report raw file (HEAD must never trigger/await a transcode).
            # Mirrors GET's raw pin so a renderer's HEAD and GET agree on which
            # representation (and therefore which Content-Length) it is getting.
            cached = await player.boxed(player.local_transcode_cached_path(path, bool(opus)), opus)
            if cached and not player.raw_pinned(path, opus):
                player.touch_cache_file(cached)
                mime = _mime_for_path(cached)
                headers["Content-Length"] = str(os.path.getsize(cached))
            else:
                mime = _mime_for_path(path)
                headers["Content-Length"] = str(os.path.getsize(path))
        else:
            mime = _mime_for_path(path)
            headers["Content-Length"] = str(os.path.getsize(path))
    elif result["source"] == "navidrome":
        cached = await player.cache_navidrome_stream(result["song_id"], lossless=lossless,
                                                     raw_ext=result.get("raw_ext"),
                                                     ext=result.get("ext"))
        if cached:
            player.touch_cache_file(cached)
            mime = _mime_for_path(cached)   # flac, mp3, or the song's own compact format
            headers["Content-Length"] = str(os.path.getsize(cached))
        else:
            player.invalidate_cache(name, artist)
    headers["Content-Type"] = mime
    return Response(content=b"", headers=headers, media_type=mime)


async def _file_or_follow(build, cache_path: str, progressive: bool, mime: str,
                          file_headers: dict, headers: dict, on_close=None):
    """Await a cache build and serve the file — or, for a deck that asked for it
    (`progressive=1`) and a build that is not done within a moment, serve the file as
    it grows (player.follow_build). Returns None when the build failed outright.

    Only a DECK asks for this. A progressive answer has no Content-Length, so the
    browser cannot tell its duration and a prefetch cannot tell a short read from a
    complete one; prefetch keeps waiting for the finished file, as before."""
    task = asyncio.ensure_future(build)   # a coroutine, or the Task a shared build already is
    _prewarm_tasks.add(task)            # keep a reference: the build outlives this request

    def _done(t: asyncio.Task) -> None:
        _prewarm_tasks.discard(t)
        if not t.cancelled():
            t.exception()               # retrieved, so an abandoned build never warns
    task.add_done_callback(_done)
    if progressive:
        done, _ = await asyncio.wait({task}, timeout=1.0)
        if not done:
            async def _body():
                try:
                    async for chunk in player.follow_build(task, cache_path):
                        yield chunk
                finally:
                    if on_close:
                        on_close()
            return StreamingResponse(
                _body(), media_type=mime,
                headers={**headers, "Accept-Ranges": "none", "Cache-Control": "no-store",
                         "X-Stream-Progressive": "1"})
    cached = await asyncio.shield(task)
    if not cached:
        return None
    player.touch_cache_file(cached)
    return _ServedFile(cached, media_type=mime, headers=file_headers)


class _MixServedFile(_ServedFile):
    """A cached mix being sent: afterwards the page cache it filled is handed back (the
    container's memory limit counts it; the cache lives on the music volume, where
    POSIX_FADV_DONTNEED works)."""

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await asyncio.to_thread(mixes.release_page_cache, self.path)


# ── What the page's media element said about a streamed mix ──
# The audio element reports "error" and nothing else; on the macOS app (WKWebView) every request
# was answered 206 and the page still raised an error and skipped. Both engines post a small JSON
# line for each error / ended / recovery step / change of source of a streamed mix. Tiny, capped
# per user, logged at INFO and never with a token or a URL.
CLIENT_LOG_LIMIT = 30
CLIENT_LOG_WINDOW = 60.0
CLIENT_LOG_MAX_BYTES = 1200
CLIENT_LOG_MAX_BODY = 8192          # a request body larger than this is refused unread
_client_log: dict[str, "deque"] = {}
_LOG_SECRET = re.compile(r"(token=)[^&\s\"]+|eyJ[A-Za-z0-9_.\-=]{20,}|https?://\S+")


@router.post("/client-log", status_code=204)
async def client_log(request: Request, user: dict = Depends(auth.get_current_user)):
    name = user.get("username", "?")
    try:
        declared = int(request.headers.get("content-length") or 0)
    except ValueError:
        declared = 0
    if declared > CLIENT_LOG_MAX_BODY:
        return Response(status_code=413)
    chunks, size = [], 0
    async for chunk in request.stream():          # a running cap: a chunked body has no Content-Length
        size += len(chunk)
        if size > CLIENT_LOG_MAX_BODY:
            return Response(status_code=413)
        chunks.append(chunk)
    raw = b"".join(chunks)
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):      # malformed, or brackets nested deep enough to blow the parser's stack
        body = None
    if not isinstance(body, dict):
        return Response(status_code=422)
    now = time.monotonic()
    q = _client_log.setdefault(name, deque())
    while q and now - q[0] > CLIENT_LOG_WINDOW:
        q.popleft()
    if len(q) >= CLIENT_LOG_LIMIT:
        return Response(status_code=204)             # capped: silently, the page must not care
    q.append(now)
    clean = {}
    for k, v in list(body.items())[:24]:
        if isinstance(v, (int, float, bool)) or v is None:
            clean[str(k)[:12]] = v
        else:
            clean[str(k)[:12]] = _LOG_SECRET.sub("…", str(v))[:120]
    text = json.dumps(clean, separators=(",", ":"), ensure_ascii=False)[:CLIENT_LOG_MAX_BYTES]
    logger.info("client-log user=%s %s | %s", name, text, _ua_family(request.headers.get("user-agent", "")))
    return Response(status_code=204)


@router.get("/mix-stream-status")
async def mix_stream_status(url: str, user: dict = Depends(_stream_auth)):
    """What a mix-stream request for this URL would meet — never starts a build."""
    return await mix_stream.peek(url, user["username"])


def _ua_family(ua: str) -> str:
    """A coarse browser family for the log: which engine asked (a WKWebView app has no
    "Safari/" token, Safari has, Chromium says Chrome/)."""
    ua = ua or ""
    if "Chrome/" in ua or "Chromium/" in ua:
        return "Chromium"
    if "Firefox/" in ua:
        return "Firefox"
    if "AppleWebKit" in ua:
        return "Safari" if "Safari/" in ua else "WebKit-webview"
    return (ua.split("/")[0] or "?")[:20]


@router.get("/mix-stream")
async def mix_stream_get(request: Request, url: str, progressive: int = 0, dur: int = 0,   # dur: a display hint of the client, never used here
                         hls: int = 0, sid: str = "",
                         user: dict = Depends(_stream_auth)):
    """Play a mix found in search ... (see _mix_stream_impl)."""
    try:
        return await _mix_stream_impl(request, url, progressive, user,
                                      hls_sid=sid if hls and mix_stream.valid_sid(sid) else "")
    except HTTPException as e:
        # We were blind in the log once: every refusal says what, why, and who asked how.
        logger.info("mix-stream %s: %s | range=%s progressive=%s | %s | user=%s",
                    e.status_code, e.detail, request.headers.get("range") or "-", progressive,
                    _ua_family(request.headers.get("user-agent", "")), user.get("username"))
        raise


async def _mix_stream_impl(request: Request, url: str, progressive: int, user: dict, hls_sid: str = ""):
    """Play a mix found in search, from its own site, without downloading it into the
    library (see services/mix_stream.py). The exact URL plays — never a title lookup.
    `dur`: the length in seconds the search result gave (optional), to tell a cut
    download from a whole one. The server judges that itself (yt-dlp's info); `dur` only
    travels in the URL for the client's own use.

    `hls_sid` (WebKit pages: `hls=1&sid=<random per load>`): while the set is being built the
    answer is an HLS master playlist (one variant) whose media playlist — an EVENT playlist that
    grows — is /mix-hls/<base>/<generation>.m3u8: AVFoundation cannot follow a body with no
    length, but it plays (and seeks in) a playlist that grows. A finished set is always the plain
    file; the media playlist names the build's generation, so its refreshes never reach this
    route (and a dropped or restarted copy answers them 410, not another kind of file)."""
    t0 = time.monotonic()
    rng = (request.headers.get("range") or "").replace(" ", "").lower()
    progressive = bool(progressive) and rng in ("", "bytes=0-")
    try:
        curl, source, done, build = await mix_stream.prepare(url, user["username"], hls=bool(hls_sid))
    except mix_stream.MixStreamError as e:
        raise HTTPException(e.status, e.message)
    headers = {"X-Stream-Source": "mix-stream"}
    token = request.query_params.get("token", "")
    if done:
        player.touch_cache_file(done)
        return _MixServedFile(done, media_type=mix_stream.mime_of(done),
                              headers={**headers, "Cache-Control": "private, max-age=3600"})
    lease = build.lease()
    handed = False
    try:
        left = lambda: max(1.0, mix_stream.REQUEST_BUDGET - (time.monotonic() - t0))   # noqa: E731
        try:
            _ext, mime, final = await asyncio.wait_for(
                asyncio.shield(build.fmt), min(mix_stream.FORMAT_TIMEOUT, left()))
        except mix_stream.MixStreamError as e:
            raise HTTPException(e.status, e.message)
        except asyncio.TimeoutError:
            build.keep(mix_stream.KEEP_AFTER_503)      # the player will ask again: do not lose the build
            raise HTTPException(504, "The mix is taking too long to start", headers={"Retry-After": "5"})
        if hls_sid and mix_stream.hls_active(build):
            try:
                text = mix_stream.hls_master(curl, hls_sid, token)
            except mix_stream.MixStreamError as e:
                raise HTTPException(e.status, e.message)
            build.keep(mix_stream.HLS_KEEP)
            return Response(content=text, media_type="application/vnd.apple.mpegurl",
                            headers={**headers, "Cache-Control": "no-store", "X-Stream-Kind": "hls"})
        if not progressive:
            # A seek (Range) into a file that is still being built cannot be answered from
            # a part of it: wait for the rest of this request's budget (nginx cuts at 60 s),
            # else tell the client to retry.
            _done, _ = await asyncio.wait({build.task}, timeout=min(left(), mix_stream.NONPROG_WAIT))
            if not _done:
                build.keep(mix_stream.KEEP_AFTER_503)  # the retry (or the client's polling) gets the finished file
                raise HTTPException(503, "The mix is still being fetched", headers={"Retry-After": "5"})
        if not progressive:
            # The build is done: the plain MP4 made from it (task.result() is the fragmented
            # file the followers were told about).
            t = build.task
            if t.cancelled() or t.exception() or not t.result():
                raise HTTPException(502, "Could not fetch this mix")
            best = mix_stream.cached_file(curl) or final
            player.touch_cache_file(best)
            return _MixServedFile(best, media_type=mix_stream.mime_of(best),
                                  headers={**headers, "Cache-Control": "private, max-age=3600"})
        resp = await _file_or_follow(build.task, final, progressive, mime,
                                     {**headers, "Cache-Control": "private, max-age=3600"}, headers,
                                     on_close=lease.release)
        if resp is None:
            raise HTTPException(502, "Could not fetch this mix")
        handed = isinstance(resp, StreamingResponse)   # the body's generator releases the lease
        return resp
    finally:
        if not handed:
            lease.release()


class _SegmentFile(_MixServedFile):
    """A segment that vanishes between the lookup and the response (the copy was dropped) is a
    404, not a 500."""

    async def __call__(self, scope, receive, send):
        started = False

        async def watch(message):
            nonlocal started
            if message.get("type") == "http.response.start":
                started = True
            await send(message)
        try:
            await super().__call__(scope, receive, watch)
        except (FileNotFoundError, RuntimeError):
            if started:
                raise
            await Response("No such segment", status_code=404)(scope, receive, send)


@router.get("/mix-hls/{base}/{name}")
async def mix_hls(request: Request, base: str, name: str, sid: str = "", user: dict = Depends(_stream_auth)):
    """What the master playlist of mix-stream points at: the media playlist of one build
    (`<generation>.m3u8`) and its TS segments (`<generation>.NNNNN.ts`). See services/mix_stream."""
    if name.endswith(".m3u8"):
        try:
            text = await mix_stream.hls_media(base, name[:-5], sid if mix_stream.valid_sid(sid) else "x" * 8,
                                              request.query_params.get("token", ""), mix_stream.REQUEST_BUDGET)
        except mix_stream.MixStreamError as e:
            logger.info("mix-hls %s: %s | %s | user=%s", e.status, e.message,
                        _ua_family(request.headers.get("user-agent", "")), user.get("username"))
            raise HTTPException(e.status, e.message)
        return Response(content=text, media_type="application/vnd.apple.mpegurl",
                        headers={"X-Stream-Source": "mix-stream", "X-Stream-Kind": "hls", "Cache-Control": "no-store"})
    path = mix_stream.hls_segment_file(base, name, sid)
    if not path:
        raise HTTPException(404, "No such segment")
    return _SegmentFile(path, media_type="video/mp2t",
                        headers={"X-Stream-Source": "mix-stream", "Cache-Control": "private, max-age=3600"})


@router.get("/stream-duration")
async def player_stream_duration(name: str, artist: str = "", quality: str = "standard",
                                 user: dict = Depends(_stream_auth)):
    """Has this track's cache file been finished, and how long is it? Never builds,
    never waits. The deck that is playing a progressive stream asks this until the
    answer is yes: until then it has no duration to time its transition by."""
    lossless = quality == "lossless"
    # The resolution the stream request already made — looked up, never performed: a
    # deck polls this every few seconds and must not be able to start a lookup. And
    # only the file of THAT source: an old YouTube download of the same title is a
    # different recording with a different length.
    result = player.cached_resolution(name, artist)
    path = None
    if result and result["source"] == "navidrome":
        path = player.navidrome_cache_path(result["song_id"], lossless=lossless,
                                           raw_ext=result.get("raw_ext"), ext=result.get("ext"))
    elif result and result["source"] == "local":
        path = result["path"] if os.path.exists(result["path"]) else None
    elif result is None or result["source"] == "youtube":
        path = player.ytcache.find(name, artist)
    dur = await asyncio.to_thread(player.audio_duration, path) if path else None
    return {"ready": bool(dur), "duration": dur}


@router.get("/stream")
async def player_stream(request: Request, name: str, artist: str = "", quality: str = "standard",
                         progressive: int = 0, wait: int = 0, opus: int = Query(0, ge=0, le=2),
                         user: dict = Depends(_stream_auth)):
    # A Range that does not start at 0 is a seek or a resumed download: it needs the
    # real file, never a from-the-top progressive body.
    _rng = (request.headers.get("range") or "").replace(" ", "").lower()
    progressive = bool(progressive) and _rng in ("", "bytes=0-")
    lossless = quality == "lossless"
    result = await _resolve_alive(name, artist)
    if not result:
        raise HTTPException(404, "Could not resolve stream for this track")
    source = result["source"]
    headers = {"X-Stream-Source": source}
    # Owned/cached files are immutable per song → let the browser HTTP cache
    # serve repeat plays (1 day). Only applied to seekable FileResponse paths,
    # never to the live chunked StreamingResponse fallback.
    file_headers = {**headers, "Cache-Control": "private, max-age=86400"}
    if source == "local":
        path = result["path"]
        if player.is_opus(path):
            # Never the raw file as a stopgap, as a cold FLAC gets below: who did not say
            # it plays Opus would get silence. One representation per URL either way.
            sent = await player.boxed(await player.playable_file(path, bool(opus)), opus)
            if not sent:
                raise HTTPException(502, "Stream could not be prepared")
            player.touch_cache_file(sent)
            return _ServedFile(sent, media_type=_mime_for_path(sent), headers=file_headers)
        is_mp3 = not player.wants_local_transcode(path)  # mp3 and other compact files: served raw
        # For a client that says it plays Opus (`opus=1`, `opus=2` = in an MP4) it is Opus 160k, half of that again.
        # Local FLAC is the only fat-blob path (Navidrome/YouTube are already 320k
        # MP3). Transcode non-mp3 local files to a cached 320k MP3 so prefetch blobs
        # shrink — unless lossless was requested (audiophile/DLNA path → raw FLAC).
        if not is_mp3 and not lossless:
            # Non-blocking check: serve cached MP3 if already built (warm path).
            # `raw_pinned` vetoes it while a playback that started on the raw file
            # may still be range-requesting its tail — swapping the shorter MP3 in
            # under that play 416s the remaining bytes and silences the track's
            # last stretch (see pin_raw_local in services/player.py).
            cached = await player.boxed(player.local_transcode_cached_path(path, bool(opus)), opus)
            # A prefetch takes the whole file in one request and has the time: it waits for
            # the MP3 (~10 MB) rather than pull a 50-70 MB FLAC. The pin is about a playback
            # that goes on asking for ranges, which this never does.
            if wait and not _rng:
                cached = cached or await player.boxed(await player.cache_local_transcode(path, opus=bool(opus)), opus)
                if cached:
                    player.touch_cache_file(cached)
                    return _ServedFile(cached, media_type=_mime_for_path(cached), headers=file_headers)
            if cached and not player.raw_pinned(path, opus):
                player.touch_cache_file(cached)
                return _ServedFile(cached, media_type=_mime_for_path(cached), headers=file_headers)
            # Cold path: build the compact MP3 cache in the background (so a LATER
            # play gets the smaller cached MP3) but serve the RAW file NOW via
            # FileResponse. A raw file carries a Content-Length + Range support, so
            # the browser learns the real, FINITE duration up front. The old chunked
            # StreamingResponse had no Content-Length → the <audio> element saw
            # duration=Infinity and the on-the-fly transcode's stream `ended` a few
            # seconds SHORT of the real length, so the track restarted from 0 before
            # the shown end and only finished on the (now cached) second play.
            # Correctness beats the one-time larger cold transfer; Range keeps it
            # progressive+seekable, and `headers` (no long max-age) lets the next
            # play revalidate and pick up the cached MP3.
            if not cached:
                t = asyncio.create_task(player.cache_local_transcode(path, opus=bool(opus)))
                _prewarm_tasks.add(t)
                t.add_done_callback(_prewarm_tasks.discard)
            # Pin BEFORE responding so a concurrent request for the same path
            # cannot pick the MP3 while this one hands out raw byte offsets.
            player.pin_raw_local(path, opus)
            return FileResponse(path, media_type=_mime_for_path(path), headers=headers)
        mime = _mime_for_path(path)
        # FileResponse supports Range requests (required by Safari for duration/seek)
        return FileResponse(path, media_type=mime, headers=file_headers)
    elif source == "navidrome":
        # Try cached file first (supports Range requests, seeking, correct duration)
        raw_ext, ext = result.get("raw_ext"), result.get("ext")
        nav_path, _ = player.nav_cache_target(result["song_id"], lossless, raw_ext, ext)
        mime = _mime_for_path(nav_path)
        # A song served untouched needs no "while it is built" treatment: copying it
        # takes a second or two, and the plain file gives the deck a real duration and
        # Range from the first byte.
        resp = await _file_or_follow(
            player.cache_navidrome_stream(result["song_id"], lossless=lossless, raw_ext=raw_ext,
                                          ext=ext),
            nav_path, progressive and ".raw." not in nav_path, mime, file_headers, headers)
        if resp is not None:
            return resp
        # Resolved, but the song cannot be fetched: forget it so the next play
        # resolves afresh instead of failing for the rest of the 4 h TTL.
        player.invalidate_cache(name, artist)
        # Lossless asks Navidrome for the original: its type is the target's (flac or
        # the song's own format). Otherwise it is a live MP3 transcode.
        mime = mime if lossless else "audio/mpeg"
        return StreamingResponse(player.stream_navidrome(result["song_id"], lossless=lossless),
                                  media_type=mime, headers=headers)
    else:
        sent = await _youtube_file(result, name, artist, opus)
        return _MixServedFile(sent, media_type=_mime_for_path(sent), headers=_YT_HEADERS)


async def _prewarm_track(track: dict, lossless: bool, opus: int = 0) -> None:
    """Best-effort: build the server stream cache for one upcoming track using
    the SAME resolution path as GET /stream. Never raises (swallows all errors)
    and never blocks playback — runs as fire-and-forget background work. The
    underlying cache builders are idempotent + per-song locked, so this safely
    races the real stream GET without double-transcoding."""
    try:
        name = (track or {}).get("name") or ""
        artist = (track or {}).get("artist") or ""
        if not name:
            return
        result = await player.resolve_stream(name, artist)
        if not result:
            return
        source = result["source"]
        if source == "navidrome":
            # Idempotent + locked: builds the transcoded/cached file if missing.
            if not await player.cache_navidrome_stream(result["song_id"], lossless=lossless,
                                                       raw_ext=result.get("raw_ext"),
                                                       ext=result.get("ext")):
                player.invalidate_cache(name, artist)
        elif source == "youtube":
            path = await player.cache_youtube_stream(result, name, artist)
            if path:
                await player.boxed(await player.playable_file(path, bool(opus)), opus)
        elif source == "local":
            # Non-mp3 local files (FLAC) are transcoded to a cached 320k MP3 on
            # GET; warm it here (idempotent + locked) so the first track doesn't
            # pay a cold transcode on its first GET. mp3 files are already fast.
            path = result["path"]
            if player.is_opus(path):
                await player.boxed(await player.playable_file(path, bool(opus)), opus)
            elif player.wants_local_transcode(path) and not lossless:
                await player.boxed(await player.cache_local_transcode(path, opus=bool(opus)), opus)
    except Exception:
        # Pre-warm is best-effort: never surface errors.
        pass


@router.post("/prewarm")
async def player_prewarm(req: PrewarmRequest, quality: str = "standard", opus: int = Query(0, ge=0, le=2),
                          user: dict = Depends(bind_navidrome_creds)):
    """Pre-warm the server stream cache for the upcoming first track(s) so its
    first GET /stream pays no cold-start transcode latency. Fire-and-forget:
    returns 202 immediately and never blocks on the build. Local-file tracks are
    skipped (already fast); per-track errors are swallowed (never 500)."""
    lossless = quality == "lossless"
    tracks = (req.tracks or [])[:3]  # bounded to <=3
    for track in tracks:
        t = asyncio.create_task(_prewarm_track(track, lossless, opus))
        _prewarm_tasks.add(t)
        t.add_done_callback(_prewarm_tasks.discard)
    return JSONResponse(status_code=202, content={"status": "warming", "count": len(tracks)})


@router.get("/stream-token")
async def get_stream_token(user: dict = Depends(bind_navidrome_creds)):
    """Mint a short-lived, stream-scoped token for <audio>/prefetch stream URLs,
    so the full session JWT never appears in a URL/log/Referer."""
    return {"token": auth.create_stream_token(user["username"])}


@router.get("/queue")
async def get_player_queue(request: Request, user: dict = Depends(bind_navidrome_creds)):
    device_id = _get_device_id(request)
    return player.load_queue(user["username"], device_id)


class _QueueStateBody(QueueState):
    # Radio travels with the queue: a device that got a radio queue by transfer
    # must keep refilling it, and a restart must not end the radio (review B15).
    radio_mode: bool = False
    radio_seed: dict | None = None


@router.put("/queue")
async def save_player_queue(state: _QueueStateBody, request: Request, user: dict = Depends(bind_navidrome_creds)):
    device_id = _get_device_id(request)
    # save_queue takes a threading lock the cast follower also holds while it moves
    # the queue pointer: wait for it on a worker thread, never on the event loop.
    await asyncio.to_thread(player.save_queue, user["username"], state.model_dump(), device_id)
    return {"status": "saved"}


@router.post("/queue/add")
async def add_to_queue(req: AddToQueueRequest, request: Request, user: dict = Depends(bind_navidrome_creds)):
    device_id = _get_device_id(request)
    out = {}

    def add(state: dict):
        # Read, extend and write under the queue lock: a save landing in between
        # (the page's PUT, the cast follower's pointer move) would otherwise be lost.
        state.setdefault("queue", []).extend(req.tracks)
        if req.play_now or state.get("current_index", -1) < 0:
            state["current_index"] = len(state["queue"]) - len(req.tracks)
            state["position_seconds"] = 0.0
        out.update(state)
    await asyncio.to_thread(player.update_queue, user["username"], device_id, add, False)
    return out


@router.delete("/queue")
async def clear_player_queue(request: Request, user: dict = Depends(bind_navidrome_creds)):
    device_id = _get_device_id(request)
    player.clear_queue(user["username"], device_id)
    return {"status": "cleared"}


@router.get("/resolve-source")
async def resolve_source(name: str, artist: str = "", user: dict = Depends(bind_navidrome_creds)):
    """Resolve stream source without streaming. Returns source type."""
    result = await player.resolve_stream(name, artist)
    if not result:
        raise HTTPException(404, "Could not resolve")
    # `raw`: a compact Navidrome song is copied as it is and served as a plain file —
    # the "while it is built" path is never used for it (dj_mode.mjs picks its track by this).
    return {"source": result["source"], "raw": bool(result.get("raw_ext")),
            "cached": bool(result.get("path"))}


@router.post("/wrong-version")
async def wrong_version(req: TrackRef, user: dict = Depends(bind_navidrome_creds)):
    """The YouTube audio of this track is another recording: forget it and its tempo; the next
    play takes another upload. {"status": "library"} = a downloaded track, nothing done."""
    status = await player.wrong_version(req.name, req.artist)
    if status == "rejected":
        from app.services import bpm
        await bpm.forget(req.name, req.artist)
    return {"status": status}


@router.get("/recommendations")
async def get_queue_recommendations(
    request: Request,
    limit: int = Query(15, ge=1, le=50),
    user: dict = Depends(bind_navidrome_creds),
):
    """Get recommendations based on the user's current queue."""
    device_id = _get_device_id(request)
    queue_data = player.load_queue(user["username"], device_id)
    tracks = queue_data.get("queue", [])
    if not tracks:
        raise HTTPException(400, "Queue is empty")
    source = app_settings._settings.get("recommendation_source", "combined")
    recs = await radio.get_playlist_recommendations(tracks, source, limit, exclude=tracks, user=user)
    return {"tracks": recs}


@router.post("/recommendations")
async def get_playlist_recommendations(
    req: RecommendationRequest,
    user: dict = Depends(bind_navidrome_creds),
):
    """Get recommendations based on an explicit track list."""
    if not req.tracks:
        raise HTTPException(400, "No tracks provided")
    source = app_settings._settings.get("recommendation_source", "combined")
    recs = await radio.get_playlist_recommendations(
        req.tracks, source, req.limit,
        exclude=req.tracks + req.exclude, skipped=req.skipped, accepted=req.accepted,
        user=user, tempo_coherent=req.tempo_coherent, anchors=req.anchors,
        seed_tracks=req.seed_tracks, vibe=req.vibe,
    )
    return {"tracks": recs}
