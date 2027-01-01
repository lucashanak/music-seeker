"""The caller's own library as a list: every track Navidrome knows that has a file in the
caller's own folder, analysed or not. Serves the search and "Downloaded tracks" of the full
player's side panel.

Navidrome holds one library shared by all users and its `path` is made up from the tags
("Artist/Album/01-02 - Title.flac", no user folder), so it cannot say whose a file is.
Ownership is the walk of the caller's folder, matched by artist and title (desklib).
"""

import asyncio
import time
import unicodedata
from collections import Counter
from datetime import datetime

import httpx

from app.services import desklib, library, mixes

PAGE = 500          # songs per search3 call
MAX_CALLS = 40      # per list build: 20 000 songs in the shared library
TTL = 60.0
LENGTHS_TIMEOUT = 3.0  # the DJ desk waits no longer for a nicety
LENGTHS_RETRY = 60.0   # and does not ask again this soon after a failure
SETTLE = 60.0          # after a change Navidrome is still indexing for about this long:
SETTLE_TTL = 5.0       # its answer is kept only this long

_lists: dict[str, tuple[int, float, list]] = {}
_locks: dict[str, asyncio.Lock] = {}
_builds: dict[str, asyncio.Task] = {}      # listings started for the lengths
_lengths_retry_at: dict[str, float] = {}
_settled_at = 0.0


class LibraryUnavailable(Exception):
    pass


def forget() -> None:
    """Files were added or removed: no list made before now is served again."""
    global _settled_at
    desklib.forget()
    _settled_at = time.monotonic() + SETTLE


def _added(created: str | None) -> int:
    try:
        return int(datetime.fromisoformat(created or "").timestamp())
    except ValueError:
        return 0


def _fold(s: str) -> str:
    """Lower case without diacritics: "Nezapominej" finds "Nezapomínej"."""
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(c for c in s if not unicodedata.combining(c)).lower()


def _artists(song: dict) -> set[str]:
    """Every name the artist folder may carry: the downloader names it after one of them."""
    names = {song.get("artist"), song.get("displayArtist"), song.get("displayAlbumArtist")}
    for key in ("artists", "albumArtists"):
        names |= {a.get("name") for a in song.get(key) or [] if isinstance(a, dict)}
    return {n for n in names if n}


async def _all_songs() -> list[dict]:
    songs: dict[str, dict] = {}
    async with httpx.AsyncClient(base_url=library.NAVIDROME_URL, timeout=15) as client:
        for call in range(MAX_CALLS):
            resp = await client.get("/rest/search3", params=library._params(
                query="", songCount=PAGE, songOffset=call * PAGE, albumCount=0, artistCount=0))
            resp.raise_for_status()
            sr = resp.json().get("subsonic-response", {})
            if sr.get("status") != "ok":      # Navidrome refuses with HTTP 200
                raise LibraryUnavailable("Navidrome refused the listing")
            batch = sr.get("searchResult3", {}).get("song") or []
            for s in batch:
                songs[s.get("id", "")] = s
            if len(batch) < PAGE:
                break
    return list(songs.values())


def _own(songs: list[dict], root: str) -> list[tuple[str, dict]]:
    """[(text to search in, track)], newest first. Blocking (walks the folder)."""
    files = Counter(k for keys in desklib._own_files(root) for k in keys)
    out, albums = [], {}
    for s in sorted(songs, key=lambda s: s.get("created") or "", reverse=True):
        title = s.get("title") or ""
        key = next((k for a in _artists(s) if (k := desklib._key(a, title)) in files), None)
        if not key:
            continue
        # The same song in another user's folder is a second Navidrome entry of one own file;
        # the same title on another album is a row of its own only with an own file for it.
        shown = albums.setdefault(key, set())
        album = _fold(s.get("album"))
        if album in shown or len(shown) >= files[key]:
            continue
        shown.add(album)
        track = {"id": s.get("id", ""), "name": title, "artist": s.get("artist", ""),
                 "album": s.get("album", ""), "duration_ms": (s.get("duration") or 0) * 1000,
                 "image": f"/api/library/cover/{s['coverArt']}" if s.get("coverArt") else "",
                 "type": "track", "owned": True, "added": _added(s.get("created"))}
        out.append((_fold(f"{title}\n{track['artist']}\n{track['album']}"), track))
    return out


async def _list(music_dir: str, username: str) -> list[tuple[str, dict]]:
    try:
        root = mixes.user_root(music_dir, username)
    except mixes.MixPathError:
        return []
    async with _locks.setdefault(username, asyncio.Lock()):
        hit = _lists.get(username)
        generation = desklib._generation
        if hit and hit[0] == generation and hit[1] > time.monotonic():
            return hit[2]
        try:
            songs = await _all_songs()
        except (httpx.HTTPError, ValueError) as e:
            raise LibraryUnavailable("Navidrome did not answer") from e
        rows = await asyncio.to_thread(_own, songs, root)
        now = time.monotonic()
        for name in [n for n, (_, until, _rows) in _lists.items() if until <= now]:
            del _lists[name]
        _lists[username] = (generation, now + (TTL if now >= _settled_at else SETTLE_TTL), rows)
        return rows


def _match(rows: list[tuple[str, dict]], q: str) -> list[dict]:
    words = _fold(q).split()
    if not words:
        return [t for _, t in rows]
    phrase = " ".join(words)
    hits = [(text, t) for text, t in rows if all(w in text for w in words)]
    # Titles and artists that begin with what was typed come before a match inside.
    hits.sort(key=lambda h: not any(line.startswith(phrase) for line in h[0].split("\n")[:2]))
    return [t for _, t in hits]


def _build_done(username: str, task: asyncio.Task) -> None:
    _builds.pop(username, None)
    if not task.cancelled() and task.exception():
        _lengths_retry_at[username] = time.monotonic() + LENGTHS_RETRY


async def lengths(music_dir: str, username: str) -> dict[tuple[str, str], int]:
    """Track lengths in ms by desklib key. Nice to have: {} when Navidrome is slow or down."""
    if _lengths_retry_at.get(username, 0.0) > time.monotonic():
        return {}
    # Its own task: a listing slower than the wait goes on and fills the cache for the next call.
    task = _builds.get(username)
    if not task:
        task = _builds[username] = asyncio.create_task(_list(music_dir, username))
        task.add_done_callback(lambda t: _build_done(username, t))
    await asyncio.wait({task}, timeout=LENGTHS_TIMEOUT)
    if not task.done() or task.cancelled() or task.exception():
        return {}
    # Reversed: of two albums with one title the newest gives the length.
    return {desklib._key(t["artist"], t["name"]): t["duration_ms"]
            for _, t in reversed(task.result()) if t["duration_ms"]}


async def tracks(music_dir: str, username: str, q: str, offset: int, limit: int) -> dict:
    found = _match(await _list(music_dir, username), q)
    end = offset + limit
    return {"tracks": found[offset:end], "total": len(found),
            "next_offset": end if end < len(found) else None}
