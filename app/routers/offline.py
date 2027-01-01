"""Offline mode of the installed apps: the page bundle, finished audio files and the
merge of playlist edits made without a connection (docs/offline-app.md)."""

import asyncio
import os

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from starlette.background import BackgroundTask
from pydantic import BaseModel, Field
from typing import Literal

from app.config import APP_VERSION
from app.dependencies import bind_navidrome_creds
from app.routers.library import _own_playlists_owner
from app.services import offline, library
from app.services.bpm import drop_file_cache

router = APIRouter(prefix="/api/offline", tags=["offline"])


@router.get("/ui-manifest")
async def ui_manifest():
    b = await asyncio.to_thread(offline.ui_bundle)
    return {"version": APP_VERSION, "build": b.build, "size": len(b.data), "sha256": b.sha256}


@router.get("/ui-bundle")
async def ui_bundle():
    b = await asyncio.to_thread(offline.ui_bundle)
    return Response(b.data, media_type="application/gzip", headers={"X-UI-Build": b.build})


@router.get("/audio")
async def offline_audio(name: str, artist: str = "",
                        quality: Literal["mp3", "original", "opus"] = Query("mp3"), opus: int = Query(0, ge=0, le=2),
                        user: dict = Depends(bind_navidrome_creds)):
    """The whole, FINISHED file of a library track. Unlike /player/stream it never answers
    with the raw FLAC while the MP3 is being made: what is stored offline stays."""
    try:
        path, mime = await offline.audio_file(name, artist, quality, opus)
    except offline.NotInLibrary:
        raise HTTPException(409, "Not in the library")
    except offline.AudioUnavailable:
        raise HTTPException(502, "The audio could not be prepared")
    ext = os.path.splitext(path)[1].lstrip(".").lower() or "mp3"
    return FileResponse(path, media_type=mime, headers={"X-Offline-Ext": ext, "Cache-Control": "no-store"},
                        background=BackgroundTask(drop_file_cache, path))


class MergeRow(BaseModel):
    id: str = ""
    name: str = ""
    artist: str = ""
    album: str = ""


class MergeDetails(BaseModel):
    name: str | None = Field(None, max_length=300)
    description: str | None = Field(None, max_length=2000)


class MergeRequest(BaseModel):
    op_id: str = Field(min_length=8, max_length=64)
    playlist_id: str = ""          # "" = created offline
    details: MergeDetails | None = None
    base: list[str] = Field(default_factory=list, max_length=20000)
    mine: list[MergeRow] = Field(default_factory=list, max_length=20000)


@router.post("/playlist-merge")
async def playlist_merge(req: MergeRequest, user: dict = Depends(bind_navidrome_creds)):
    try:
        return await offline.merge_playlist(user, _own_playlists_owner(user), req.op_id, req.playlist_id,
                                            req.details.model_dump() if req.details else None,
                                            req.base, [r.model_dump() for r in req.mine])
    except library.TransferForbidden:
        raise HTTPException(403, "Not your playlist")
    except library.TransferMissing:
        raise HTTPException(404, "Playlist not found")
    except library.TransferError as e:
        raise HTTPException(502, f"Navidrome refused the change ({e})")
