"""`wait=1` on /api/player/stream: a prefetch gets the finished MP3, never the raw FLAC."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.dependencies import _stream_auth
from app.routers import player as player_router
from app.services import player


@pytest.fixture
def client(tmp_path, monkeypatch):
    flac, mp3 = tmp_path / "a.flac", tmp_path / "a.mp3"
    flac.write_bytes(b"FLAC" * 1000)
    built = []

    async def resolve(name, artist):
        return {"source": "local", "path": str(flac)}

    async def build(path):
        built.append(path)
        mp3.write_bytes(b"MP3!" * 100)
        return str(mp3)
    monkeypatch.setattr(player, "resolve_stream", resolve)
    monkeypatch.setattr(player, "cache_local_transcode", build)
    monkeypatch.setattr(player, "local_transcode_cached_path", lambda p: str(mp3) if mp3.exists() else None)
    monkeypatch.setattr(player, "raw_pinned", lambda p: True)      # somebody plays the FLAC right now
    app = FastAPI()
    app.include_router(player_router.router)
    app.dependency_overrides[_stream_auth] = lambda: {"username": "t"}
    return TestClient(app), built


def get(c, headers=None, **kw):
    return c.get("/api/player/stream", params={"name": "a", "artist": "b", **kw}, headers=headers or {})


def test_a_waiting_request_gets_the_mp3_even_under_a_raw_pin(client):
    c, built = client
    r = get(c, wait=1)
    assert (r.status_code, r.headers["content-type"], r.content) == (200, "audio/mpeg", b"MP3!" * 100)
    assert get(c, wait=1).content == b"MP3!" * 100 and len(built) == 1


def test_without_it_the_pinned_representation_stays(client):
    c, _ = client
    assert get(c).content == b"FLAC" * 1000


def test_a_range_never_changes_the_representation(client):
    c, _ = client
    r = get(c, {"range": "bytes=4-7"}, wait=1)
    assert r.status_code == 206 and r.content == b"FLAC"
