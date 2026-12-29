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

import httpx

from app.services import desklib, library, mixes

PAGE = 500          # songs per search3 call
MAX_CALLS = 40      # per list build: 20 000 songs in the shared library
TTL = 60.0
LENGTHS_TIMEOUT = 3.0  # the DJ desk waits no longer for a nicety

_lists: dict[str, tuple[float, list]] = {}
_locks: dict[str, asyncio.Lock] = {}


class LibraryUnavailable(Exception):
    pass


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
    files = set().union(*desklib._own_files(root))
    out, seen = [], set()
    for s in sorted(songs, key=lambda s: s.get("created") or "", reverse=True):
        title = s.get("title") or ""
        key = next((k for a in _artists(s) if (k := desklib._key(a, title)) in files), None)
        # The same song in another user's folder is a second Navidrome entry of one own file.
        if not key or key in seen:
            continue
        seen.add(key)
        track = {"id": s.get("id", ""), "name": title, "artist": s.get("artist", ""),
                 "album": s.get("album", ""), "duration_ms": (s.get("duration") or 0) * 1000,
                 "image": f"/api/library/cover/{s['coverArt']}" if s.get("coverArt") else "",
                 "type": "track", "owned": True}
        out.append((_fold(f"{title}\n{track['artist']}\n{track['album']}"), track))
    return out


async def _list(music_dir: str, username: str) -> list[tuple[str, dict]]:
    try:
        root = mixes.user_root(music_dir, username)
    except mixes.MixPathError:
        return []
    async with _locks.setdefault(username, asyncio.Lock()):
        hit = _lists.get(username)
        if hit and hit[0] > time.monotonic():
            return hit[1]
        try:
            songs = await _all_songs()
        except (httpx.HTTPError, ValueError) as e:
            raise LibraryUnavailable("Navidrome did not answer") from e
        rows = await asyncio.to_thread(_own, songs, root)
        now = time.monotonic()
        for name in [n for n, (until, _) in _lists.items() if until <= now]:
            del _lists[name]
        _lists[username] = (now + TTL, rows)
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


async def lengths(music_dir: str, username: str) -> dict[tuple[str, str], int]:
    """Track lengths in ms by desklib key. Nice to have: {} when Navidrome is slow or down."""
    try:
        rows = await asyncio.wait_for(_list(music_dir, username), LENGTHS_TIMEOUT)
    except (LibraryUnavailable, asyncio.TimeoutError):
        return {}
    return {desklib._key(t["artist"], t["name"]): t["duration_ms"] for _, t in rows if t["duration_ms"]}


async def tracks(music_dir: str, username: str, q: str, offset: int, limit: int) -> dict:
    found = _match(await _list(music_dir, username), q)
    end = offset + limit
    return {"tracks": found[offset:end], "total": len(found),
            "next_offset": end if end < len(found) else None}
