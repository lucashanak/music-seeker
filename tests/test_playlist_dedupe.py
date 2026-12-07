"""Adding a track a playlist already holds does not add it again.

`library.add_songs_once` is the one place that decides, under the playlist's lock:
a song is present when the playlist holds its id OR a row with the same title +
artist (NFC, case-folded, exact — never the fuzzy match that drops parentheses).
Named playlists only: the per-device temp queues (`__upnext_`, `__radio_`) mirror
the queue row for row, and so does the player's `addToQueue` mirror into the
playing playlist (it sends `dedupe: false`) — the queue's ✕ removes by position.

Navidrome is faked at the HTTP level, as in test_playlist_ownership.py, whose
fixture this reuses (rows "1", "2", "3" are titled T1, T2, T3 by artist A).
"""
import asyncio

import pytest

from app.services import downloader, library
from test_playlist_ownership import FakeNavidrome, env  # noqa: F401  (fixture)


def _find(mapping):
    async def find(name, artist="", album=""):
        return mapping.get(name)
    return find


def _updates(fake, pid):
    return [w for w in fake.writes if w == ("updatePlaylist", pid)]


# --- add-and-download (one track: the player's "+", the kebab, a rec row) ----------

def test_a_song_already_in_the_playlist_is_not_added_again(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T2": "2"}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "T2", "artist": "A"})
    assert r.status_code == 200, r.text
    assert r.json() == {"status": "exists"}
    assert fake.pl["P"]["rows"] == ["1", "2", "3"]
    assert _updates(fake, "P") == []
    assert fake.jobs == []


def test_same_title_and_artist_under_another_id_counts_as_present(env, monkeypatch):
    # The same song can sit in the library twice (two users' folders): find_song_id
    # may land on the other copy.
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"t1": "77"}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "t1 ", "artist": "a"})
    assert r.json() == {"status": "exists"}
    assert fake.pl["P"]["rows"] == ["1", "2", "3"]


def test_decomposed_spelling_matches_the_precomposed_row(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice", rows=("1",))
    monkeypatch.setattr(library, "find_song_id", _find({}))
    real_get = library.get_playlist

    async def get(pid):
        pl = await real_get(pid)
        if pl:
            pl["tracks"][0]["name"] = "Divoká"     # precomposed, as the tags are
        return pl
    monkeypatch.setattr(library, "get_playlist", get)
    r = c.post("/api/library/playlist/P/add-and-download",
               json={"name": "Divoká", "artist": "A"})   # decomposed, as some providers send
    assert r.json() == {"status": "exists"}
    assert fake.jobs == []


def test_a_new_song_is_added(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"New": "9"}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "New", "artist": "A"})
    assert r.json() == {"status": "added"}
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "9"]


def test_a_remix_with_the_same_base_title_is_a_different_song(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T1 (Remix)": "8"}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "T1 (Remix)", "artist": "A"})
    assert r.json() == {"status": "added"}
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "8"]


def test_a_track_not_in_the_library_but_named_in_the_playlist_is_not_downloaded(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "T3", "artist": "A"})
    assert r.json() == {"status": "exists"}
    assert fake.jobs == []


def test_a_track_not_in_the_library_and_not_in_the_playlist_is_downloaded(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({}))
    r = c.post("/api/library/playlist/P/add-and-download", json={"name": "Gone", "artist": "A"})
    assert r.json()["status"] == "downloading"
    assert len(fake.jobs) == 1 and fake.jobs[0]["playlist_id"] == "P"
    assert _updates(fake, "P") == []


def test_temp_queue_still_takes_a_duplicate(env, monkeypatch):
    # __upnext_ mirrors the queue row for row; a skipped row would shift every ✕.
    fake, c = env
    fake.add("U", "__upnext_alice_dev", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T2": "2"}))
    r = c.post("/api/library/playlist/U/add-and-download", json={"name": "T2", "artist": "A"})
    assert r.json() == {"status": "added"}
    assert fake.pl["U"]["rows"] == ["1", "2", "3", "2"]


def test_two_adds_of_the_same_song_at_once_give_one_row(env, monkeypatch):
    fake, _ = env
    fake.add("P", "Mine", "alice")

    async def both():
        return await asyncio.gather(
            library.add_songs_once("P", [{"id": "9", "name": "New", "artist": "A"}]),
            library.add_songs_once("P", [{"id": "9", "name": "New", "artist": "A"}]),
        )
    library.set_request_creds({"username": "alice", "password": "x"})
    a, b = asyncio.run(both())
    assert sorted([len(a["added"]), len(b["added"])]) == [0, 1]
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "9"]


# --- add-and-download-batch (album / selection / party) ----------------------------

def test_batch_skips_present_songs_and_repeats_within_the_batch(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T1": "1", "New": "9"}))
    tracks = [
        {"name": "T1", "artist": "A"},      # present by id
        {"name": "New", "artist": "A"},     # added
        {"name": "New", "artist": "A"},     # repeat inside the batch
        {"name": "T2", "artist": "A"},      # not in the library, but named in the playlist
        {"name": "Gone", "artist": "A"},    # downloaded
        {"name": "Gone", "artist": "A"},    # repeat of a download: one job
    ]
    r = c.post("/api/library/playlist/P/add-and-download-batch", json={"tracks": tracks})
    body = r.json()
    assert (body["added"], body["existing"], body["queued"]) == (1, 4, 1), body
    assert body["missing"] == [{"name": "Gone", "artist": "A"}]
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "9"]
    assert len(fake.jobs) == 1


def test_batch_with_everything_present_writes_nothing(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T1": "1", "T2": "2"}))
    r = c.post("/api/library/playlist/P/add-and-download-batch",
               json={"tracks": [{"name": "T1", "artist": "A"}, {"name": "T2", "artist": "A"}]})
    assert r.status_code == 200
    assert (r.json()["added"], r.json()["existing"]) == (0, 2)
    assert _updates(fake, "P") == []


def test_the_queue_mirror_keeps_its_duplicate(env, monkeypatch):
    # player addToQueue into the playing playlist sends dedupe:false: the queue row
    # and the playlist row must stay aligned for the queue's ✕.
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T1": "1"}))
    r = c.post("/api/library/playlist/P/add-and-download-batch",
               json={"tracks": [{"name": "T1", "artist": "A"}], "download": False, "dedupe": False})
    assert (r.json()["added"], r.json()["existing"]) == (1, 0)
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "1"]


# --- PUT /tracks (copy selected rows, duplicate playlist) ---------------------------

def test_copy_by_id_skips_rows_already_there_but_keeps_its_own_repeats(env):
    fake, c = env
    fake.add("P", "Mine", "alice", rows=("1",))
    r = c.put("/api/library/playlist/P/tracks", json={"song_ids": ["1", "5", "5"]})
    assert r.json() == {"status": "ok", "added": 2, "existing": 1}
    assert fake.pl["P"]["rows"] == ["1", "5", "5"]


def test_copy_by_id_of_only_present_rows_is_not_an_error(env):
    fake, c = env
    fake.add("P", "Mine", "alice")
    r = c.put("/api/library/playlist/P/tracks", json={"song_ids": ["2", "3"]})
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "added": 0, "existing": 2}
    assert _updates(fake, "P") == []


# --- add-by-name (save queue as playlist) --------------------------------------------

def test_add_by_name_of_a_present_song_is_skipped(env, monkeypatch):
    fake, c = env
    fake.add("P", "Mine", "alice")
    monkeypatch.setattr(library, "find_song_id", _find({"T3": "3"}))
    r = c.post("/api/library/playlist/P/add-by-name", json={"name": "T3", "artist": "A"})
    assert r.json() == {"status": "ok", "song_id": "3", "skipped": True}
    assert _updates(fake, "P") == []


# --- a download that finishes into the playlist --------------------------------------

def test_a_finished_download_is_not_added_when_the_song_is_already_there(env, monkeypatch):
    fake, _ = env
    fake.add("P", "Mine", "alice")

    async def _no_sleep(*a, **k):
        return None
    monkeypatch.setattr(downloader.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(downloader, "_trigger_navidrome_scan", _no_sleep)
    monkeypatch.setattr(downloader, "NAVIDROME_PASSWORD", "x")
    monkeypatch.setattr(library, "find_song_id", _find({"T2": "2", "New": "9"}))

    class Job:
        playlist_id = "P"
        title = "A - T2"
        playlist_tracks = [{"name": "T2", "artist": "A"}]
    library.set_request_creds({"username": "alice", "password": "x"})
    asyncio.run(downloader._add_track_to_existing_playlist(Job()))
    assert fake.pl["P"]["rows"] == ["1", "2", "3"]

    Job.playlist_tracks = [{"name": "New", "artist": "A"}]
    asyncio.run(downloader._add_track_to_existing_playlist(Job()))
    assert fake.pl["P"]["rows"] == ["1", "2", "3", "9"]
