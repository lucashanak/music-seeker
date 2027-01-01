"""A song saved from YouTube is replaced by a real FLAC when Soulseek has the same recording.

The song plays and sits in its playlists from the first minute; this runs behind, one song at a
time. Replaced only when the title, artist and length agree, the sound is the same recording and
the spectrum is not one of a re-wrapped MP3 (audiocheck), and while nobody has been playing it:
a running stream must not change its bytes. Navidrome knows a track by its tags, not its path, so
with the same tags it keeps its id and its places in playlists (checked on 0.65)."""
import asyncio
import json
import logging
import os
import shutil
import tempfile
import time
from pathlib import Path

from app.config import DATA_DIR
from app.services import audiocheck, soulseek
from app.services.jsonstore import AtomicJsonFile

log = logging.getLogger("musicseeker.upgrade")
log.setLevel(logging.INFO)

FILE = Path(DATA_DIR) / "lossless_queue.json"
ON = os.environ.get("LOSSLESS_UPGRADE", "1") != "0"
DAY = 24 * 3600
RETRY = (DAY, 7 * DAY, 30 * DAY)        # who shares what changes by the day; then it is given up
QUIET = 30 * 60                         # nobody asked for the song this long
PAUSE = 30                              # s between two songs
PEERS = 4
LOSSY = (".opus", ".m4a")

_store = AtomicJsonFile("lossless")
_queue: dict[str, dict] | None = None   # path -> {title, artist, album, user, tries, next}


def _load() -> dict[str, dict]:
    global _queue
    if _queue is None:
        try:
            _queue = json.loads(FILE.read_text())
        except (OSError, ValueError):
            _queue = {}
    return _queue


async def add(path: str, title: str, artist: str, album: str, username: str) -> None:
    from app.services import downloader
    if not (ON and downloader.SLSKD_API_KEY and path.endswith(LOSSY) and downloader._user_allows_lossless(username)
            and (not username or downloader._may_use(username, "slskd"))):
        return
    _load()[path] = {"title": title, "artist": artist, "album": album, "user": username, "tries": 0, "next": 0}
    await _store.save(FILE, _queue)


def _cover(path: str) -> tuple[bytes, str] | None:
    import base64

    import mutagen
    from mutagen.flac import Picture
    f = mutagen.File(path)
    if f is None or not f.tags:
        return None
    if "covr" in f:
        data = bytes(f["covr"][0])
        return data, "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
    if f.get("metadata_block_picture"):
        pic = Picture(base64.b64decode(f["metadata_block_picture"][0]))
        return pic.data, pic.mime
    return None


def _prepare(src: str, old: str, out: str, job: dict) -> bool:
    """`src`'s audio with the old file's tags. Strangers' tags and pictures do not come along."""
    from app.services import mixes
    if audiocheck._run(["-y", "-i", src, "-map", "0:a:0", "-map_metadata", "-1", "-c", "copy", out]) is None:
        return False
    mixes.write_tags(out, {"title": job["title"], "uploader": job["artist"], "album": job["album"],
                           "album_artist": ""}, _cover(old))
    mixes.release_page_cache(out)
    return True


def _why_not(got: str, old: str, length: float) -> str:
    """"" when `got` may replace `old`."""
    import mutagen
    try:
        info = mutagen.File(got).info
        if abs(info.length - length) > 3:
            return f"length {info.length:.0f} s instead of {length:.0f} s"
    except Exception:
        return "unreadable"
    if not audiocheck.intact(got):
        return "damaged"
    top = audiocheck.cutoff(got)
    if top:
        return f"not lossless, nothing above {top:.0f} Hz"
    diff = audiocheck.difference(old, got)
    return "" if diff < audiocheck.SAME_RECORDING else f"another recording ({diff:.2f})"


def _in_use(path: str) -> bool:
    from app.services import player
    return time.monotonic() - player.last_asked.get(path, -QUIET) < QUIET


async def _replace(path: str, job: dict) -> str:
    """"done", "busy" (somebody listens, ask again soon) or "none"."""
    from app.services import bpm, downloader, mixes, player
    length = await asyncio.to_thread(player.audio_duration, path) or 0
    if not length:
        return "none"
    label = f"{job['artist']} - {job['title']}"
    found = await soulseek.search(soulseek.query(job["artist"], job["title"]))
    hits = soulseek.candidates(found, job["artist"], job["title"], {"flac"}, length)
    log.info("%s: %d peers, %d matching FLACs", label, len(found), len(hits))
    scratch = f"{downloader.MUSIC_DIR}/.yt-dl"
    os.makedirs(scratch, exist_ok=True)
    for peer, file in hits[:PEERS]:
        got = await soulseek.fetch(peer, file)
        if not got:
            continue
        work = tempfile.mkdtemp(dir=scratch)
        try:
            src = shutil.move(got, os.path.join(work, "in.flac"))
            soulseek.drop_empty_folder(os.path.dirname(got))
            reason = await asyncio.to_thread(_why_not, src, path, length)
            if reason:
                log.info("%s: refused, %s", label, reason)
                continue
            out = os.path.join(work, "out.flac")
            if not await asyncio.to_thread(_prepare, src, path, out, job):
                continue
            dest = path.rsplit(".", 1)[0] + ".flac"
            if not os.path.exists(path) or os.path.exists(dest):
                return "done"               # deleted or replaced by hand meanwhile
            if _in_use(path):
                return "busy"
            os.replace(out, dest)
            os.unlink(path)
            player.invalidate_cache(job["title"], job["artist"])
            log.info("%s: replaced by a FLAC, %.0f MB", label, os.path.getsize(dest) / 1e6)
            await downloader._trigger_navidrome_scan()
            # The old beat grid belongs to the video, which may start a moment later.
            await downloader._analyze(dest, job["title"], job["artist"])
            return "done"
        finally:
            await asyncio.to_thread(shutil.rmtree, work, True)
    return "none"


async def step() -> bool:
    """Handle the one song that is due. False = nothing to do now."""
    queue = _load()
    due = [(j["next"], p) for p, j in queue.items() if j["next"] <= time.time()]
    if not due:
        return False
    path = min(due)[1]
    job = queue[path]
    if not os.path.exists(path):
        queue.pop(path)
    elif _in_use(path):
        job["next"] = time.time() + QUIET
    else:
        try:
            result = await _replace(path, job)
        except Exception as e:              # slskd down, disk full: the song stays as it is
            log.warning("%s - %s: %s", job["artist"], job["title"], e)
            result = "busy"
        if result == "busy":
            job["next"] = time.time() + QUIET
        elif result == "done" or job["tries"] >= len(RETRY):
            queue.pop(path, None)
        else:
            job["next"] = time.time() + RETRY[job["tries"]]
            job["tries"] += 1
    await _store.save(FILE, queue)
    return True


async def run() -> None:
    while True:
        try:
            await asyncio.sleep(PAUSE if await step() else 60)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.warning("lossless queue: %s", e)
            await asyncio.sleep(300)
