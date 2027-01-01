"""The server side of the apps' offline mode (docs/offline-app.md)."""
import os
import asyncio
import gzip
import io
import tarfile

import pytest

from app.services import library, offline, player
from test_playlist_ownership import FakeNavidrome, env  # noqa: F401


@pytest.mark.parametrize("base,mine,theirs,want", [
    ("abc", "abc", "abcd", "abcd"),          # changed there only
    ("abc", "cab", "abc", "cab"),            # reordered here only
    ("abc", "ab", "abcd", "abd"),            # removed here, added there
    ("abc", "abcx", "cba", "cbax"),          # their order stands, ours comes last
    ("abc", "abcx", "abcx", "abcx"),         # added on both sides
    ("aab", "ab", "ab", "ab"),               # a repeat of an edit that already landed
    ("aab", "ab", "aabz", "abz"),            # one of two copies removed
    ("abc", "", "abcd", "d"),
    ("", "xy", "", "xy"),
    ("abc", "bc", "bca", "bc"),
])
def test_merge(base, mine, theirs, want):
    assert "".join(offline.merge_rows(list(base), list(mine), list(theirs))) == want


def test_merge_never_loses_an_added_row():
    import random
    rnd = random.Random(7)
    for _ in range(3000):
        base = [rnd.choice("abcdef") for _ in range(rnd.randint(0, 6))]
        mine, theirs = base[:], base[:]
        new = iter("STUVWXYZ")
        for side in (mine, theirs):
            for _ in range(rnd.randint(0, 3)):
                act = rnd.random()
                if act < .4:
                    side.insert(rnd.randint(0, len(side)), next(new))
                elif act < .7 and side:
                    side.pop(rnd.randrange(len(side)))
                else:
                    rnd.shuffle(side)
        out = offline.merge_rows(base, mine, theirs)
        for sid in set(mine) | set(theirs):
            if sid.isupper():
                assert out.count(sid) == 1, (base, mine, theirs, out)
        for sid in set(base):
            keep = base.count(sid) - (base.count(sid) - mine.count(sid)) - (base.count(sid) - theirs.count(sid))
            assert out.count(sid) >= max(0, keep), (base, mine, theirs, out)


def test_bundle_holds_the_page_and_is_stable(tmp_path):
    (tmp_path / "js").mkdir()
    (tmp_path / "index.html").write_text("<html>")
    (tmp_path / "js" / "app.js").write_text("1")
    a, b = offline.build_bundle(str(tmp_path)), offline.build_bundle(str(tmp_path))
    assert a.data == b.data and a.build == b.build
    names = tarfile.open(fileobj=io.BytesIO(gzip.decompress(a.data))).getnames()
    assert names == ["static/index.html", "static/js/app.js"]
    (tmp_path / "js" / "app.js").write_text("2")
    assert offline.build_bundle(str(tmp_path)).build != a.build


def _run(coro):
    return asyncio.run(coro)


def test_audio_waits_for_the_mp3_and_refuses_what_is_not_owned(monkeypatch, tmp_path):
    flac, mp3 = tmp_path / "a.flac", tmp_path / "a.mp3"
    flac.write_bytes(b"f"), mp3.write_bytes(b"m")

    async def local(name, artist):
        return {"source": "local", "path": str(flac)}

    async def transcode(path, bulk=False, opus=False):
        assert bulk and not opus
        return str(mp3)
    monkeypatch.setattr(player, "resolve_owned", local)
    monkeypatch.setattr(player, "cache_local_transcode", transcode)
    assert _run(offline.audio_file("a", "b", "mp3")) == (str(mp3), "audio/mpeg")
    assert _run(offline.audio_file("a", "b", "original")) == (str(flac), "audio/flac")

    async def nothing(name, artist):
        return None
    monkeypatch.setattr(player, "resolve_owned", nothing)
    with pytest.raises(offline.NotInLibrary):
        _run(offline.audio_file("a", "b", "mp3"))


def test_a_download_never_asks_youtube_and_tells_absent_from_unreachable(monkeypatch):
    said = {"error": None}

    async def never(*a):
        raise AssertionError("YouTube was asked")

    async def find(name, artist, album=""):
        return None

    async def error(endpoint, **kw):
        return said["error"]
    monkeypatch.setattr(player, "_resolve_youtube", never)
    monkeypatch.setattr(player, "_resolve_local_file", lambda n, a: None)
    monkeypatch.setattr(library, "find_song", find)
    monkeypatch.setattr(library, "subsonic_error", error)
    with pytest.raises(offline.NotInLibrary):
        _run(offline.audio_file("nobody has", "this", "mp3"))
    said["error"] = 40
    with pytest.raises(offline.AudioUnavailable):
        _run(offline.audio_file("nobody has", "this", "mp3"))


def test_a_bulk_build_keeps_out_of_the_playback_cache(monkeypatch, tmp_path):
    import tempfile
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    src = tmp_path / "a.flac"
    src.write_bytes(b"f")

    class Proc:
        returncode = 0

        async def wait(self):
            return 0

    async def ffmpeg(*args, **kw):
        with open(args[-1], "wb") as f:
            f.write(b"mp3")
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", ffmpeg)
    out = _run(player.cache_local_transcode(str(src), bulk=True))
    assert os.path.dirname(out) == str(tmp_path / "ms-offline-cache")
    assert player.local_transcode_cached_path(str(src)) is None
    ready = _run(player.cache_local_transcode(str(src)))
    assert _run(player.cache_local_transcode(str(src), bulk=True)) == ready


class Store:
    """Navidrome reduced to one playlist."""

    def __init__(self, monkeypatch, ids, tmp_path):
        self.ids, self.created, self.fail_details, self.writes = list(ids), 0, False, 0
        monkeypatch.setattr(offline, "DATA_DIR", str(tmp_path))
        monkeypatch.setattr(offline, "_ops_lock", asyncio.Lock())

        async def get(pid):
            return {"id": pid, "name": "P", "owner": "u", "tracks": [{"id": i} for i in self.ids]} if pid == "p" else None

        async def reorder(pid, ids):
            self.ids, self.writes = list(ids), self.writes + 1
            return True

        async def update(pid, song_ids_to_add=None, song_indices_to_remove=None):
            self.ids = [x for i, x in enumerate(self.ids) if i not in set(song_indices_to_remove or [])]
            return True

        async def create(name, description=None):
            self.created += 1
            self.ids = []
            return "p"

        async def details(pid, name=None, comment=None):
            return not self.fail_details

        async def error(endpoint, id=None):
            return {"gone": 70}.get(id, 40)

        async def find(name, artist, album=""):
            return {"Known": "k"}.get(name)
        for n, f in (("get_playlist", get), ("reorder_playlist", reorder), ("update_playlist", update),
                     ("create_playlist_and_get_id", create), ("update_playlist_details", details),
                     ("find_song_id", find), ("subsonic_error", error)):
            monkeypatch.setattr(library, n, f)

    def merge(self, op="op-00001", pid="p", details=None, base="", mine="", owner="u"):
        rows = mine if isinstance(mine, list) else [{"id": c, "name": "", "artist": ""} for c in mine]
        return _run(offline.merge_playlist({"username": "u"}, owner, op, pid, details, list(base), rows))


def test_the_same_op_twice_changes_the_playlist_once(monkeypatch, tmp_path):
    s = Store(monkeypatch, "aab", tmp_path)
    first = s.merge(base="aab", mine="abx")
    s.ids.append("z")
    assert s.merge(base="aab", mine="abx") == first
    assert s.ids == list("abxz") and s.writes == 1


def test_a_failure_after_the_rows_does_not_repeat_them(monkeypatch, tmp_path):
    s = Store(monkeypatch, "aab", tmp_path)
    s.fail_details = True
    with pytest.raises(library.TransferError):
        s.merge(base="aab", mine="ab", details={"name": "N"})
    s.ids = list("abz")
    s.fail_details = False
    s.merge(base="aab", mine="ab", details={"name": "N"})
    assert s.ids == list("abz")


def test_created_offline_and_rows_by_name(monkeypatch, tmp_path):
    s = Store(monkeypatch, "", tmp_path)
    out = s.merge(pid="", details={"name": "New"}, mine=[
        {"id": "a", "name": "A", "artist": ""}, {"id": "", "name": "Known", "artist": ""},
        {"id": "", "name": "Nowhere", "artist": "X", "album": ""}])
    assert out == {"id": "p", "missing": [{"name": "Nowhere", "artist": "X", "album": ""}], "ids": ["a", "k", ""]}
    assert s.ids == ["a", "k"] and s.created == 1


def test_someone_elses_or_gone(monkeypatch, tmp_path):
    s = Store(monkeypatch, "a", tmp_path)
    with pytest.raises(library.TransferForbidden):
        s.merge(base="a", mine="", owner="other")
    with pytest.raises(library.TransferMissing):
        s.merge(pid="gone", base="a", mine="")
    # Any other refusal is "not now": the app keeps the edit.
    with pytest.raises(library.TransferError):
        s.merge(op="op-00002", pid="locked", base="a", mine="")
    assert s.ids == ["a"]


def test_opus_is_its_own_file_and_never_from_the_mp3(monkeypatch, tmp_path):
    import tempfile
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    src, mp3 = tmp_path / "a.flac", tmp_path / "b.mp3"
    src.write_bytes(b"f"), mp3.write_bytes(b"m")
    seen = []

    class Proc:
        returncode = 0

        async def wait(self):
            return 0

    async def ffmpeg(*args, **kw):
        seen.append(args)
        with open(args[-1], "wb") as f:
            f.write(b"x")
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", ffmpeg)
    where = {"path": str(src)}

    async def local(name, artist):
        return {"source": "local", **where}
    monkeypatch.setattr(player, "resolve_owned", local)
    _run(player.cache_local_transcode(str(src)))                       # an MP3 made for playback
    path, mime = _run(offline.audio_file("a", "b", "opus"))
    assert path.endswith(".opus") and mime == "audio/ogg" and "libopus" in seen[-1]
    assert _run(offline.audio_file("a", "b", "mp3"))[0].endswith(".mp3")
    # A compact original is not encoded a second time.
    where["path"] = str(mp3)
    n = len(seen)
    assert _run(offline.audio_file("a", "b", "opus")) == (str(mp3), "audio/mpeg") and len(seen) == n
    # A song kept from YouTube is Opus already: as it is for who plays it, an MP3 for the others.
    kept = tmp_path / "c.opus"
    kept.write_bytes(b"o")
    where["path"] = str(kept)
    player._url_cache.clear()
    assert _run(offline.audio_file("a", "b", "opus")) == (str(kept), "audio/ogg") and len(seen) == n
    assert _run(offline.audio_file("a", "b", "original", True)) == (str(kept), "audio/ogg")
    assert _run(offline.audio_file("a", "b", "original"))[0].endswith(".mp3")


def test_playback_gets_opus_only_when_asked_and_a_tag_write_carries_both(monkeypatch, tmp_path):
    import tempfile
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    src = tmp_path / "a.flac"
    src.write_bytes(b"f")

    class Proc:
        returncode = 0

        async def wait(self):
            return 0

    async def ffmpeg(*args, **kw):
        with open(args[-1], "wb") as f:
            f.write(b"opus" if "libopus" in args else b"mp4" if "copy" in args else b"mp3")
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", ffmpeg)
    o = _run(player.cache_local_transcode(str(src), opus=True))
    assert o.endswith(".opus") and player.local_transcode_cached_path(str(src)) is None
    assert _run(player.cache_local_transcode(str(src), bulk=True, opus=True)) == o      # not made twice
    box = _run(player.cache_local_transcode(str(src), opus=2))
    os.unlink(o)                                   # the cache made room: the MP4 is found without it
    assert player.local_transcode_cached_path(str(src), 2) == box == _run(player.cache_local_transcode(str(src), opus=2))
    _run(player.cache_local_transcode(str(src), opus=1))
    _run(player.cache_local_transcode(str(src)))
    old = player.local_transcode_cache_path(str(src))
    os.utime(src, (1, 1))
    player.carry_local_transcode(old, str(src))
    for opus, body in ((1, b"opus"), (0, b"mp3"), (2, b"mp4")):
        with open(player.local_transcode_cached_path(str(src), opus), "rb") as f:
            assert f.read() == body


def test_webkit_gets_the_same_opus_in_an_mp4(monkeypatch, tmp_path):
    import tempfile
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    src, runs = tmp_path / "a.opus", []
    src.write_bytes(b"OggS")

    class Proc:
        returncode = 0

        async def wait(self):
            return 0

    async def ffmpeg(*args, **kw):
        runs.append(args)
        with open(args[-1], "wb") as f:
            f.write(b"mp4")
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", ffmpeg)
    out = _run(player.boxed(str(src), 2))
    assert out.endswith(".m4a") and player.mime_for_path(out) == "audio/mp4"
    assert _run(player.boxed(str(src), 2)) == out and len(runs) == 1
    assert runs[0][runs[0].index("-c:a") + 1] == "copy"
    for same in ((str(src), 1), (str(src), 0), (str(tmp_path / "a.mp3"), 2)):
        assert _run(player.boxed(*same)) == same[0]
    assert len(runs) == 1
