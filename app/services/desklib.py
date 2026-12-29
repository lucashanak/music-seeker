"""The DJ desk's library pool: the measured values of every analysed track the caller owns.

Ownership is the caller's own folder <MUSIC_DIR>/<user>/ and nothing else. A track is
matched to the BPM cache (keyed artist::name, shared by all users) by the layout the
downloader writes: <artist>/.../<title>.<ext>. No tag is read, so a walk is cheap.
"""

import gzip
import json
import os
import re
import time

from app.services import mixes, player
from app.services.bpm import FEATURE_VERSION

AUDIO_EXTS = ("flac", "mp3", "opus", "m4a")
ENERGY_MIN_VERSION = 3   # older energy measured loudness: unknown, not comparable
WALK_TTL = 30.0
TRACK_NUMBER = re.compile(r"^\d{1,3}(\s*[.\-_]\s+|\s+-\s*)")   # "03 - Title", "03. Title"
FIELDS = ["name", "artist", "bpm", "tempo_feel", "camelot", "energy", "feature_version",
          "confidence", "key_confidence", "duration_ms"]

_walks: dict[str, tuple[int, float, list]] = {}
# Which state of the folders a walk (and ownlib's list) belongs to. A walk that was under
# way when a file came or went is stored under the old number, so it is never served.
_generation = 0


def forget() -> None:
    """A file was added to or removed from some user's folder: the next walk is a real one."""
    global _generation
    _generation += 1


def _key(artist: str, title: str) -> tuple[str, str]:
    return (player._sanitize(player.nfc(artist)).lower(), player._sanitize(player.nfc(title)).lower())


def _own_files(root: str) -> list:
    """Per audio file under the user's folder, the (artist folder, title) keys it answers to:
    the file name, and the file name without a leading track number."""
    hit = _walks.get(root)
    generation = _generation
    if hit and hit[0] == generation and hit[1] > time.monotonic():
        return hit[2]
    files = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != mixes.MIX_ALBUM]
        rel = os.path.relpath(dirpath, root)
        if rel == ".":
            continue
        artist = rel.split(os.sep)[0]
        for fn in filenames:
            stem, _, ext = fn.rpartition(".")
            if stem and not fn.startswith(".") and ext.lower() in AUDIO_EXTS:
                files.append({_key(artist, stem), _key(artist, TRACK_NUMBER.sub("", stem))})
    _walks[root] = (generation, time.monotonic() + WALK_TTL, files)
    return files


def _row(e: dict, duration_ms: int | None) -> list:
    version = e.get("feature_version") or 0
    energy = e.get("energy") if version >= ENERGY_MIN_VERSION else None
    return [e.get("name"), e.get("artist", ""), e.get("bpm"), e.get("tempo_feel"), e.get("camelot"),
            energy, version, e.get("confidence"), e.get("key_confidence"), duration_ms]


def library_payload(music_dir: str, username: str, entries: list, compress: bool,
                    lengths: dict | None = None) -> bytes:
    """The whole answer as bytes. Blocking: run it in a thread. `lengths`: _key -> ms."""
    try:
        files = _own_files(mixes.user_root(music_dir, username))
    except mixes.MixPathError:
        files = []
    own = set().union(*files)
    rows, seen = [], set()
    for e in entries:
        name, artist = e.get("name"), e.get("artist", "")
        if not name or not e.get("bpm"):
            continue
        key = _key(artist, name)
        if key in own and key not in seen and not mixes.is_mix(name, artist):
            seen.add(key)
            rows.append(_row(e, (lengths or {}).get(key)))
    rows.sort(key=lambda r: ((r[1] or "").lower(), r[0].lower()))
    # How much of the folder the list covers; the rest is not analysed or named differently.
    unmatched = sum(1 for keys in files if not keys & seen)
    body = json.dumps({"feature_version": FEATURE_VERSION, "files": len(files), "unmatched": unmatched,
                       "fields": FIELDS, "rows": rows},
                      separators=(",", ":")).encode()
    return gzip.compress(body, 5) if compress else body
