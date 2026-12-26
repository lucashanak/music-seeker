"""Writing a named playlist's order: by song id, never losing a row.

A fake Navidrome that fails some name searches stands where the real one does: the old
by-name rewrite dropped every row it could not find again.
"""

import asyncio

import pytest
from fastapi.testclient import TestClient

from app.services import library


class Fake:
    def __init__(self, ids, name="MyZouk"):
        self.ids, self.name = list(ids), name

    async def get_playlist(self, pid):
        return {"id": pid, "name": self.name, "owner": "", "tracks": [{"id": i} for i in self.ids]}


@pytest.fixture
def nd(monkeypatch):
    fake = Fake(["a", "b", "c", "d"])

    class Client:
        def __init__(self, *a, **k): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False

        async def get(self, url, params=None):
            pairs = params if isinstance(params, list) else list(params.items())
            gone = {int(v) for k, v in pairs if k == "songIndexToRemove"}
            fake.ids = [x for i, x in enumerate(fake.ids) if i not in gone]
            fake.ids += [v for k, v in pairs if k == "songIdToAdd"]

            class R:
                def raise_for_status(self): pass
                def json(self): return {"subsonic-response": {"status": "ok"}}
            return R()

    async def find(name, artist, album=""):
        return None if name == "c" else name          # the search misses one row

    monkeypatch.setattr(library, "get_playlist", fake.get_playlist)
    monkeypatch.setattr(library, "find_song_id", find)
    monkeypatch.setattr(library, "NAVIDROME_PASSWORD", "x")
    monkeypatch.setattr(library.httpx, "AsyncClient", Client)
    return fake


def by_name(*names):
    return asyncio.run(library.replace_playlist_by_names("p", [{"name": n, "artist": "x"} for n in names]))


def test_by_name_refuses_a_users_playlist_rather_than_drop_a_row(nd):
    assert by_name("b", "a", "c", "d")["refused"] is True
    assert nd.ids == ["a", "b", "c", "d"]


def test_by_name_refuses_leaving_out_a_held_row(nd):
    assert by_name("b", "a", "d")["refused"] is True
    assert nd.ids == ["a", "b", "c", "d"]


def test_by_name_still_rewrites_a_temp_queue(nd):
    nd.name = "__upnext_u_dev"
    assert by_name("b", "a", "c", "d")["matched"] == 3
    assert nd.ids == ["b", "a", "d"]


def test_by_name_writes_nothing_when_the_playlist_cannot_be_read(nd, monkeypatch):
    reads = []

    async def once_none(pid):
        reads.append(pid)
        return None if len(reads) == 1 else await nd.get_playlist(pid)

    monkeypatch.setattr(library, "get_playlist", once_none)
    assert by_name("c", "a")["error"]
    assert nd.ids == ["a", "b", "c", "d"]


def test_reorder_only_what_was_read(nd):
    ok = asyncio.run(library.reorder_if_unchanged("p", ["a", "b", "c", "d"], ["c", "a", "b", "d"]))
    assert ok is True and nd.ids == ["c", "a", "b", "d"]
    assert asyncio.run(library.reorder_if_unchanged("p", ["a", "b", "c", "d"], ["d", "c", "b", "a"])) is None
    assert nd.ids == ["c", "a", "b", "d"]


def test_route_answers_409_and_400(nd, monkeypatch, tmp_path):
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    from app.dependencies import bind_navidrome_creds
    from app.routers import library as routes
    from app import create_app
    app = create_app()
    monkeypatch.setattr(library, "NAVIDROME_PASSWORD", "x")     # create_app loads settings over it

    async def own(pid, user):
        return None

    monkeypatch.setattr(routes, "_own_playlist", own)
    app.dependency_overrides[bind_navidrome_creds] = lambda: {"username": "u"}
    try:
        c = TestClient(app)
        url = "/api/library/playlist/p/reorder"
        ids = ["a", "b", "c", "d"]
        assert c.put(url, json={"song_ids": ["a", "b", "c"], "read_ids": ids}).status_code == 400
        assert c.put(url, json={"song_ids": ids[::-1], "read_ids": ids[:3] + ["x"]}).status_code == 400
        assert c.put(url, json={"song_ids": ["b", "a", "c"], "read_ids": ["a", "b", "c"]}).status_code == 409
        assert nd.ids == ids
        assert c.put(url, json={"song_ids": ids[::-1], "read_ids": ids}).status_code == 200
        assert nd.ids == ids[::-1]
        r = c.post("/api/library/playlist/p/replace-by-name", json={"tracks": [{"name": "a", "artist": "x"}]})
        assert r.status_code == 409 and nd.ids == ids[::-1]
    finally:
        app.dependency_overrides.pop(bind_navidrome_creds, None)
