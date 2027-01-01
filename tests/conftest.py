"""Test-suite environment.

Importing the app package resolves DATA_DIR at import time and creates it, which
defaults to /app/data — so collecting these tests outside the container failed
with PermissionError before any test ran. Point the paths at a temp directory
here, where it takes effect before the first `from app...` import.
"""
import os
import tempfile

_TMP = tempfile.mkdtemp(prefix="music-seeker-tests-")
os.environ.setdefault("DATA_DIR", os.path.join(_TMP, "data"))
os.environ.setdefault("MUSIC_DIR", os.path.join(_TMP, "music"))
os.makedirs(os.environ["DATA_DIR"], exist_ok=True)
os.makedirs(os.environ["MUSIC_DIR"], exist_ok=True)


import pytest  # noqa: E402


class _NoYouTubeMusic:
    """Stand-in for the ytmusicapi client: tests never reach YouTube. It knows
    no songs and no artists, so recommendations simply get nothing from it."""

    def search(self, *a, **kw):
        return []

    def get_watch_playlist(self, *a, **kw):
        return {"tracks": []}

    def get_artist(self, *a, **kw):
        return {}


@pytest.fixture(autouse=True)
def _no_youtube_music(monkeypatch, tmp_path):
    """Recommendations now ask YouTube Music (app/services/ytradio.py). Every
    test gets an offline client and a private ytradio state; a test that wants
    YouTube Music answers patches `search_providers._get_ytmusic` itself."""
    from app.services import search_providers, ytradio
    monkeypatch.setattr(search_providers, "_get_ytmusic", lambda: _NoYouTubeMusic())
    monkeypatch.setattr(ytradio, "CACHE_FILE", tmp_path / "ytmusic_reco.json")
    monkeypatch.setattr(ytradio, "DATA_DIR", tmp_path)
    monkeypatch.setattr(ytradio, "_c", {})
    monkeypatch.setattr(ytradio, "_cloaded", True)
    monkeypatch.setattr(ytradio, "_cdirty", 0)
    monkeypatch.setattr(ytradio, "_parked_until", 0.0)
    monkeypatch.setattr(ytradio, "_fails", 0)
    monkeypatch.setattr(ytradio, "_bad", 0)
    monkeypatch.setattr(ytradio, "_busy", False)
    monkeypatch.setattr(ytradio, "_next_at", 0.0)
    monkeypatch.setattr(ytradio, "PACE", 0.0)
    monkeypatch.setattr(ytradio, "_inflight", {})
    monkeypatch.setattr(ytradio, "_queue", __import__("collections").deque())
    monkeypatch.setattr(ytradio, "_queued", set())
    monkeypatch.setattr(ytradio, "_worker", None)
    monkeypatch.setattr(ytradio, "_hour", __import__("collections").deque())


@pytest.fixture(autouse=True)
def _own_youtube_store(tmp_path, monkeypatch, request):
    """Every test starts with an empty store of YouTube audio (test_ytcache.py uses the real place)."""
    if request.module.__name__.endswith("test_ytcache"):
        return
    from app.services import ytcache
    monkeypatch.setattr(ytcache, "folder", lambda: str(tmp_path / "ms-yt-cache"))
