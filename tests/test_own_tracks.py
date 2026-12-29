"""GET /api/library/tracks — search and paging over the caller's own folder only."""

import asyncio

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.dependencies import bind_navidrome_creds
from app.routers import library as library_router
from app.services import desklib, downloader, library, mixes, ownlib


def song(i, title, artist, created="2026-01-01T00:00:00Z", **over):
    # `path` is Navidrome's made-up one: the same for everybody, no user folder in it.
    return {"id": f"s{i}", "title": title, "artist": artist, "album": "Alb", "duration": 200,
            "coverArt": f"c{i}", "created": created, "path": f"{artist}/Alb/01-01 - {title}.flac", **over}


def put(root, user, artist, title, ext="flac", album="Alb"):
    p = root / user / artist / album / f"{title}.{ext}"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x")


class Navidrome:
    """search3 over a shared library; counts calls and notes who asked."""

    def __init__(self, songs):
        self.songs, self.calls, self.users, self.answer = songs, 0, [], None

    def __call__(self, request):
        assert request.url.path == "/rest/search3"
        self.calls += 1
        p = request.url.params
        self.users.append(p["u"])
        if self.answer is not None:
            return self.answer
        off, n = int(p["songOffset"]), int(p["songCount"])
        return httpx.Response(200, json={"subsonic-response": {
            "status": "ok", "searchResult3": {"song": self.songs[off:off + n]}}})


@pytest.fixture
def world(tmp_path, monkeypatch):
    desklib._walks.clear()
    ownlib._lists.clear()
    ownlib._locks.clear()
    monkeypatch.setattr(ownlib, "_settled_at", 0.0)
    monkeypatch.setattr(downloader, "NAVIDROME_PASSWORD", "")   # no real scan request
    monkeypatch.setattr(mixes, "_registry", {})
    monkeypatch.setattr(downloader, "MUSIC_DIR", str(tmp_path))
    nd = Navidrome([])
    real = httpx.AsyncClient
    monkeypatch.setattr(ownlib.httpx, "AsyncClient",
                        lambda **kw: real(transport=httpx.MockTransport(nd), **kw))
    who = {"username": "me"}

    async def bound():
        # "shared" has no Navidrome account of its own: it asks as the service account.
        library.set_request_creds(None if who["username"] == "shared"
                                  else {"username": who["username"], "password": "x"})
        return dict(who)

    app = FastAPI()
    app.include_router(library_router.router)
    app.dependency_overrides[bind_navidrome_creds] = bound
    client = TestClient(app)
    path = next(r.path for r in app.routes if getattr(r, "path", "").endswith("/tracks")
                and "playlist" not in r.path)

    def get(user="me", **params):
        who["username"] = user
        return client.get(path, params=params)

    get.nd, get.root, get.path = nd, tmp_path, path
    return get


def names(resp):
    assert resp.status_code == 200, resp.text
    return [t["name"] for t in resp.json()["tracks"]]


def test_each_user_sees_only_the_own_folder(world, monkeypatch):
    monkeypatch.setattr(library, "NAVIDROME_USER", "service")
    world.nd.songs = [song(1, "Mine", "Kygo"), song(2, "Theirs", "Kygo"), song(3, "Both", "Kygo")]
    put(world.root, "me", "Kygo", "Mine")
    put(world.root, "shared", "Kygo", "Theirs")
    for u in ("me", "shared"):
        put(world.root, u, "Kygo", "Both")
    assert sorted(names(world("me", q="kygo"))) == ["Both", "Mine"]
    assert sorted(names(world("shared", q="kygo"))) == ["Both", "Theirs"]
    assert names(world("nobody", q="kygo")) == []
    assert world.nd.users == ["me", "service", "nobody"]


def test_a_song_two_users_own_is_one_row(world):
    world.nd.songs = [song(1, "Both", "Kygo"), song(2, "Both", "Kygo")]
    put(world.root, "me", "Kygo", "Both")
    assert names(world()) == ["Both"]


def test_one_title_on_two_own_albums_is_two_rows(world):
    world.nd.songs = [song(1, "Song", "A", album="X"), song(2, "Song", "A", album="Y"),
                      song(3, "Song", "A", album="X", created="2025-01-01T00:00:00Z")]   # another user's X
    put(world.root, "me", "A", "Song", album="X")
    put(world.root, "me", "A", "Song", album="Y")
    r = world().json()
    assert sorted(t["album"] for t in r["tracks"]) == ["X", "Y"] and r["total"] == 2
    put(world.root, "you", "A", "Song", album="X")
    assert len(names(world("you"))) == 1


def test_a_deleted_track_is_gone_from_the_next_list(world):
    world.nd.songs = [song(1, "Stay", "A"), song(2, "Go", "A")]
    put(world.root, "me", "A", "Stay")
    put(world.root, "me", "A", "Go")
    assert sorted(names(world())) == ["Go", "Stay"]
    (world.root / "me" / "A" / "Alb" / "Go.flac").unlink()
    asyncio.run(downloader._trigger_navidrome_scan())      # Navidrome still lists it
    assert names(world()) == ["Stay"]


def test_a_new_file_shows_once_navidrome_indexed_it(world, monkeypatch):
    world.nd.songs = [song(1, "Old", "A")]
    put(world.root, "me", "A", "Old")
    assert names(world()) == ["Old"]
    put(world.root, "me", "A", "New")
    asyncio.run(downloader._trigger_navidrome_scan())
    now = ownlib.time.monotonic()
    monkeypatch.setattr(ownlib.time, "monotonic", lambda: now)
    assert names(world()) == ["Old"]                       # not indexed yet
    world.nd.songs.append(song(2, "New", "A"))
    now += ownlib.SETTLE_TTL + 1                           # far sooner than TTL
    assert sorted(names(world())) == ["New", "Old"]


def test_a_list_under_way_during_a_change_is_not_kept(world, monkeypatch):
    world.nd.songs = [song(1, "Go", "A")]
    put(world.root, "me", "A", "Go")
    real = desklib._own_files

    def walk_then_delete(root):
        files = real(root)
        (world.root / "me" / "A" / "Alb" / "Go.flac").unlink(missing_ok=True)
        ownlib.forget()
        return files
    monkeypatch.setattr(desklib, "_own_files", walk_then_delete)
    world()
    monkeypatch.setattr(desklib, "_own_files", real)
    assert names(world()) == []


def test_pages_are_cut_after_the_ownership_filter(world):
    # 1100 songs of the shared library, every tenth is mine: a page is full all the same.
    world.nd.songs = [song(i, f"T{i:04}", "A", created=f"2026-01-01T00:{i // 60:02}:{i % 60:02}Z")
                      for i in range(1100)]
    for i in range(0, 1100, 10):
        put(world.root, "me", "A", f"T{i:04}")
    seen, offset, pages = [], 0, 0
    while offset is not None:
        r = world(offset=offset, limit=50)
        seen += names(r)
        offset, pages = r.json()["next_offset"], pages + 1
    assert pages == 3 and r.json()["total"] == 110
    assert seen == [f"T{i:04}" for i in range(1090, -1, -10)]      # newest first, none twice
    assert world.nd.calls == 3                                     # one listing for all pages


def test_search_ignores_diacritics_and_puts_beginnings_first(world):
    for i, (t, a) in enumerate([("Prosím Nezapomínej", "Klus"), ("Nezapomínej", "Klus"), ("Jiná", "Klus")]):
        world.nd.songs.append(song(i, t, a, created=f"2026-01-0{3 - i}T00:00:00Z"))
        put(world.root, "me", a, t)
    assert names(world(q="nezapominej")) == ["Nezapomínej", "Prosím Nezapomínej"]
    assert names(world(q="klus jina")) == ["Jiná"]


def test_the_folder_may_carry_the_album_artist(world):
    world.nd.songs = [song(1, "Duet", "A feat. B", albumArtists=[{"name": "A"}])]
    put(world.root, "me", "A", "Duet")
    assert names(world()) == ["Duet"]


def test_a_refusal_is_an_error_and_is_not_remembered(world):
    world.nd.songs = [song(1, "Mine", "Kygo")]
    put(world.root, "me", "Kygo", "Mine")
    world.nd.answer = httpx.Response(200, json={"subsonic-response": {"status": "failed"}})
    assert world().status_code == 502
    world.nd.answer = None
    assert names(world()) == ["Mine"]


def test_limits(world, monkeypatch):
    assert world(limit=101).status_code == 422
    assert world(offset=-1).status_code == 422
    monkeypatch.setattr(ownlib, "MAX_CALLS", 2)
    world.nd.songs = [song(i, f"T{i}", "A") for i in range(1800)]
    assert world().status_code == 200
    assert world.nd.calls == 2


def test_it_needs_a_login():
    app = FastAPI()
    app.include_router(library_router.router)
    app.dependency_overrides = {}
    path = next(r.path for r in app.routes if getattr(r, "path", "").endswith("/tracks")
                and "playlist" not in r.path)
    assert TestClient(app).get(path).status_code in (401, 403)
