"""The store of audio fetched from YouTube: each song once, as YouTube holds it.

`<MUSIC_DIR>/.yt-cache` (a dot-directory: the library walk and Navidrome skip it), so it
outlives a container recreate, unlike /tmp. Per song, keyed by title + artist:

- `<key>.opus` / `.m4a` (or `.mp3` for a source that is neither): the audio, never re-encoded
  for the first two. Oldest-played files go once the store is over its cap.
- `<key>.json`: which video it is and which uploads the listener called wrong. Kept when the
  audio is evicted: a download or a refetch then needs no search.

Measured 2027-01-01 on two songs: YouTube's Opus reaches ~20 kHz, its AAC is cut at ~16 kHz,
and the analysis reads Ogg Opus directly. Hence Opus first."""
import hashlib
import json
import os
import tempfile

MAX_BYTES = int(float(os.environ.get("YT_CACHE_GB") or 100) * 1024 ** 3)
EXTS = ("opus", "m4a", "mp3")
REJECTED_MAX = 20

# yt-dlp's choice, for playback and downloads alike.
FORMAT = "bestaudio[acodec=opus]/bestaudio[acodec^=mp4a]/bestaudio"
# An hour of speech: what every device plays as it is, without an hour-long transcode.
FORMAT_LONG = "bestaudio[acodec^=mp4a]/bestaudio"


def folder() -> str:
    from app.services import player
    if player.MUSIC_DIR.is_dir():
        return os.path.join(str(player.MUSIC_DIR), ".yt-cache")
    return os.path.join(tempfile.gettempdir(), "ms-yt-cache")


def base(name: str, artist: str) -> str:
    from app.services.player import nfc
    key = f"{nfc(artist).strip()}:{nfc(name).strip()}".lower()
    return os.path.join(folder(), hashlib.md5(key.encode()).hexdigest()[:16])


def ext_of(acodec: str) -> str:
    acodec = (acodec or "").lower()
    return "opus" if acodec == "opus" else "m4a" if acodec.startswith("mp4a") else "mp3"


def find(name: str, artist: str) -> str | None:
    """The stored audio of this song, or None."""
    stem = base(name, artist)
    for ext in EXTS:
        path = f"{stem}.{ext}"
        try:
            if os.path.getsize(path) > 0:
                return path
        except OSError:
            continue
    return None


def holds(path: str) -> bool:
    return os.path.realpath(path).startswith(os.path.realpath(folder()) + os.sep)


def _meta(name: str, artist: str) -> dict:
    try:
        with open(base(name, artist) + ".json", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_meta(name: str, artist: str, meta: dict) -> None:
    path = base(name, artist) + ".json"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump({**meta, "name": name, "artist": artist}, f, ensure_ascii=False)
        os.replace(path + ".tmp", path)
    except OSError:
        pass        # a note that saves a search, never a reason to fail


def video(name: str, artist: str) -> str:
    """The video this song was last taken from, unless the listener rejected it."""
    meta = _meta(name, artist)
    vid = str(meta.get("video") or "")
    return "" if vid in (meta.get("rejected") or []) else vid


def rejected(name: str, artist: str) -> set[str]:
    return set(_meta(name, artist).get("rejected") or [])


def remember(name: str, artist: str, video_id: str) -> None:
    if not video_id:
        return
    meta = _meta(name, artist)
    if meta.get("video") != video_id:
        _save_meta(name, artist, {**meta, "video": video_id})


def reject(name: str, artist: str) -> bool:
    """The listener says this is another recording: drop the audio, never pick that video
    first again. False when nothing is known about the song."""
    meta = _meta(name, artist)
    vid = meta.get("video")
    path = find(name, artist)
    if not vid and not path:
        return False
    gone = [v for v in meta.get("rejected") or [] if v != vid] + ([vid] if vid else [])
    _save_meta(name, artist, {"rejected": gone[-REJECTED_MAX:]})
    for ext in EXTS:
        try:
            os.unlink(f"{base(name, artist)}.{ext}")
        except OSError:
            pass
    return True


def last_choice(candidates: list[dict], bad: set[str]) -> list[dict]:
    """Rejected uploads go to the end, not away: the only upload there is beats silence."""
    return [c for c in candidates if c.get("id") not in bad] + [c for c in candidates if c.get("id") in bad]


def evict() -> None:
    from app.services import player
    player.evict_cache_dir(folder(), MAX_BYTES, skip=lambda p: p.endswith(".json"))
