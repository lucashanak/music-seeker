"""Soulseek through slskd: find a song, fetch one file.

A peer's file is known only by its path, size and (mostly) length, so a hit counts only when the
path holds every word of the title and of the artist and no version word we did not ask for.
Peers refuse, queue and vanish: the caller gets a list of candidates and tries them in turn."""
import asyncio
import os
import re
import time
import unicodedata
import urllib.parse

import httpx

SEARCH_LIMIT = 90           # s; an idle search ends by itself 6 s after its last answer
STALL_LIMIT = 180           # s without a new byte: the next peer
FETCH_LIMIT = 15 * 60

# A word that makes another recording of it. Present on one side only = not the same song.
_VERSION = {"live", "remix", "rmx", "mix", "acoustic", "karaoke", "instrumental", "cover", "demo",
            "edit", "extended", "acapella", "sped", "slowed", "nightcore", "unplugged", "orchestral",
            "ii", "iii", "iv", "pt", "part", "reprise"}


def words(text: str) -> list[str]:
    """Lower case, no diacritics, apostrophes joined ("Wavin' Flag" = "wavin flag")."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(c for c in text if not unicodedata.combining(c)).casefold()
    return re.findall(r"[^\W_]+", re.sub(r"['’`´]", "", text))


def _core(title: str) -> str:
    """The title without "(feat. …)", "- Remastered 2011" and the like."""
    short = re.sub(r"\s*[\(\[].*?[\)\]]", "", title or "")
    short = re.sub(r"\s+-\s+.*(remaster|version|edit|live|mono|stereo).*$", "", short, flags=re.I)
    return short if words(short) else (title or "")


def _first_artist(artist: str) -> str:
    return re.split(r"\s*[,;•&/]\s*|\s+(?:feat\.?|ft\.?|x|and)\s+", artist or "", flags=re.I)[0]


def query(artist: str, title: str) -> str:
    """Peers split "K'naan" at the apostrophe, so the query does too."""
    def split(text):
        return words(re.sub(r"['’`´]", " ", text))
    return " ".join(split(_first_artist(artist)) + split(_core(title)))


def _has(wanted: list[str], words_there: list[str]) -> bool:
    """All the words, or the same letters split elsewhere ("K_NAAN" = "K'NAAN"), on word borders."""
    if set(wanted) <= set(words_there):
        return True
    joined = "".join(wanted)
    return any("".join(words_there[i:j]) == joined for i in range(len(words_there))
               for j in range(i + 1, min(i + 9, len(words_there) + 1)))


def extra_words(path: str, artist: str, title: str) -> int:
    """Words of the file name that neither the song nor its folders explain."""
    parts = re.split(r"[\\/]", path)
    known = set(words(f"{title} {artist} {' '.join(parts[:-1])}"))
    return sum(w not in known and not w.isdigit() for w in words(parts[-1].rsplit(".", 1)[0]))


def is_this_song(path: str, artist: str, title: str) -> bool:
    parts = re.split(r"[\\/]", path)
    name = words(parts[-1].rsplit(".", 1)[0])
    where = words(" ".join(parts[-4:]))
    wanted = words(_core(title))
    if not wanted or not _has(wanted, name) or not _has(words(_first_artist(artist)), where):
        return False
    return set(name) & _VERSION <= set(words(f"{title} {artist}")) and \
        set(words(title)) & _VERSION <= set(words(" ".join(parts[-2:])))


def candidates(responses: list, artist: str, title: str, exts: set[str], length: float = 0) -> list[tuple[str, dict]]:
    """[(peer, file)], the one most likely to arrive soon first. With `length` only files within
    3 s of it; CD quality before hi-res, which is three times the size for the same ears."""
    out = []
    for r in responses or []:
        for f in r.get("files") or []:
            path = f.get("filename", "")
            if path.rsplit(".", 1)[-1].lower() not in exts or (f.get("size") or 0) < 500_000:
                continue
            if length and abs((f.get("length") or 0) - length) > 3:
                continue
            if not is_this_song(path, artist, title):
                continue
            hires = (f.get("bitDepth") or 16) > 16 or (f.get("sampleRate") or 44100) > 48000
            out.append(((not r.get("hasFreeUploadSlot"), hires, r.get("queueLength") or 0,
                         -(r.get("uploadSpeed") or 0)), r.get("username", ""), f))
    out.sort(key=lambda c: c[0])
    seen, best = set(), []
    for _, peer, f in out:
        if peer not in seen:            # one file a peer: who refuses one refuses the other
            seen.add(peer)
            best.append((peer, f))
    return best


async def _api(method: str, path: str, body=None):
    from app.services import downloader
    return await downloader._slskd_api(method, path, body)


_searching = asyncio.Lock()


async def search(text: str) -> list:
    """The peers' answers, one search at a time: slskd answers 429 to a second one, and the
    Soulseek server bans who searches too fast."""
    async with _searching:
        return await _search(text)


async def _search(text: str) -> list:
    """slskd hands the answers over only once the search has ended."""
    for wait in (5, 15, 30, None):
        try:
            started = await _api("POST", "searches", {"searchText": text, "searchTimeout": 6000,
                                                      "responseLimit": 100, "fileLimit": 3000})
            break
        except httpx.HTTPStatusError as e:
            if e.response.status_code != 429 or wait is None:
                raise
            await asyncio.sleep(wait)
    sid = (started or {}).get("id") if isinstance(started, dict) else None
    if not sid:
        return []
    try:
        deadline = time.monotonic() + SEARCH_LIMIT
        while time.monotonic() < deadline:
            await asyncio.sleep(2)
            state = await _api("GET", f"searches/{sid}")
            if isinstance(state, dict) and (state.get("isComplete") or "Completed" in state.get("state", "")):
                return await _api("GET", f"searches/{sid}/responses") or []
        return []
    finally:
        try:
            await _api("DELETE", f"searches/{sid}")
        except Exception:
            pass


def drop_empty_folder(folder: str) -> None:
    """slskd makes a folder per album; the emptied one goes, the download root stays."""
    from app.services import downloader
    if os.path.realpath(folder) != os.path.realpath(downloader._slskd_download_dir()):
        try:
            os.rmdir(folder)
        except OSError:
            pass


async def fetch(peer: str, file: dict) -> str | None:
    """Download one file; its path in slskd's folder, or None. Nothing stays queued behind."""
    from app.services import downloader
    name = file.get("filename", "")
    who = urllib.parse.quote(peer, safe="")
    end = time.monotonic() + FETCH_LIMIT
    got, moved, tid = -1, time.monotonic(), None

    async def transfer() -> dict | None:
        data = await _api("GET", f"transfers/downloads/{who}")
        mine = [f for d in data.get("directories", []) for f in d.get("files", [])
                if f.get("filename") == name] if isinstance(data, dict) else []
        return max(mine, key=lambda f: f.get("requestedAt") or "") if mine else None
    try:
        await _api("POST", f"transfers/downloads/{who}", [{"filename": name, "size": file.get("size")}])
        while time.monotonic() < end and time.monotonic() - moved < STALL_LIMIT:
            await asyncio.sleep(2)
            last = await transfer()
            if not last:
                continue
            tid, state = last.get("id"), last.get("state", "")
            if "Succeeded" in state:
                for _ in range(6):          # the file may show up a moment after the state
                    # Names like "01 - Intro.flac" repeat, hence the size.
                    path = await asyncio.to_thread(downloader._find_completed_slskd_file,
                                                   re.split(r"[\\/]", name)[-1], None, file.get("size"))
                    if path:
                        return path
                    await asyncio.sleep(2)
                return None
            if "Completed" in state:        # Errored, Rejected, Cancelled, TimedOut
                return None
            if (last.get("bytesTransferred") or 0) > got:
                got, moved = last.get("bytesTransferred") or 0, time.monotonic()
        return None
    except httpx.HTTPStatusError:           # this peer is offline or refuses: the next one may not
        return None
    finally:
        try:
            tid = tid or ((await transfer()) or {}).get("id")
            if tid:
                await _api("DELETE", f"transfers/downloads/{who}/{tid}?remove=true")
        except Exception:
            pass
