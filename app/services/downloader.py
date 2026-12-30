import asyncio
import glob
import logging
import os
import re
import shutil
import time
from urllib.parse import quote

import httpx

from app.services.jobs import Job, JobStatus, describe_failure, get_semaphore, save_if_finished
from app.services import library, ytpick

LIDARR_URL = os.environ.get("LIDARR_URL", "http://lidarr:8686")
LIDARR_API_KEY = os.environ.get("LIDARR_API_KEY", "")
MUSIC_DIR = os.environ.get("MUSIC_DIR", "/music")
NAVIDROME_URL = os.environ.get("NAVIDROME_URL", "http://navidrome:4533")
NAVIDROME_PASSWORD = os.environ.get("NAVIDROME_PASSWORD", "")
SLSKD_URL = os.environ.get("SLSKD_URL", "http://slskd:5030")
SLSKD_API_KEY = os.environ.get("SLSKD_API_KEY", "")

# Every external process gets a ceiling. Without one a wedged yt-dlp, metaflac or
# ffmpeg holds a job slot forever and the job sits "downloading" with nothing
# behind it. The numbers are deliberately generous — they are a stuck-process
# backstop, not a performance budget.
YT_SEARCH_TIMEOUT = 20       # flat search for candidates
TRACK_DL_TIMEOUT = 600       # one candidate of a song (minutes of audio)
PODCAST_DL_TIMEOUT = 2400    # one candidate of an episode (hours of audio)
TAG_TIMEOUT = 120            # metaflac tag / cover embed
TRANSCODE_TIMEOUT = 600      # ffmpeg remux with cover art


async def _run(cmd: list[str], timeout: float) -> int | None:
    """Run `cmd` to completion, killing it past `timeout`. Returns its exit code.

    None means it was killed or could not be started — never a success. Output is
    folded into stdout and discarded; callers judge by the file on disk.
    """
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        )
    except Exception:
        return None
    try:
        await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return None
    return proc.returncode


def _clear_partials(out_dir: str, safe_title: str) -> None:
    """Drop yt-dlp scratch files left by an abandoned attempt.

    Every candidate writes to the same output template, so a `.part` from a
    killed or blocked video would otherwise be *resumed* by the next candidate —
    producing one file with two different videos' bytes in it.
    """
    for path in glob.glob(f"{glob.escape(os.path.join(out_dir, safe_title))}.*"):
        if path.endswith((".part", ".ytdl", ".temp")):
            try:
                os.remove(path)
            except OSError:
                pass


def _check_quota(username: str) -> bool:
    """Check if user is within their disk quota. Returns True if OK to download."""
    if not username:
        return True
    from app.services import auth as auth_service
    users = auth_service._load_users()
    user_data = users.get(username, {})
    quota_gb = user_data.get("quota_gb", 0)
    if quota_gb <= 0:
        return True
    from app.dependencies import _get_dir_size
    user_dir = os.path.join(MUSIC_DIR, username)
    used_bytes, _ = _get_dir_size(user_dir)
    quota_bytes = quota_gb * 1024 * 1024 * 1024
    return used_bytes < quota_bytes


def _track_progress(done: int, total: int) -> int:
    """Percent of a multi-track job once `done` tracks have finished.

    Counting finished tracks is what makes the commonest job move at all: with
    the old `(i - 1) / total` the only track of a single-track download scored 0
    while it ran, so the bar sat empty the whole time and then jumped to full.
    """
    if total <= 0:
        return 0
    return int(done / total * 100)


async def run_download(job: Job):
    sem = get_semaphore()
    async with sem:
        job.status = JobStatus.RUNNING
        try:
            downloaded = True
            if job.type == "mix":
                # A Mixcloud/SoundCloud link: download THAT file, never search.
                from app.services import mixes
                downloaded = await mixes.run_mix(
                    job, MUSIC_DIR, PODCAST_DL_TIMEOUT, _check_quota, library.find_song_id,
                )
            elif job.method == "yt-dlp":
                downloaded = await _run_ytdlp(job)
            elif job.method == "slskd":
                downloaded = await _run_slskd(job)
            elif job.method == "lidarr" and job.type not in LIDARR_TYPES:
                # Lidarr can only add a whole artist; a track (or a playlist) sent
                # there queued the artist's entire discography. Paths that pick the
                # method from the defaults (add-and-download, retry) land here: yt-dlp,
                # then Soulseek, whichever the account may use, else an honest failure.
                job.method = next((m for m in ("yt-dlp", "slskd") if _may_use(job.username, m)), job.method)
                if job.method == "lidarr":
                    raise RuntimeError("Lidarr downloads whole artists, not a single track")
                downloaded = await (_run_ytdlp(job) if job.method == "yt-dlp" else _run_slskd(job))
            elif job.method == "lidarr":
                await _run_lidarr(job)
            else:
                raise ValueError(f"Unknown method: {job.method}")

            if job.status == JobStatus.RUNNING:
                job.status = JobStatus.DONE
                job.progress = 100
                if downloaded:
                    await _trigger_navidrome_scan()
                # Create playlist in Navidrome after downloading a Spotify playlist
                if job.type == "playlist" and job.playlist_name and job.playlist_tracks:
                    await _create_navidrome_playlist(job, needs_scan=downloaded is True)
                # Add single track to existing Navidrome playlist after download
                if job.playlist_id and downloaded:
                    await _add_track_to_existing_playlist(job)
        except asyncio.CancelledError:
            job.status = JobStatus.CANCELLED
        except Exception as e:
            job.status = JobStatus.FAILED
            # The user gets a sentence; the raw text (addresses included) goes to
            # the log, where whoever fixes it can read it.
            job.error = describe_failure(e, job.method)
            logging.getLogger("musicseeker.downloader").warning(
                "Download job %s (%s) failed: %s", job.id, job.method, e)
        finally:
            job.finished_at = time.time()
            save_if_finished(job)


def _sanitize(name: str) -> str:
    """Sanitize a string for use as a filename."""
    return re.sub(r'[/\\:*?"<>|]', '_', name).strip().rstrip('.')


async def _resolve_tracks(job: Job) -> list[dict]:
    """Resolve job into a list of {name, artist, album} dicts for downloading."""
    from app.services.spotify import parse_spotify_url, get_track_metadata, get_album_tracks, get_episode_metadata, get_show_episodes
    from app.services.search_providers import parse_deezer_url, deezer_get_track, deezer_get_album_tracks

    # Playlists or albums with pre-resolved track data
    if job.type in ("playlist", "album") and job.playlist_tracks:
        return job.playlist_tracks

    # Shows: already have episode data from frontend
    if job.type == "show" and job.playlist_tracks:
        return job.playlist_tracks

    # Episodes: resolve from Spotify URL
    if job.type == "episode":
        parsed = parse_spotify_url(job.url)
        if parsed and parsed[0] == "episode":
            try:
                meta = await get_episode_metadata(parsed[1])
                return [meta]
            except Exception:
                pass

    # Shows: fetch episodes from Spotify
    if job.type == "show":
        parsed = parse_spotify_url(job.url)
        if parsed and parsed[0] == "show":
            try:
                data = await get_show_episodes(parsed[1])
                return data.get("episodes", [])
            except Exception:
                pass

    # Try Deezer URL resolution
    deezer_parsed = parse_deezer_url(job.url) if job.url else None
    if deezer_parsed:
        dtype, did = deezer_parsed
        if dtype == "album" and job.type == "album":
            try:
                return await deezer_get_album_tracks(did)
            except Exception:
                pass
        elif dtype == "track":
            try:
                meta = await deezer_get_track(did)
                return [meta]
            except Exception:
                pass

    # Albums: fetch track list from Spotify
    if job.type == "album":
        parsed = parse_spotify_url(job.url)
        if parsed and parsed[0] == "album":
            try:
                return await get_album_tracks(parsed[1])
            except Exception:
                pass  # Spotify API unavailable

    # Single track: resolve metadata from Spotify URL if available
    parsed = parse_spotify_url(job.url)
    if parsed and parsed[0] == "track":
        try:
            meta = await get_track_metadata(parsed[1])
            return [meta]
        except Exception:
            pass  # Spotify API unavailable, fall through to title parsing

    # Episode URL without type hint
    if parsed and parsed[0] == "episode":
        try:
            meta = await get_episode_metadata(parsed[1])
            return [meta]
        except Exception:
            pass

    # Album whose URL-based resolution produced nothing — e.g. a Spotify album
    # URL while the Spotify API is refusing requests. Find the same album on the
    # configured search provider by title and expand it. Without this the
    # title-parsing fallback below silently turns a whole album into ONE track
    # named after the album.
    if job.type == "album" and job.title:
        try:
            from app.services import search_providers as _sp
            from app.services.settings import _settings
            # Primary provider only, no fallback leg: search() does not report
            # which provider answered, and an album id from one provider cannot
            # be expanded by another.
            provider = _settings.get("search_provider", "deezer")
            hits = await _sp.search(job.title, "album", 1, provider=provider)
            if hits and hits[0].get("id"):
                album_tracks = await _sp.get_album_tracks(hits[0]["id"], provider=provider)
                if album_tracks:
                    return album_tracks
        except Exception:
            pass  # provider unavailable too — fall through to title parsing

    if " - " in job.title:
        artist, title = job.title.split(" - ", 1)
        return [{"name": title, "artist": artist, "album": ""}]

    # Fallback: use title as search query
    return [{"name": job.title, "artist": "", "album": ""}]


async def _download_cover(image_url: str, dest_path: str) -> bool:
    """Download album art from Spotify to a temp file."""
    if not image_url:
        return False
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.get(image_url)
            resp.raise_for_status()
            with open(dest_path, "wb") as f:
                f.write(resp.content)
            return True
    except Exception:
        return False


async def _download_track_ytdlp(artist: str, title: str, album: str, fmt: str,
                                 image_url: str = "", is_podcast: bool = False,
                                 username: str = "") -> bool:
    """Download a single track via yt-dlp, then overwrite metadata from Spotify."""
    safe_artist = _sanitize(artist) or "Unknown Artist"
    safe_album = _sanitize(album) or "Unknown Album"
    safe_title = _sanitize(title) or "Unknown"
    base = f"{MUSIC_DIR}/{_sanitize(username)}" if username else MUSIC_DIR
    if is_podcast:
        out_dir = f"{base}/Podcasts/{safe_artist}"
    else:
        out_dir = f"{base}/{safe_artist}/{safe_album}"
    out_template = f"{out_dir}/{safe_title}.%(ext)s"
    final_file = f"{out_dir}/{safe_title}.{fmt}"

    if is_podcast:
        # For podcasts, use just the episode title — adding show name makes queries too specific
        query = title
    else:
        query = f"{artist} {title}" if artist else title

    # Step 1: Download audio with yt-dlp (no metadata from YouTube).
    # A cheap flat search lists the top matches, `ytpick` sends live/karaoke/cover
    # variants to the back, and we try them in that order until a file lands.
    # Taking only YouTube's first hit made tracks undownloadable whenever that
    # upload was region- or label-blocked, even with a good 3rd or 4th result.
    # Podcast episodes get longer limits: they are hours where a track is minutes.
    attempt_timeout = PODCAST_DL_TIMEOUT if is_podcast else TRACK_DL_TIMEOUT
    deadline = time.monotonic() + attempt_timeout * 2

    async def _attempt(target: str, timeout: float, skip_unavailable: bool) -> bool:
        cmd = [
            "yt-dlp", target,
            "-x",
            "--audio-format", fmt,
            "--audio-quality", "0",
            "--no-embed-metadata",
            "--no-playlist",
            "-o", out_template,
        ]
        if skip_unavailable:
            # `-i` skips entries it cannot extract and `--max-downloads 1` stops at
            # the first that works — that combination exits 101 ("max downloads
            # reached"), so the exit code can't be the success test: the file is.
            cmd += ["-i", "--max-downloads", "1"]
        _clear_partials(out_dir, safe_title)
        await _run(cmd, timeout)
        return os.path.exists(final_file)

    ok = False
    candidates = await ytpick.search(query, limit=5, timeout=YT_SEARCH_TIMEOUT)
    for cand in ytpick.rank(candidates, query):
        left = deadline - time.monotonic()
        if left <= 1:
            break
        if await _attempt(cand["url"], min(attempt_timeout, left), False):
            ok = True
            break
    if not ok and not candidates:
        # The search itself failed — let yt-dlp search and fetch in one go.
        ok = await _attempt(f"ytsearch5:{query}", attempt_timeout, True)
    if not ok:
        return False

    # Step 2: Embed Spotify metadata + album art via ffmpeg/metaflac
    if fmt == "flac":
        # For FLAC: use metaflac for tags and cover
        tag_cmd = [
            "metaflac",
            "--remove-all-tags",
            f"--set-tag=ARTIST={artist}",
            f"--set-tag=TITLE={title}",
            f"--set-tag=ALBUM={album}",
            final_file,
        ]
        await _run(tag_cmd, TAG_TIMEOUT)

        # Embed cover art
        if image_url:
            cover_path = f"{final_file}.cover.jpg"
            if await _download_cover(image_url, cover_path):
                try:
                    await _run(
                        ["metaflac", "--import-picture-from", cover_path, final_file],
                        TAG_TIMEOUT,
                    )
                finally:
                    if os.path.exists(cover_path):
                        os.remove(cover_path)
    else:
        # For MP3/other: use ffmpeg to embed metadata + cover in one pass
        cover_path = f"{final_file}.cover.jpg"
        has_cover = image_url and await _download_cover(image_url, cover_path)
        tmp_out = f"{final_file}.tmp.{fmt}"
        try:
            ffmpeg_cmd = [
                "ffmpeg", "-y", "-i", final_file,
            ]
            if has_cover:
                ffmpeg_cmd.extend(["-i", cover_path, "-map", "0:a", "-map", "1:0",
                                   "-c:v", "mjpeg", "-id3v2_version", "3",
                                   "-metadata:s:v", "title=Album cover",
                                   "-metadata:s:v", "comment=Cover (front)"])
            else:
                ffmpeg_cmd.extend(["-map", "0:a"])
            ffmpeg_cmd.extend([
                "-c:a", "copy",
                "-metadata", f"artist={artist}",
                "-metadata", f"title={title}",
                "-metadata", f"album={album}",
                tmp_out,
            ])
            rc = await _run(ffmpeg_cmd, TRANSCODE_TIMEOUT)
            if rc == 0 and os.path.exists(tmp_out):
                os.replace(tmp_out, final_file)
            elif os.path.exists(tmp_out):
                os.remove(tmp_out)
        finally:
            if os.path.exists(cover_path):
                os.remove(cover_path)

    # Analyze BPM and write to file tags
    try:
        from app.services import bpm as bpm_service
        await bpm_service.analyze_and_tag(final_file, title, artist)
    except Exception:
        pass  # BPM analysis is optional

    return True


async def _run_ytdlp(job: Job):
    tracks = await _resolve_tracks(job)
    is_podcast = job.type in ("episode", "show")

    # Library check: skip existing tracks (skip for podcasts — not indexed in Navidrome)
    to_download = tracks
    already_have = 0
    if not is_podcast:
        job.progress_text = "Checking library for existing tracks..."
        to_download = []
        # For album downloads, only skip tracks found on the same album (not on other albums)
        album_filter = tracks[0].get("album", "") if job.type == "album" and tracks else ""
        for track in tracks:
            name = track.get("name", "")
            artist = track.get("artist", "")
            sid = await library.find_song_id(name, artist, album=album_filter)
            if sid:
                already_have += 1
            else:
                to_download.append(track)

        if already_have > 0:
            job.progress_text = f"Skipping {already_have} tracks already in library, downloading {len(to_download)}..."
        if not to_download:
            job.progress_text = f"All {already_have} tracks already in library, skipping download"
            return False

    # Download each track/episode
    total = len(to_download)
    failed = []
    label = "episodes" if is_podcast else "tracks"
    for i, track in enumerate(to_download, 1):
        # Check quota before each track
        if job.username and not _check_quota(job.username):
            job.progress_text = f"Disk quota exceeded — stopped at {i-1}/{total}"
            break

        name = track.get("name", "")
        artist = track.get("artist", "")
        album = track.get("album", "")
        job.progress_text = f"{i}/{total} — Downloading {artist} - {name}"

        image = track.get("image", "")
        # Resolve cover art if missing (e.g. tracks added via add-and-download)
        if not image and not is_podcast and (name or artist):
            try:
                from app.services import search_providers
                from app.services.settings import _settings
                provider = _settings.get("search_provider", "deezer")
                fallback = _settings.get("search_fallback", "")
                resolved = await search_providers.resolve(name, artist, "track", provider=provider, fallback=fallback)
                if resolved:
                    image = resolved.get("image", "")
                    if not album:
                        album = resolved.get("album", album)
            except Exception:
                pass
        ok = await _download_track_ytdlp(artist, name, album, job.format, image, is_podcast=is_podcast, username=job.username)
        if not ok:
            failed.append(f"{artist} - {name}")
        job.progress = _track_progress(i, total)

    job.progress = 100
    if failed:
        job.progress_text = f"Done with {len(failed)} failures: {', '.join(failed[:3])}"
    else:
        job.progress_text = f"Downloaded {total} {label if total != 1 else label[:-1]}"

    return len(failed) < total


# slskd answers 429 when too many enqueue requests are in flight (its enqueue
# endpoint rejects the overflow instead of queueing it) and 502/503 while it
# restarts or reconnects to the network. Those are worth a short retry.
_SLSKD_RETRY_STATUSES = {429, 502, 503}
_SLSKD_RETRIES = 3
# How many different peers to try for one track before giving up.
_SLSKD_MAX_PEER_TRIES = 8
# Serialize our own enqueue calls so parallel jobs don't trip slskd's 429 above.
_slskd_enqueue_lock = asyncio.Lock()


async def _slskd_api(method: str, path: str, json_data: dict | list | None = None) -> dict | list | None:
    """Call slskd REST API. Returns None for an empty body (e.g. enqueue's 201/204)."""
    headers = {"X-API-Key": SLSKD_API_KEY}
    url = f"/api/v0/{path}"
    async with httpx.AsyncClient(base_url=SLSKD_URL, headers=headers, timeout=30) as client:
        for attempt in range(_SLSKD_RETRIES + 1):
            if method == "GET":
                resp = await client.get(url)
            elif method == "POST":
                resp = await client.post(url, json={} if json_data is None else json_data)
            elif method == "DELETE":
                resp = await client.delete(url)
                return None
            else:
                raise ValueError(f"Unknown method: {method}")
            if resp.status_code in _SLSKD_RETRY_STATUSES and attempt < _SLSKD_RETRIES:
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
            resp.raise_for_status()
            if not resp.content:
                return None
            return resp.json()
    return None


def _slskd_transfer_path(peer: str) -> str:
    """Soulseek usernames can contain spaces, '/', '?', '#' etc.; slskd URL-decodes the route."""
    return f"transfers/downloads/{quote(peer, safe='')}"


async def _slskd_enqueue(peer: str, file_info: dict) -> None:
    """Queue one file. slskd only reads filename + size; the full search result is not needed."""
    payload = [{"filename": file_info.get("filename", ""), "size": int(file_info.get("size") or 0)}]
    async with _slskd_enqueue_lock:
        await _slskd_api("POST", _slskd_transfer_path(peer), payload)


async def _wait_for_slskd_transfer(peer: str, filename: str) -> str | None:
    """Poll a queued download. Returns "succeeded", "failed", or None on timeout."""
    for _ in range(300):  # 10min timeout (P2P can be slow)
        await asyncio.sleep(2)
        try:
            data = await _slskd_api("GET", _slskd_transfer_path(peer))
        except httpx.HTTPError:
            continue  # transient; keep polling until the timeout
        if not data:
            continue
        # Navigate directories[].files[] structure
        directories = data.get("directories", []) if isinstance(data, dict) else []
        for dir_entry in directories:
            for dl in dir_entry.get("files", []):
                if dl.get("filename") != filename:
                    continue
                state = dl.get("state", "")
                # Terminal states are "Completed, <result>", so check failures first:
                # "Completed, Rejected" must not count as a success.
                if any(s in state for s in ("Failed", "Cancelled", "Errored", "Rejected", "TimedOut")):
                    return "failed"
                if "Succeeded" in state or "Completed" in state:
                    return "succeeded"
    return None


def _slskd_file_extension(filename: str) -> str:
    """Return the real file extension from a slskd path, case-insensitive."""
    basename = filename.rsplit("\\", 1)[-1].rsplit("/", 1)[-1]
    if "." not in basename:
        return ""
    return basename.rsplit(".", 1)[-1].lower()


def _slskd_download_dir() -> str:
    return os.environ.get("SLSKD_DOWNLOAD_DIR") or f"{MUSIC_DIR}/.slskd-downloads"


def _find_completed_slskd_file(basename: str, download_dir: str | None = None) -> str | None:
    """Walk download_dir (default: configured slskd completed-download root) for basename."""
    root = download_dir or _slskd_download_dir()
    for root_dir, _, files in os.walk(root):
        if basename in files:
            return os.path.join(root_dir, basename)
    return None


# Audio extensions slskd peers actually serve. Lossless ones are tracked
# separately: the fallback below can return a format the user did not ask for,
# and handing a 30MB FLAC to an MP3-only account is exactly what allowed_formats
# exists to prevent.
_SLSKD_AUDIO_EXTS = {"flac", "mp3", "ogg", "opus", "m4a", "wav", "aac"}
_SLSKD_LOSSLESS_EXTS = {"flac", "wav"}


def _user_allows_lossless(username: str) -> bool:
    """Whether this account may receive a lossless file it did not explicitly ask for."""
    if not username:
        return True
    from app.services import auth as auth_service
    users = auth_service._load_users()
    allowed = users.get(username, {}).get("allowed_formats") or ["mp3", "flac"]
    return "flac" in allowed


def _pick_best_slskd_file(responses: list, requested_format: str,
                          allow_lossless: bool = True) -> tuple[str, dict] | None:
    """Pick the best file from slskd search responses. Returns (username, file_info) or None.

    The requested format wins whenever any peer has it — that is the point of
    honouring `format`, and a 128kbps MP3 still beats a 1411kbps FLAC when MP3
    was asked for. But when NO peer has it, we fall back to other audio formats
    rather than failing: Soulseek's catalogue is uneven and plenty of tracks
    exist only as m4a or ogg, so a strict match would quietly cut download
    coverage. `allow_lossless=False` keeps the fallback away from FLAC/WAV for
    accounts that are not permitted lossless.
    """
    requested = requested_format.lower().lstrip(".")

    candidates = []
    for resp in responses:
        username = resp.get("username", "")
        for file in resp.get("files", []):
            filename = file.get("filename", "")
            ext = _slskd_file_extension(filename)
            if ext not in _SLSKD_AUDIO_EXTS:
                continue
            if ext in _SLSKD_LOSSLESS_EXTS and not allow_lossless and ext != requested:
                continue
            size = file.get("size", 0)
            if size < 500_000:  # skip tiny files (<500KB)
                continue
            score = 0
            # Large enough that no bitrate/size bonus can let a fallback format
            # outrank an exact match.
            if ext == requested:
                score += 1000
            elif ext == "flac":
                score += 50
            elif ext == "mp3":
                score += 20
            bit_rate = file.get("bitRate", 0)
            score += min(bit_rate // 10, 50)
            score += min(size // 1_000_000, 30)  # prefer larger files
            candidates.append((score, username, file))
    candidates.sort(key=lambda x: x[0], reverse=True)
    return (candidates[0][1], candidates[0][2]) if candidates else None


async def _download_track_slskd(artist: str, title: str, album: str, fmt: str, username: str = "") -> bool:
    """Search and download a single track via slskd. Returns True if successful."""
    # Use only primary artist for search (avoid "Artist1, Artist2" cluttering results)
    search_artist = artist.split(",")[0].strip() if artist else ""
    query = f"{search_artist} {title}" if search_artist else title

    # Start search
    try:
        search_result = await _slskd_api("POST", "searches", {"searchText": query})
    except httpx.HTTPError:
        return False
    search_id = (search_result or {}).get("id")
    if not search_id:
        return False

    # Wait for search to complete
    for _ in range(30):  # 60s timeout
        await asyncio.sleep(2)
        try:
            status = await _slskd_api("GET", f"searches/{search_id}")
        except httpx.HTTPError:
            continue
        state = (status or {}).get("state", "")
        if "Completed" in state:
            break
        if any(s in state for s in ("Errored", "Cancelled")):
            return False
    else:
        return False

    # Get responses and pick best file
    try:
        responses = await _slskd_api("GET", f"searches/{search_id}/responses")
    except httpx.HTTPError:
        return False
    if not responses:
        return False

    # The best-scoring peer is often offline or rejects the transfer; fall back to
    # the next-best peer instead of failing the track.
    allow_lossless = _user_allows_lossless(username)
    tried_peers: set[str] = set()
    for _ in range(_SLSKD_MAX_PEER_TRIES):
        remaining = [r for r in responses if r.get("username") not in tried_peers]
        result = _pick_best_slskd_file(remaining, requested_format=fmt, allow_lossless=allow_lossless)
        if not result:
            return False

        peer, file_info = result
        tried_peers.add(peer)
        filename = file_info.get("filename", "")

        try:
            await _slskd_enqueue(peer, file_info)
        except httpx.HTTPError as e:
            logging.getLogger("musicseeker").warning(f"slskd enqueue from {peer!r} failed, trying next peer: {e}")
            continue

        outcome = await _wait_for_slskd_transfer(peer, filename)
        if outcome == "failed":
            continue
        if outcome is None:
            return False

        # Move file from slskd download dir to music library
        safe_artist = _sanitize(artist) or "Unknown Artist"
        safe_album = _sanitize(album) or "Unknown Album"
        base = f"{MUSIC_DIR}/{_sanitize(username)}" if username else MUSIC_DIR
        dest_dir = f"{base}/{safe_artist}/{safe_album}"
        os.makedirs(dest_dir, exist_ok=True)
        # slskd saves to {downloads_dir}/{remote_dir}/{filename}
        basename = filename.rsplit("\\", 1)[-1] if "\\" in filename else os.path.basename(filename)
        found = _find_completed_slskd_file(basename)
        if not found:
            return False  # download succeeded but file not found locally
        dest = os.path.join(dest_dir, f"{_sanitize(title)}.{basename.rsplit('.', 1)[-1]}")
        shutil.move(found, dest)
        # Analyze BPM and write to file tags
        try:
            from app.services import bpm as bpm_service
            await bpm_service.analyze_and_tag(dest, title, artist)
        except Exception:
            pass
        return True
    return False


async def _run_slskd(job: Job):
    if not SLSKD_API_KEY:
        raise RuntimeError("slskd API key not configured. Set SLSKD_API_KEY in settings.")

    tracks = await _resolve_tracks(job)

    # Library check
    job.progress_text = "Checking library for existing tracks..."
    to_download = []
    already_have = 0
    album_filter = tracks[0].get("album", "") if job.type == "album" and tracks else ""
    for track in tracks:
        name = track.get("name", "")
        artist = track.get("artist", "")
        sid = await library.find_song_id(name, artist, album=album_filter)
        if sid:
            already_have += 1
        else:
            to_download.append(track)

    if already_have > 0:
        job.progress_text = f"Skipping {already_have} tracks already in library, downloading {len(to_download)}..."
    if not to_download:
        job.progress_text = f"All {already_have} tracks already in library, skipping download"
        return False

    total = len(to_download)
    failed = []
    for i, track in enumerate(to_download, 1):
        # Check quota before each track
        if job.username and not _check_quota(job.username):
            job.progress_text = f"Disk quota exceeded — stopped at {i-1}/{total}"
            break

        name = track.get("name", "")
        artist = track.get("artist", "")
        album = track.get("album", "")
        job.progress_text = f"{i}/{total} — Searching Soulseek for {artist} - {name}"

        ok = await _download_track_slskd(artist, name, album, job.format, username=job.username)
        if not ok:
            failed.append(f"{artist} - {name}")
        job.progress = _track_progress(i, total)

    job.progress = 100
    if failed:
        job.progress_text = f"Done with {len(failed)} not found: {', '.join(failed[:3])}"
    else:
        job.progress_text = f"Downloaded {total} track{'' if total == 1 else 's'} from Soulseek"

    return True


# Job types Lidarr can serve: it adds the ARTIST (and searches every missing
# album), so it is offered only where that is what the user is asking for, or —
# for an album — after the client has said so and asked (SEARCH-1).
LIDARR_TYPES = ("album", "artist")


def _may_use(username: str, method: str) -> bool:
    from app.services import auth
    user = auth._load_users().get(username) or {}
    return method in user.get("allowed_methods", auth.DEFAULT_PERMS["allowed_methods"])


async def _run_lidarr(job: Job):
    headers = {"X-Api-Key": LIDARR_API_KEY, "Content-Type": "application/json"}
    lidarr_dir = f"{MUSIC_DIR}/_lidarr"
    os.makedirs(lidarr_dir, exist_ok=True)

    artist_name = job.title.split(" - ")[0] if " - " in job.title else job.title

    async with httpx.AsyncClient(base_url=LIDARR_URL, headers=headers) as client:
        job.progress_text = f"Searching for {artist_name} in Lidarr..."
        job.progress = 10

        resp = await client.get("/api/v1/artist/lookup", params={"term": artist_name})
        resp.raise_for_status()
        results = resp.json()

        if not results:
            raise RuntimeError(f"Artist '{artist_name}' not found in Lidarr")

        artist_data = results[0]

        resp = await client.get("/api/v1/artist")
        resp.raise_for_status()
        existing = {a["foreignArtistId"]: a for a in resp.json()}

        foreign_id = artist_data.get("foreignArtistId", "")

        if foreign_id in existing:
            artist = existing[foreign_id]
            job.progress_text = f"Artist {artist_name} already in Lidarr, triggering search..."
        else:
            job.progress_text = f"Adding {artist_name} to Lidarr..."
            job.progress = 30

            add_payload = {
                "foreignArtistId": foreign_id,
                "artistName": artist_data.get("artistName", artist_name),
                "qualityProfileId": 1,
                "metadataProfileId": 1,
                "rootFolderPath": os.environ.get("LIDARR_ROOT_FOLDER", f"{MUSIC_DIR}/_lidarr"),
                "monitored": True,
                "addOptions": {"searchForMissingAlbums": True},
            }
            resp = await client.post("/api/v1/artist", json=add_payload)
            resp.raise_for_status()
            artist = resp.json()

        job.progress = 60
        job.progress_text = "Triggering album search..."

        search_cmd = {
            "name": "ArtistSearch",
            "artistId": artist["id"],
        }
        resp = await client.post("/api/v1/command", json=search_cmd)
        resp.raise_for_status()

        job.progress = 90
        job.progress_text = "Search triggered in Lidarr, download will proceed in background"
        # Nothing has been downloaded yet. The job is done, we are not.
        job.handed_off = True


def _scan_params() -> dict:
    """Subsonic params of the SERVICE account, whoever the request belongs to.

    Navidrome lets only an admin start a scan: asked as the per-request user it answers
    HTTP 200 with error 50 "not authorized" and scans nothing. Nobody noticed while
    Navidrome's own file watcher saw every new file — it shared a kernel with us. Since
    the move to another host (2026-12-11) our writes raise no inotify event on
    Navidrome's side of the NFS mount, so this request is the only prompt it gets
    between its hourly scans."""
    token = library._req_creds.set(None)
    try:
        return library._params()
    finally:
        library._req_creds.reset(token)


async def _trigger_navidrome_scan():
    # Every place that adds or removes a file ends here, so the own-track lists go too.
    from app.services import ownlib
    ownlib.forget()
    if not NAVIDROME_PASSWORD:
        return
    import logging
    log = logging.getLogger("musicseeker")
    try:
        async with httpx.AsyncClient() as client:
            resp = await client.get(
                f"{NAVIDROME_URL}/rest/startScan",
                params=_scan_params(),
                timeout=10,
            )
        # Navidrome refuses with HTTP 200: the status is in the body.
        try:
            body = resp.json().get("subsonic-response", {})
        except Exception:
            body = {}
        if resp.status_code != 200 or body.get("status") != "ok":
            err = (body.get("error") or {}).get("message") or f"HTTP {resp.status_code}"
            log.warning(f"Navidrome scan refused: {err}")
    except Exception as e:
        log.warning(f"Navidrome scan trigger failed: {e}")


async def _create_navidrome_playlist(job: Job, needs_scan: bool = True):
    """After playlist download, wait for scan and create playlist in Navidrome."""
    if not NAVIDROME_PASSWORD:
        return
    try:
        import logging
        log = logging.getLogger("musicseeker")

        log.info(f"Playlist creation: name='{job.playlist_name}', tracks={len(job.playlist_tracks)}, needs_scan={needs_scan}")

        if needs_scan:
            job.progress_text = "Waiting for Navidrome to index new tracks..."
            await asyncio.sleep(15)
            await _trigger_navidrome_scan()
            await asyncio.sleep(15)

        job.progress_text = "Creating playlist in Navidrome..."
        song_ids = []
        not_found = []
        for track in job.playlist_tracks:
            name = track.get("name", "")
            artist = track.get("artist", "")
            sid = await library.find_song_id(name, artist)
            if sid:
                song_ids.append(sid)
            else:
                not_found.append(f"{artist} - {name}")

        log.info(f"Playlist '{job.playlist_name}': found {len(song_ids)}/{len(job.playlist_tracks)} tracks")
        if not_found:
            log.info(f"Not found in Navidrome: {not_found[:5]}")

        if song_ids:
            ok = await library.create_playlist(job.playlist_name, song_ids)
            log.info(f"createPlaylist result: {ok}")
            job.progress_text = f"Playlist created in Navidrome ({len(song_ids)}/{len(job.playlist_tracks)} tracks)"
        else:
            job.progress_text = "Download complete (could not find tracks in Navidrome for playlist)"
    except Exception as e:
        import traceback
        logging.getLogger("musicseeker").error(f"Playlist creation error: {traceback.format_exc()}")
        job.progress_text = f"Download complete (playlist creation failed: {e})"


async def _add_track_to_existing_playlist(job: Job):
    """After single track download, add it to an existing Navidrome playlist."""
    if not NAVIDROME_PASSWORD or not job.playlist_id:
        return
    try:
        import logging
        log = logging.getLogger("musicseeker")
        # Wait for Navidrome to index
        await asyncio.sleep(10)
        await _trigger_navidrome_scan()
        await asyncio.sleep(10)
        # Find the track
        tracks = job.playlist_tracks or [{"name": job.title.split(" - ", 1)[-1] if " - " in job.title else job.title,
                                           "artist": job.title.split(" - ", 1)[0] if " - " in job.title else ""}]
        track = tracks[0]
        sid = await library.find_song_id(track.get("name", ""), track.get("artist", ""))
        if sid:
            # Not a second copy: the same track may have been added (or downloaded
            # by a second click) while this one was downloading.
            res = await library.add_songs_once(job.playlist_id, [
                {"id": sid, "name": track.get("name", ""), "artist": track.get("artist", "")}])
            if res and res["present"]:
                log.info(f"Track already in playlist {job.playlist_id}, not added again")
            else:
                log.info(f"Added track to playlist {job.playlist_id}: {bool(res and res['ok'])}")
        else:
            log.warning(f"Track not found in Navidrome after download: {track}")
    except Exception as e:
        import logging
        logging.getLogger("musicseeker").error(f"Add to playlist error: {e}")
