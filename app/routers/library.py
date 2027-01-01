from collections import Counter
from fastapi import APIRouter, HTTPException, Depends, Query, Request

import asyncio
import httpx
import json
import os
import threading
import time

from typing import Literal

from pydantic import BaseModel

from app.models import CreatePlaylistRequest, PlaylistDetailsRequest, PlaylistCoverRequest, AddTracksByIdRequest, ReorderRequest, RemoveTracksRequest, AddTrackByNameRequest, DeleteAlbumRequest, LikeRequest
from app.services import auth, library, downloader, ownlib, player, navidrome_admin
from app.services.jobs import create_job
from app.dependencies import _get_device_id, bind_navidrome_creds
from fastapi.responses import Response


class ReplaceByNameRequest(BaseModel):
    tracks: list[dict]


class BatchAddRequest(BaseModel):
    tracks: list[dict]
    # When False, only mirror already-in-library tracks into the playlist and
    # report the rest as `missing` WITHOUT kicking off yt-dlp downloads. Used by
    # the queue/Up Next mirror so that merely queueing a track doesn't pull it
    # into the library — missing tracks just stream on demand (like Play All).
    download: bool = True
    # False for the queue mirrors (player addToQueue into the playing playlist):
    # they keep the playlist row for row with the queue, and the queue's ✕ removes
    # by that position — a skipped duplicate would make it remove the original row.
    dedupe: bool = True


class TransferRequest(BaseModel):
    from_id: str
    from_index: int
    song_id: str
    to_id: str
    to_index: int | None = None   # None = append at the end
    mode: Literal["move", "copy"] = "move"


router = APIRouter(prefix="/api/library", tags=["library"])


# ── Server-side liked set (per-user, persisted JSON; mirrors users/settings) ──
DATA_DIR = os.environ.get("DATA_DIR", "/app/data")
LIKES_FILE = os.path.join(DATA_DIR, "likes.json")
_likes_lock = threading.Lock()

# ── App-side playlist cover overrides (Subsonic can't store an arbitrary cover
# URL, so we persist {playlist_id: image_url} here and merge it into responses) ──
PLAYLIST_COVERS_FILE = os.path.join(DATA_DIR, "playlist_covers.json")
_covers_lock = threading.Lock()


def _load_playlist_covers() -> dict:
    """Load the cover override map: {playlist_id: image_url}."""
    if os.path.exists(PLAYLIST_COVERS_FILE):
        try:
            with open(PLAYLIST_COVERS_FILE) as f:
                return json.load(f)
        except (json.JSONDecodeError, OSError):
            pass
    return {}


def _save_playlist_covers(data: dict):
    # Atomic write (same pattern as likes.json): temp file + os.replace so a
    # crash mid-dump can't truncate and wipe all overrides.
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = PLAYLIST_COVERS_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, PLAYLIST_COVERS_FILE)


def _like_key(req: LikeRequest) -> str:
    """Stable per-track key: by id when present, else lowercased 'artist:name'."""
    if req.id:
        return req.id
    return f"{(req.artist or '').lower().strip()}:{(req.name or '').lower().strip()}"


def _load_likes() -> dict:
    """Load the per-user liked map: {username: {key: track_dict}}."""
    if os.path.exists(LIKES_FILE):
        try:
            with open(LIKES_FILE) as f:
                return json.load(f)
        except (json.JSONDecodeError, OSError):
            pass
    return {}


def _save_likes(data: dict):
    # Atomic write: a crash mid-dump would otherwise truncate likes.json and
    # _load_likes() would silently drop ALL users' likes. Write a temp file in the
    # same dir, then os.replace() (atomic on the same filesystem).
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = LIKES_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, LIKES_FILE)


async def _playlists_containing(playlists: list, name: str, artist: str) -> list:
    """Return [{id, name}] for playlists that contain the given track.

    Fetches playlist details with bounded concurrency (avoids serial N+1
    Navidrome round-trips on large libraries while capping parallel load).
    """
    sem = asyncio.Semaphore(8)

    async def _check(pl: dict):
        async with sem:
            detail = await library.get_playlist(pl["id"])
        if not detail:
            return None
        for t in detail["tracks"]:
            if library._matches(t.get("name", ""), name) and library._artist_matches(t.get("artist", ""), artist):
                return {"id": pl["id"], "name": pl["name"]}
        return None

    results = await asyncio.gather(*[_check(pl) for pl in playlists])
    return [r for r in results if r]


@router.get("/cover/{cover_id}")
async def get_cover_art(cover_id: str):
    data = await library.get_cover_art(cover_id)
    if not data:
        raise HTTPException(404, "Cover art not found")
    return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})


def _own_playlists_owner(user: dict) -> str:
    """The Navidrome account whose playlists are this user's own. The admin talks
    through the service account and owns its playlists; anyone else on the
    service account (their own account could not be provisioned) owns none of
    them — "" matches no playlist."""
    bound = library.bound_navidrome_user()
    if bound:
        return bound
    if user.get("username") == navidrome_admin.NAVIDROME_ADMIN_USER:
        return library.NAVIDROME_USER
    return ""


async def _own_playlist(playlist_id: str, user: dict) -> dict:
    """The playlist, if the caller may write it — 404 when Navidrome does not show
    it, 403 when it is someone else's. Every endpoint that changes a playlist
    calls this BEFORE its first write (the playlist manager checks the same rule
    through `library.owns_playlist` inside its lock)."""
    try:
        pl = await library.get_playlist(playlist_id)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Navidrome unavailable ({e})")
    if not pl:
        raise HTTPException(404, "Playlist not found")
    if not library.owns_playlist(pl, _own_playlists_owner(user), user.get("username", "")):
        raise HTTPException(403, "Not your playlist")
    return pl


@router.get("/playlists")
async def get_playlists(user: dict = Depends(bind_navidrome_creds)):
    playlists = await library.get_playlists()
    me = _own_playlists_owner(user)
    for p in playlists:
        p["own"] = bool(me) and p.get("owner") == me
    # Hide internal temp playlists (Up Next + Radio) from the library UI
    playlists = [p for p in playlists if not library.is_temp_playlist_name(p.get("name", ""))]
    # Apply app-side cover overrides (override wins over track-derived art)
    with _covers_lock:
        covers = _load_playlist_covers()
    for p in playlists:
        override = covers.get(str(p.get("id", "")))
        if override:
            p["image"] = override
    return {"playlists": playlists}


@router.get("/tracks")
async def get_own_tracks(q: str = Query("", max_length=200), offset: int = Query(0, ge=0),
                         limit: int = Query(50, ge=1, le=100),
                         user: dict = Depends(bind_navidrome_creds)):
    """Tracks in the caller's OWN folder: matching `q`, or all of them, newest first."""
    try:
        return await ownlib.tracks(downloader.MUSIC_DIR, user.get("username", ""), q, offset, limit)
    except ownlib.LibraryUnavailable as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.get("/upnext")
async def get_upnext(request: Request, user: dict = Depends(bind_navidrome_creds)):
    """Idempotently fetch (or create) the Up Next temp playlist for this user+device."""
    device_id = _get_device_id(request)
    pl = await library.get_or_create_upnext(user["username"], device_id)
    if not pl:
        raise HTTPException(503, "Navidrome unavailable")
    return pl


@router.get("/radio")
async def get_radio_playlist(request: Request, user: dict = Depends(bind_navidrome_creds)):
    """Idempotently fetch (or create) the Radio temp playlist for this user+device."""
    device_id = _get_device_id(request)
    pl = await library.get_or_create_radio(user["username"], device_id)
    if not pl:
        raise HTTPException(503, "Navidrome unavailable")
    return pl


@router.post("/playlist/{playlist_id}/replace-by-name")
async def replace_playlist_by_name(playlist_id: str, req: ReplaceByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    """Atomically replace a playlist's tracks by name/artist matching."""
    await _own_playlist(playlist_id, user)
    result = await library.replace_playlist_by_names(playlist_id, req.tracks)
    if result.get("refused"):
        raise HTTPException(409, "Not saved: rewriting by name would drop tracks from this playlist")
    if result.get("error"):
        raise HTTPException(502, result["error"])
    return result


@router.get("/playlist/{playlist_id}")
async def get_playlist(playlist_id: str, user: dict = Depends(bind_navidrome_creds)):
    # Under the write lock: a read in the middle of a reorder would see the
    # appended rows next to the old ones (every track twice).
    async with library.playlist_lock(playlist_id):
        pl = await library.get_playlist(playlist_id)
    if not pl:
        raise HTTPException(404, "Playlist not found")
    # Apply app-side cover override (override wins over track-derived art)
    with _covers_lock:
        override = _load_playlist_covers().get(str(playlist_id))
    if override:
        pl["image"] = override
    return pl


@router.post("/playlist")
async def create_playlist(req: CreatePlaylistRequest, user: dict = Depends(bind_navidrome_creds)):
    new_id = await library.create_playlist_and_get_id(req.name, req.description)
    if not new_id:
        raise HTTPException(500, "Failed to create playlist")
    return {"status": "created", "id": new_id}


@router.put("/playlist/{playlist_id}/tracks")
async def add_tracks_to_playlist(playlist_id: str, req: AddTracksByIdRequest, user: dict = Depends(bind_navidrome_creds)):
    await _own_playlist(playlist_id, user)
    # Only against the rows already there: "Duplicate playlist" copies a list that may
    # hold the same song twice into a new, empty playlist and keeps it as it was.
    res = await library.add_songs_once(playlist_id, [{"id": sid} for sid in req.song_ids], within=False)
    if res is None or not res["ok"]:
        raise HTTPException(500, "Failed to add tracks")
    return {"status": "ok", "added": len(res["added"]), "existing": len(res["present"])}


@router.post("/playlist/{playlist_id}/add-by-name")
async def add_track_by_name(playlist_id: str, req: AddTrackByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    await _own_playlist(playlist_id, user)
    song_id = await library.find_song_id(req.name, req.artist, req.album)
    if not song_id:
        raise HTTPException(404, "Track not found in Navidrome library")
    res = await library.add_songs_once(playlist_id, [{"id": song_id, "name": req.name, "artist": req.artist}])
    if res is None or not res["ok"]:
        raise HTTPException(500, "Failed to add track")
    if res["present"]:
        return {"status": "ok", "song_id": song_id, "skipped": True}
    return {"status": "ok", "song_id": song_id}


@router.delete("/playlist/{playlist_id}/tracks")
async def remove_tracks_from_playlist(playlist_id: str, req: RemoveTracksRequest, user: dict = Depends(bind_navidrome_creds)):
    await _own_playlist(playlist_id, user)
    ok = await library.update_playlist(playlist_id, song_indices_to_remove=req.indices)
    if not ok:
        raise HTTPException(500, "Failed to remove tracks")
    return {"status": "ok"}


@router.put("/playlist/{playlist_id}/rename")
async def rename_playlist(playlist_id: str, req: CreatePlaylistRequest, user: dict = Depends(bind_navidrome_creds)):
    """Rename a playlist (also updates description when provided)."""
    await _own_playlist(playlist_id, user)
    ok = await library.update_playlist_details(playlist_id, name=req.name, comment=req.description)
    if not ok:
        raise HTTPException(500, "Failed to rename playlist")
    return {"status": "ok"}


@router.put("/playlist/{playlist_id}/details")
async def update_playlist_details(playlist_id: str, req: PlaylistDetailsRequest, user: dict = Depends(bind_navidrome_creds)):
    """Update a playlist's name and/or description (Subsonic name/comment)."""
    if req.name is None and req.description is None:
        raise HTTPException(400, "Provide name and/or description")
    await _own_playlist(playlist_id, user)
    ok = await library.update_playlist_details(playlist_id, name=req.name, comment=req.description)
    if not ok:
        raise HTTPException(500, "Failed to update playlist details")
    return {"status": "ok"}


@router.post("/playlist/{playlist_id}/cover")
async def set_playlist_cover(playlist_id: str, req: PlaylistCoverRequest, user: dict = Depends(bind_navidrome_creds)):
    """Set an app-side cover image override (a URL) for a playlist."""
    await _own_playlist(playlist_id, user)
    if not req.image_url:
        raise HTTPException(400, "image_url is required")
    if not req.image_url.startswith(("http://", "https://")):
        raise HTTPException(400, "image_url must be an http(s) URL")
    with _covers_lock:
        covers = _load_playlist_covers()
        covers[str(playlist_id)] = req.image_url
        _save_playlist_covers(covers)
    return {"status": "ok", "image": req.image_url}


@router.delete("/playlist/{playlist_id}/cover")
async def delete_playlist_cover(playlist_id: str, user: dict = Depends(bind_navidrome_creds)):
    """Clear an app-side cover image override for a playlist."""
    await _own_playlist(playlist_id, user)
    with _covers_lock:
        covers = _load_playlist_covers()
        existed = covers.pop(str(playlist_id), None) is not None
        if existed:
            _save_playlist_covers(covers)
    return {"status": "ok", "cleared": existed}


@router.put("/playlist/{playlist_id}/reorder")
async def reorder_playlist(playlist_id: str, req: ReorderRequest, user: dict = Depends(bind_navidrome_creds)):
    """Reorder playlist tracks. Receives full ordered list of song_ids."""
    await _own_playlist(playlist_id, user)
    if req.read_ids is None:
        ok = await library.reorder_playlist(playlist_id, req.song_ids)
    else:
        if Counter(req.song_ids) != Counter(req.read_ids):
            raise HTTPException(400, "A reorder must keep the same tracks")
        ok = await library.reorder_if_unchanged(playlist_id, req.read_ids, req.song_ids)
        if ok is None:
            raise HTTPException(409, "The playlist changed meanwhile")
    if not ok:
        raise HTTPException(500, "Failed to reorder playlist")
    return {"status": "ok"}


@router.post("/playlist-transfer")
async def transfer_track(req: TransferRequest, user: dict = Depends(bind_navidrome_creds)):
    """Playlist manager: move/copy one track between playlists, or reorder it within
    one. The row is named by (from_index, song_id); 409 when it no longer matches."""
    try:
        return await library.transfer_track(req.from_id, req.from_index, req.song_id,
                                            req.to_id, req.to_index, req.mode == "copy",
                                            owner=_own_playlists_owner(user),
                                            username=user.get("username", ""))
    except library.TransferForbidden:
        raise HTTPException(403, "Not your playlist")
    except library.TransferMissing:
        raise HTTPException(404, "Playlist not found")
    except library.TransferStale:
        raise HTTPException(409, "The playlist changed — reload it")
    except (library.TransferError, httpx.HTTPError) as e:
        raise HTTPException(502, f"Navidrome refused the change ({e})")


class RemoveAtRequest(BaseModel):
    playlist_id: str
    index: int
    song_id: str


@router.post("/playlist-remove")
async def remove_at(req: RemoveAtRequest, user: dict = Depends(bind_navidrome_creds)):
    """Playlist manager: remove the row at `index`, only if it still holds `song_id`."""
    try:
        return {"tracks": await library.remove_at(req.playlist_id, req.index, req.song_id,
                                                  owner=_own_playlists_owner(user),
                                                  username=user.get("username", ""))}
    except library.TransferForbidden:
        raise HTTPException(403, "Not your playlist")
    except library.TransferMissing:
        raise HTTPException(404, "Playlist not found")
    except library.TransferStale:
        raise HTTPException(409, "The playlist changed — reload it")
    except (library.TransferError, httpx.HTTPError) as e:
        raise HTTPException(502, f"Navidrome refused the change ({e})")


@router.post("/playlist/{playlist_id}/remove-by-name")
async def remove_track_by_name(playlist_id: str, req: AddTrackByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    """Remove a track from playlist by name/artist match (exact index when given)."""
    await _own_playlist(playlist_id, user)
    ok = await library.remove_track_by_name(playlist_id, req.name, req.artist, req.index)
    if not ok:
        raise HTTPException(404, "Track not found in playlist")
    return {"status": "removed"}


@router.post("/playlist/{playlist_id}/add-and-download")
async def add_and_download(playlist_id: str, req: AddTrackByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    """Add track to playlist. If not in Navidrome, download first then add.
    A track the playlist already holds answers `{"status": "exists"}` and changes nothing."""
    await _own_playlist(playlist_id, user)
    # Try to find in Navidrome first
    song_id = await library.find_song_id(req.name, req.artist, req.album)
    # Checked even without a song id: a row with the same title + artist means the
    # track is there, and downloading it again would only add a second copy later.
    res = await library.add_songs_once(playlist_id, [{"id": song_id, "name": req.name, "artist": req.artist}])
    if res is None:
        raise HTTPException(404, "Playlist not found")
    if res["present"]:
        return {"status": "exists"}
    if song_id:
        if not res["ok"]:
            raise HTTPException(500, "Failed to add track to playlist")
        return {"status": "added"}

    # Not in library — start download with playlist_id callback
    from app.services import settings as app_settings
    # The global defaults are a server preference, not a permission — resolve
    # them against the caller's allowed lists (see auth.resolve_allowed).
    fmt = auth.resolve_allowed(user, app_settings._settings.get("default_format", "flac"), "format")
    method = auth.resolve_allowed(user, app_settings._settings.get("default_method", "yt-dlp"), "method")
    title = f"{req.artist} - {req.name}" if req.artist else req.name
    job = create_job(
        type_="track", title=title, url="", method=method, fmt=fmt,
        playlist_id=playlist_id,
        playlist_tracks=[{"name": req.name, "artist": req.artist, "album": req.album}],
        username=user["username"],
    )
    asyncio.create_task(downloader.run_download(job))
    return {"status": "downloading", "job_id": job.id}


@router.post("/playlist/{playlist_id}/add-and-download-batch")
async def add_and_download_batch(playlist_id: str, req: BatchAddRequest, user: dict = Depends(bind_navidrome_creds)):
    """Add a batch of tracks to a playlist in one call.

    Resolves Navidrome song IDs in parallel; adds matched IDs in batches;
    creates a download job per missing track (with playlist_id callback so the
    track lands in the playlist after the download completes).
    """
    await _own_playlist(playlist_id, user)
    tracks = req.tracks or []
    if not tracks:
        return {"added": 0, "queued": 0, "missing": [], "existing": 0}

    sem = asyncio.Semaphore(6)

    async def _resolve(t: dict):
        async with sem:
            sid = await library.find_song_id(t.get("name", ""), t.get("artist", ""), t.get("album", ""))
            return (t, sid)

    pairs = await asyncio.gather(*[_resolve(t) for t in tracks])
    existing = 0
    if req.dedupe:
        res = await library.add_songs_once(playlist_id, [
            {"id": sid, "name": t.get("name", ""), "artist": t.get("artist", "")} for t, sid in pairs])
        if res is None:
            raise HTTPException(404, "Playlist not found")
        present = set(res["present"])
        existing = len(present)
        added = len(res["added"])
        missing = [t for i, (t, sid) in enumerate(pairs) if not sid and i not in present]
    else:
        song_ids = [sid for _, sid in pairs if sid]
        missing = [t for t, sid in pairs if not sid]
        added = 0
        if song_ids:
            ok = await library.update_playlist(playlist_id, song_ids_to_add=song_ids)
            if ok:
                added = len(song_ids)

    queued = 0
    if missing and req.download:
        from app.services import settings as app_settings
        # Same as the single-track path: global defaults are a server preference,
        # not a permission grant.
        fmt = auth.resolve_allowed(user, app_settings._settings.get("default_format", "flac"), "format")
        method = auth.resolve_allowed(user, app_settings._settings.get("default_method", "yt-dlp"), "method")
        for t in missing:
            title = f"{t.get('artist','')} - {t.get('name','')}".strip(" -")
            job = create_job(
                type_="track", title=title, url="", method=method, fmt=fmt,
                playlist_id=playlist_id,
                playlist_tracks=[{"name": t.get("name", ""), "artist": t.get("artist", ""), "album": t.get("album", "")}],
                username=user["username"],
            )
            asyncio.create_task(downloader.run_download(job))
            queued += 1

    return {"added": added, "queued": queued, "missing": missing, "existing": existing}


@router.post("/track/delete")
async def delete_track(req: AddTrackByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    """Delete a track file from disk. Returns playlists it belongs to for confirmation."""
    # Check which playlists contain this track (bounded parallel fetches)
    playlists = await library.get_playlists()
    in_playlists = await _playlists_containing(playlists, req.name, req.artist)

    # Delete the file
    ok = player.delete_track_file(req.name, req.artist)
    if not ok:
        raise HTTPException(404, "Track file not found")

    # Trigger Navidrome scan to update index
    await downloader._trigger_navidrome_scan()

    return {"status": "deleted", "in_playlists": in_playlists}


@router.post("/album/delete")
async def delete_album(req: DeleteAlbumRequest, user: dict = Depends(bind_navidrome_creds)):
    """Delete all files for an album from disk."""
    deleted = player.delete_album_files(req.artist, req.album)
    if deleted == 0:
        raise HTTPException(404, "Album files not found")
    await downloader._trigger_navidrome_scan()
    return {"status": "deleted", "files_removed": deleted}


@router.post("/track/check-playlists")
async def check_track_playlists(req: AddTrackByNameRequest, user: dict = Depends(bind_navidrome_creds)):
    """Check which playlists contain a track (for delete confirmation)."""
    playlists = await library.get_playlists()
    in_playlists = await _playlists_containing(playlists, req.name, req.artist)
    has_file = player.find_track_file(req.name, req.artist) is not None
    return {"has_file": has_file, "in_playlists": in_playlists}


@router.delete("/playlist/{playlist_id}")
async def delete_playlist(playlist_id: str, user: dict = Depends(bind_navidrome_creds)):
    await _own_playlist(playlist_id, user)
    ok = await library.delete_playlist(playlist_id)
    if not ok:
        raise HTTPException(500, "Failed to delete playlist")
    return {"status": "deleted"}


@router.post("/like")
async def like_track(req: LikeRequest, user: dict = Depends(bind_navidrome_creds)):
    """Like a track: star in Navidrome if it resolves locally, AND always record
    in the server-side liked set (likes.json). Robust when Navidrome is down."""
    # Star in Navidrome (best-effort)
    song_id = req.id
    if not song_id:
        try:
            song_id = await library.find_song_id(req.name, req.artist, req.album)
        except Exception:
            song_id = None
    if song_id:
        try:
            await library.star_song(song_id)
        except Exception:
            pass

    # Always persist to liked.json (per-user)
    key = _like_key(req)
    with _likes_lock:
        likes = _load_likes()
        user_likes = likes.setdefault(user["username"], {})
        user_likes[key] = {
            "name": req.name,
            "artist": req.artist,
            "album": req.album,
            "id": song_id or req.id,
            "image": req.image,
            "duration_ms": req.duration_ms,
            "ts": int(time.time()),
        }
        _save_likes(likes)
    return {"liked": True}


@router.post("/unlike")
async def unlike_track(req: LikeRequest, user: dict = Depends(bind_navidrome_creds)):
    """Unlike a track: unstar in Navidrome if local, AND remove from liked.json."""
    song_id = req.id
    if not song_id:
        try:
            song_id = await library.find_song_id(req.name, req.artist, req.album)
        except Exception:
            song_id = None
    if song_id:
        try:
            await library.unstar_song(song_id)
        except Exception:
            pass

    key = _like_key(req)
    with _likes_lock:
        likes = _load_likes()
        user_likes = likes.get(user["username"], {})
        # Remove by computed key and also by resolved song_id (in case it was stored differently)
        user_likes.pop(key, None)
        if song_id:
            user_likes.pop(song_id, None)
        likes[user["username"]] = user_likes
        _save_likes(likes)
    return {"liked": False}


@router.get("/likes")
async def get_likes(user: dict = Depends(bind_navidrome_creds)):
    """Return the merged liked list: Navidrome getStarred2 ∪ local likes.json,
    newest first. Robust when Navidrome is unreachable (local-only fallback)."""
    merged: dict[str, dict] = {}

    # Local liked set (carries ts for ordering)
    with _likes_lock:
        likes = _load_likes()
    user_likes = likes.get(user["username"], {})
    for key, t in user_likes.items():
        merged[key] = {
            "name": t.get("name", ""),
            "artist": t.get("artist", ""),
            "album": t.get("album", ""),
            "id": t.get("id", ""),
            "image": t.get("image", ""),
            "duration_ms": t.get("duration_ms", 0),
            "ts": t.get("ts", 0),
            "type": "track",
        }

    # Navidrome starred (best-effort; degrades to local-only)
    try:
        starred = await library.get_starred()
    except Exception:
        starred = []
    for s in starred:
        sid = s.get("id", "")
        key = sid or f"{(s.get('artist') or '').lower().strip()}:{(s.get('name') or '').lower().strip()}"
        if key in merged:
            # Prefer Navidrome image/id but keep local ts for ordering
            ts = merged[key].get("ts", 0)
            merged[key] = {**s, "ts": ts}
        else:
            merged[key] = {**s, "ts": 0}

    items = sorted(merged.values(), key=lambda x: x.get("ts", 0), reverse=True)
    for it in items:
        it["added"] = it.pop("ts", 0)      # the apps keep newly liked tracks offline
    return {"tracks": items}
