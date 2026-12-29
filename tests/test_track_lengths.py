"""A source that knows a track's length passes it on; nobody is asked just to learn it."""
import asyncio
import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.dependencies import bind_navidrome_creds
from app.routers import library as library_router
from app.services import cooccur, desklib, library, mixes, musicmeta, ownlib


def test_a_mined_deezer_track_keeps_its_length(monkeypatch):
    async def deezer(fn, *args):
        return {"tracks": [{"name": "A", "artist": "X", "duration_ms": 201000}, {"name": "B", "artist": "X"}]}
    monkeypatch.setattr(cooccur, "_deezer", deezer)
    monkeypatch.setattr(cooccur, "_cache", {})
    rows = asyncio.run(cooccur._playlist_tracks("1"))
    assert [r["duration_ms"] for r in rows] == [201000, 0]


def test_similar_and_tag_tracks_pass_it_on(monkeypatch):
    seed, other = musicmeta._tkey("Seed", "S"), musicmeta._tkey("Other", "O")
    row = {"name": "Other", "artist": "O", "duration_ms": 180000}
    monkeypatch.setattr(musicmeta, "_index", lambda: {"track_pids": {seed: ["1"]}, "pid_tracks": {"1": [(seed, {}), (other, row)]}})
    assert musicmeta._cooccur_similar("Seed", "S", 5)[0]["duration_ms"] == 180000

    async def none(*a):
        return False, None

    async def tag_rows(*a):
        return [{**row, "co_count": 2}]
    monkeypatch.setattr(musicmeta, "_lastfm", none)
    monkeypatch.setattr(musicmeta, "_tag_rows", tag_rows)
    assert asyncio.run(musicmeta.get_tag_tracks("zouk"))[0]["duration_ms"] == 180000


def test_a_liked_track_remembers_it(monkeypatch):
    saved = {}

    async def starred():
        return [library._song_to_dict({"id": "s1", "title": "Star", "artist": "N", "duration": 90})]

    async def no_song(*a, **k):
        return None
    monkeypatch.setattr(library_router, "_load_likes", lambda: saved)
    monkeypatch.setattr(library_router, "_save_likes", lambda likes: saved.update(likes))
    monkeypatch.setattr(library, "get_starred", starred)
    monkeypatch.setattr(library, "find_song_id", no_song)
    app = FastAPI()
    app.include_router(library_router.router)
    app.dependency_overrides[bind_navidrome_creds] = lambda: {"username": "me"}
    client = TestClient(app)
    assert client.post("/api/library/like", json={"name": "L", "artist": "A", "duration_ms": 200000}).status_code == 200
    assert client.post("/api/library/like", json={"name": "Old page", "artist": "A"}).status_code == 200
    got = {t["name"]: t["duration_ms"] for t in client.get("/api/library/likes").json()["tracks"]}
    assert got == {"L": 200000, "Old page": 0, "Star": 90000}


def test_the_desk_library_takes_it_from_the_own_track_list(tmp_path, monkeypatch):
    f = tmp_path / "me" / "AC_DC" / "Alb" / "What_ Now.mp3"
    f.parent.mkdir(parents=True)
    f.write_bytes(b"x")
    desklib._walks.clear()
    monkeypatch.setattr(mixes, "_registry", {})
    monkeypatch.setattr(ownlib, "_lists", {})
    monkeypatch.setattr(ownlib, "_locks", {})

    async def songs():
        return [{"id": "1", "title": "What? Now", "artist": "AC/DC", "duration": 200}]
    monkeypatch.setattr(ownlib, "_all_songs", songs)
    lengths = asyncio.run(ownlib.lengths(str(tmp_path), "me"))
    body = json.loads(desklib.library_payload(str(tmp_path), "me", [{"name": "What? Now", "artist": "AC/DC", "bpm": 90}], False, lengths))
    assert dict(zip(body["fields"], body["rows"][0]))["duration_ms"] == 200000


def test_a_navidrome_that_is_down_or_slow_costs_only_the_lengths(tmp_path, monkeypatch):
    monkeypatch.setattr(ownlib, "_lists", {})
    monkeypatch.setattr(ownlib, "LENGTHS_TIMEOUT", 0.05)

    async def down():
        raise ownlib.LibraryUnavailable("no")

    async def slow():
        await asyncio.sleep(5)
    for songs in (down, slow):
        monkeypatch.setattr(ownlib, "_locks", {})
        monkeypatch.setattr(ownlib, "_all_songs", songs)
        monkeypatch.setattr(ownlib, "_lengths_retry_at", {})
        assert asyncio.run(ownlib.lengths(str(tmp_path), "me")) == {}


def test_a_slow_listing_is_finished_for_the_next_call(tmp_path, monkeypatch):
    monkeypatch.setattr(ownlib, "_lists", {})
    monkeypatch.setattr(ownlib, "_locks", {})
    monkeypatch.setattr(ownlib, "_lengths_retry_at", {})
    monkeypatch.setattr(ownlib, "LENGTHS_TIMEOUT", 0.02)
    put = tmp_path / "me" / "A" / "Alb" / "T.mp3"
    put.parent.mkdir(parents=True)
    put.write_bytes(b"x")
    monkeypatch.setattr(mixes, "_registry", {})
    desklib._walks.clear()
    calls = []

    async def go():
        gate = asyncio.Event()

        async def songs():
            calls.append(1)
            await gate.wait()
            return [{"id": "1", "title": "T", "artist": "A", "duration": 200}]
        monkeypatch.setattr(ownlib, "_all_songs", songs)
        first = await ownlib.lengths(str(tmp_path), "me")
        second = await ownlib.lengths(str(tmp_path), "me")      # still building: joins it
        gate.set()
        await asyncio.wait({ownlib._builds["me"]})
        return first, second, await ownlib.lengths(str(tmp_path), "me")
    assert asyncio.run(go()) == ({}, {}, {("a", "t"): 200000})
    assert len(calls) == 1


def test_a_navidrome_that_is_down_is_not_asked_on_every_desk_load(tmp_path, monkeypatch):
    for name in ("_lists", "_locks", "_lengths_retry_at"):
        monkeypatch.setattr(ownlib, name, {})
    calls = []

    async def down():
        calls.append(1)
        raise ownlib.LibraryUnavailable("no")
    monkeypatch.setattr(ownlib, "_all_songs", down)

    async def go():
        return [await ownlib.lengths(str(tmp_path), "me") for _ in range(3)]
    assert asyncio.run(go()) == [{}, {}, {}]
    assert len(calls) == 1
    ownlib._lengths_retry_at["me"] = 0.0
    asyncio.run(go())
    assert len(calls) == 2
