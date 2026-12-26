"""The DJ desk's library pool: the measured values of every analysed track the caller owns.

Ownership is the caller's own folder <MUSIC_DIR>/<user>/ and nothing else. A track is
matched to the BPM cache (keyed artist::name, shared by all users) by the layout the
downloader writes: <artist>/.../<title>.<ext>. No tag is read, so a walk is cheap.
"""

import gzip
import json
import os
import time

from app.services import mixes, player
from app.services.bpm import FEATURE_VERSION

AUDIO_EXTS = ("flac", "mp3", "opus", "m4a")
ENERGY_MIN_VERSION = 3   # older energy measured loudness: unknown, not comparable
WALK_TTL = 30.0
FIELDS = ["name", "artist", "bpm", "tempo_feel", "camelot", "energy", "feature_version",
          "confidence", "key_confidence"]

_walks: dict[str, tuple[float, set]] = {}


def _key(artist: str, title: str) -> tuple[str, str]:
    return (player._sanitize(player.nfc(artist)).lower(), player._sanitize(player.nfc(title)).lower())


def _own_keys(root: str) -> set:
    """(artist folder, file stem) of every audio file under the user's folder."""
    hit = _walks.get(root)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    keys = set()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != mixes.MIX_ALBUM]
        rel = os.path.relpath(dirpath, root)
        if rel == ".":
            continue
        artist = rel.split(os.sep)[0]
        for fn in filenames:
            stem, _, ext = fn.rpartition(".")
            if stem and not fn.startswith(".") and ext.lower() in AUDIO_EXTS:
                keys.add(_key(artist, stem))
    _walks[root] = (time.monotonic() + WALK_TTL, keys)
    return keys


def _row(e: dict) -> list:
    version = e.get("feature_version") or 0
    energy = e.get("energy") if version >= ENERGY_MIN_VERSION else None
    return [e.get("name"), e.get("artist", ""), e.get("bpm"), e.get("tempo_feel"), e.get("camelot"),
            energy, version, e.get("confidence"), e.get("key_confidence")]


def library_payload(music_dir: str, username: str, entries: list, compress: bool) -> bytes:
    """The whole answer as bytes. Blocking: run it in a thread."""
    try:
        own = _own_keys(mixes.user_root(music_dir, username))
    except mixes.MixPathError:
        own = set()
    rows, seen = [], set()
    for e in entries:
        name, artist = e.get("name"), e.get("artist", "")
        if not name or not e.get("bpm"):
            continue
        key = _key(artist, name)
        if key in own and key not in seen and not mixes.is_mix(name, artist):
            seen.add(key)
            rows.append(_row(e))
    rows.sort(key=lambda r: ((r[1] or "").lower(), r[0].lower()))
    body = json.dumps({"feature_version": FEATURE_VERSION, "fields": FIELDS, "rows": rows},
                      separators=(",", ":")).encode()
    return gzip.compress(body, 5) if compress else body
