"""Server side of the apps' offline mode. See docs/offline-app.md."""

import asyncio
import gzip
import hashlib
import io
import json
import logging
import os
import tarfile
import threading
from collections import Counter
from dataclasses import dataclass

import httpx

from app.services import library, player
from app.services.bpm import drop_file_cache

logger = logging.getLogger("musicseeker.offline")

STATIC_DIR = "static"
DATA_DIR = os.environ.get("DATA_DIR", "/app/data")


# ── The page as one file ──

@dataclass(frozen=True)
class Bundle:
    build: str
    sha256: str
    data: bytes


_bundle: Bundle | None = None
_bundle_lock = threading.Lock()


def ui_bundle() -> Bundle:
    """index.html and everything under static/, as this process serves them. Built once:
    the files change only with the container (entrypoint.sh stamps them before start)."""
    global _bundle
    with _bundle_lock:
        if _bundle is None:
            _bundle = build_bundle(STATIC_DIR)
        return _bundle


def build_bundle(root: str) -> Bundle:
    names = []
    for folder, _dirs, files in os.walk(root):
        names += [os.path.join(folder, f) for f in files if not f.startswith(".")]
    digest = hashlib.sha256()
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for path in sorted(names):
            with open(path, "rb") as f:
                data = f.read()
            rel = "static/" + os.path.relpath(path, root).replace(os.sep, "/")
            digest.update(rel.encode() + b"\0" + hashlib.sha256(data).digest())
            info = tarfile.TarInfo(rel)      # no owner or mtime: same files, same bytes
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    data = gzip.compress(raw.getvalue(), 6, mtime=0)
    return Bundle(digest.hexdigest()[:16], hashlib.sha256(data).hexdigest(), data)


# ── Finished audio files ──

class NotInLibrary(Exception):
    pass


class AudioUnavailable(Exception):
    pass


# An offline playlist asks for hundreds of these; the listener's own transcodes must not queue
# behind them.
_build_slots = asyncio.Semaphore(2)
_MIME = {".mp3": "audio/mpeg", ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac",
         ".opus": "audio/ogg", ".ogg": "audio/ogg", ".wav": "audio/wav"}


async def audio_file(name: str, artist: str, quality: str, opus: int = 0) -> tuple[str, str]:
    try:
        result = await player.resolve_owned(name, artist)
    except Exception as e:
        raise AudioUnavailable(name) from e       # Navidrome is away: not the same as "not owned"
    if not result:
        raise NotInLibrary(name)
    original = quality == "original"
    async with _build_slots:
        if result["source"] == "local":
            path = result["path"]
            # Only who says so plays Opus: for the others a stored Opus becomes an MP3 as well.
            if not ((opus or quality == "opus") and player.is_opus(path)) and (player.is_opus(path) or not original and player.wants_local_transcode(path)):
                source, path = path, await player.cache_local_transcode(path, bulk=True, opus=quality == "opus")
                # Hundreds of these in a row: the page cache counts against the memory limit.
                await asyncio.to_thread(drop_file_cache, source)
                if opus == 2 and path and player.is_opus(path):
                    ogg, path = path, await player.boxed(path, 2, bulk=True, source=source)
                    await asyncio.to_thread(drop_file_cache, ogg)
            else:
                path = await player.boxed(path, opus, bulk=True)
        else:
            path = await player.cache_navidrome_stream(result["song_id"], lossless=original,
                                                       raw_ext=result.get("raw_ext"), ext=result.get("ext"))
    if not path or not os.path.exists(path):
        player.invalidate_cache(name, artist)
        raise AudioUnavailable(name)
    return path, _MIME.get(os.path.splitext(path)[1].lower(), "application/octet-stream")


# ── Playlist edits made offline ──

def merge_rows(base: list[str], mine: list[str], theirs: list[str]) -> list[str]:
    """Three-way merge of a playlist: `base` = what the device had when it went offline,
    `mine` = after the edits there, `theirs` = the playlist now. Rows removed here go, rows
    added here come; if the playlist changed meanwhile its order stands and additions go to
    the end. Nothing either side added is lost."""
    if theirs == base:
        return list(mine)
    if mine == base or theirs == mine:
        return list(theirs)
    removed = Counter(base) - Counter(mine)
    added = Counter(mine) - Counter(base)
    out = []
    # From the end: of two copies the later one is the one that goes.
    for sid in reversed(theirs):
        if removed[sid] > 0:
            removed[sid] -= 1
        else:
            out.append(sid)
    out.reverse()
    # Added on both sides counts once.
    both = Counter(theirs) - Counter(base)
    for sid in mine:
        if added[sid] > 0:
            added[sid] -= 1
            if both[sid] > 0:
                both[sid] -= 1
            else:
                out.append(sid)
    return out


OPS_KEEP = 500
_ops_lock = asyncio.Lock()


def _ops_file() -> str:
    return os.path.join(DATA_DIR, "offline_ops.json")


def _load_ops() -> dict:
    try:
        with open(_ops_file()) as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_ops(ops: dict) -> None:
    tmp = _ops_file() + ".tmp"
    with open(tmp, "w") as f:
        json.dump(ops, f)
    os.replace(tmp, _ops_file())


async def _remember(key: str, result: dict) -> None:
    ops = await asyncio.to_thread(_load_ops)
    ops.pop(key, None)
    ops[key] = result
    while len(ops) > OPS_KEEP:
        ops.pop(next(iter(ops)))
    await asyncio.to_thread(_save_ops, ops)


async def merge_playlist(user: dict, owner: str, op_id: str, playlist_id: str, details: dict | None,
                         base: list[str], mine: list[dict]) -> dict:
    """Bring one playlist's offline edits in. A repeat of the same op (its answer was lost)
    returns the first result and changes nothing."""
    key = f"{user['username']}:{op_id}"
    # One at a time: the repeat of a request still running must see its result.
    async with _ops_lock:
        done = (await asyncio.to_thread(_load_ops)).get(key)
        if done and not done.get("partial"):
            return done
        done = done or {}
        details = details or {}
        try:
            if not playlist_id:
                playlist_id = done.get("id") or await library.create_playlist_and_get_id(
                    details.get("name") or "New playlist", details.get("description") or "")
                if not playlist_id:
                    raise library.TransferError("create refused")
                # Remembered before it is filled: a failure below must not make a second one.
                await _remember(key, {"id": playlist_id, "partial": True})
                details = {}
            async with library.playlist_lock(playlist_id):
                pl = await library.get_playlist(playlist_id)
                if not pl:
                    # Only "no such playlist" is final; the app gives the edit up on it.
                    if await library.subsonic_error("getPlaylist", id=playlist_id) == 70:
                        raise library.TransferMissing(playlist_id)
                    raise library.TransferError("playlist not readable")
                library._check_owner(pl, owner, user.get("username", ""))
                missing = await _find_ids(mine)
                theirs = [t.get("id") for t in pl["tracks"]]
                wanted = merge_rows(base, [r["id"] for r in mine if r.get("id")], theirs)
                if wanted != theirs and not done.get("rows"):
                    if wanted:
                        ok = await library.reorder_playlist(playlist_id, wanted)
                    else:
                        ok = await library.update_playlist(
                            playlist_id, song_indices_to_remove=list(range(len(theirs) - 1, -1, -1)))
                    if not ok:
                        raise library.TransferError("rows refused")
                    # A repeat after a failure below must not take a second copy away.
                    await _remember(key, {"id": playlist_id, "partial": True, "rows": True})
                if details.get("name") or details.get("description") is not None:
                    if not await library.update_playlist_details(
                            playlist_id, name=details.get("name") or None, comment=details.get("description")):
                        raise library.TransferError("details refused")
        except httpx.HTTPError as e:
            raise library.TransferError(str(e))
        # In the order they came: the app learns which song a row added by name is.
        result = {"id": playlist_id, "missing": missing, "ids": [r.get("id") or "" for r in mine]}
        await _remember(key, result)
        return result


async def _find_ids(rows: list[dict]) -> list[dict]:
    """Rows added offline by title only get their song id; the ones the library does not
    hold are returned (the app asks for their download itself)."""
    missing = []
    for r in rows:
        if r.get("id"):
            continue
        r["id"] = await library.find_song_id(r["name"], r["artist"], r.get("album", "")) or ""
        if not r["id"]:
            missing.append({k: r.get(k, "") for k in ("name", "artist", "album")})
    return missing
