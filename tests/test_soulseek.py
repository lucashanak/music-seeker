"""Soulseek: which file is the song, and when a FLAC may take the place of a YouTube one."""
import asyncio
import os
import shutil
import subprocess
import time

import httpx
import mutagen
import pytest

from app.services import audiocheck, bpm, downloader, player, soulseek, upgrade

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")


@pytest.mark.parametrize("path,artist,title,ok", [
    (r"@@x\Radiohead\2016 - A Moon Shaped Pool\02 - Daydreaming.flac", "Radiohead", "Daydreaming", True),
    (r"m\K_naan\Troubadour\Wavin Flag.flac", "K'NAAN", "Wavin' Flag", True),
    (r"m\K'naan\Troubadour\14 Wavin' Flag (Celebration Mix).flac", "K'NAAN", "Wavin' Flag", False),
    (r"m\Nightwish\Endless Forms\02 Elan.flac", "Nightwish", "Élan (Remastered)", True),
    (r"m\Kina\Singles\Kina - Can We Kiss Forever.flac", "Kina, Adriana Proenza", "Can We Kiss Forever?", True),
    (r"m\Somebody\Covers\Daydreaming.flac", "Radiohead", "Daydreaming", False),
    (r"m\Radiohead\X\Burn the Witch.flac", "Radiohead", "Daydreaming", False),
    (r"m\Radiohead\X\Creep.flac", "Radiohead", "Creep (Acoustic)", False),
    (r"m\Radiohead\X\Creep (Acoustic).flac", "Radiohead", "Creep (Acoustic)", True),
    (r"m\Metallica\X\The Unforgiven II.flac", "Metallica", "The Unforgiven", False),
    (r"m\Metallica\X\Someone.flac", "Metallica", "One", False),
    (r"m\Ed Sheeran\X\Perfect.flac", "Ed Sheeran", "÷", False),
])
def test_which_file_is_the_song(path, artist, title, ok):
    assert soulseek.is_this_song(path, artist, title) is ok


def test_the_query_splits_apostrophes_and_drops_brackets():
    assert soulseek.query("K'NAAN, Somebody", "Wavin' Flag (feat. X)") == "k naan wavin flag"


def _f(**k):
    return {"filename": r"A\B\Song.flac", "size": 30_000_000, "length": 200, **k}


def test_free_slots_first_then_cd_quality_one_file_a_peer():
    rs = [{"username": "queue", "files": [_f()], "uploadSpeed": 9},
          {"username": "hires", "hasFreeUploadSlot": True, "files": [_f(bitDepth=24)]},
          {"username": "cd", "hasFreeUploadSlot": True, "files": [_f(bitDepth=16), _f(bitDepth=16)]},
          {"username": "other length", "hasFreeUploadSlot": True, "files": [_f(length=230)]},
          {"username": "no length", "hasFreeUploadSlot": True, "files": [_f(length=None)]}]
    assert [p for p, _ in soulseek.candidates(rs, "A", "Song", {"flac"}, 201)] == ["cd", "hires", "queue"]


@pytest.fixture
def instant(monkeypatch):
    real = asyncio.sleep
    monkeypatch.setattr(soulseek.asyncio, "sleep", lambda s: real(0))


@pytest.mark.parametrize("state,ok", [("Completed, Succeeded", True), ("Completed, Rejected", False),
                                      ("Completed, Cancelled", False), ("Completed, TimedOut", False)])
def test_only_a_succeeded_transfer_counts(monkeypatch, instant, tmp_path, state, ok):
    for folder, size in (("one", 5), ("two", 10)):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / "Song.flac").write_bytes(b"x" * size)
    monkeypatch.setenv("SLSKD_DOWNLOAD_DIR", str(tmp_path))
    calls = []

    async def api(method, path, body=None):
        calls.append((method, path))
        if method == "GET":
            return {"directories": [{"files": [{"id": "7", "filename": r"A\B\Song.flac", "state": state}]}]}
    monkeypatch.setattr(downloader, "_slskd_api", api)
    got = asyncio.run(soulseek.fetch("p/q", _f(size=10)))
    assert got == (str(tmp_path / "two" / "Song.flac") if ok else None)
    assert ("DELETE", "transfers/downloads/p%2Fq/7?remove=true") in calls


def test_a_manual_download_never_takes_another_song(monkeypatch, tmp_path):
    async def search(q):
        return [{"username": "p", "files": [{"filename": r"A\B\Whole Album.flac", "size": 900_000_000}]}]
    monkeypatch.setattr(soulseek, "search", search)
    assert asyncio.run(downloader._download_track_slskd("A", "Song", "B", "flac")) is False


# --- the replacement ---


@pytest.fixture
def lib(tmp_path, monkeypatch):
    root = tmp_path / "music"
    folder = root / "u" / "Artist" / "Album"
    folder.mkdir(parents=True)
    monkeypatch.setattr(downloader, "MUSIC_DIR", str(root))
    monkeypatch.setattr(downloader, "SLSKD_API_KEY", "k")
    monkeypatch.setattr(upgrade, "FILE", tmp_path / "q.json")
    monkeypatch.setattr(upgrade, "_queue", {})
    monkeypatch.setattr(player, "last_asked", {})
    monkeypatch.setattr(player, "PLAYER_DIR", tmp_path / "player")
    monkeypatch.setattr(upgrade, "_started", -1e9)

    async def nothing(*a, **k):
        return None
    monkeypatch.setattr(downloader, "_trigger_navidrome_scan", nothing)
    monkeypatch.setattr(bpm, "analyze_and_tag", nothing)
    return folder


def _noise(path, seed=1, seconds=30):
    """A random melody over full-band noise: something to recognise, and a spectrum to the top."""
    import numpy as np
    import soundfile as sf
    rng = np.random.default_rng(seed)
    t = np.arange(44100 // 4) / 44100
    notes = [sum(np.sin(2 * np.pi * 220 * 2 ** (n / 12) * h * t) / h for h in (1, 2, 3)) for n in rng.integers(0, 24, seconds * 4)]
    x = np.concatenate(notes) * 0.2
    sf.write(str(path), x + rng.normal(0, 0.03, len(x)), 44100, subtype="PCM_16")
    return str(path)


def _offer(monkeypatch, make):
    async def search(q):
        return [{"username": "p", "hasFreeUploadSlot": True,
                 "files": [_f(filename=r"Artist\Album\Song.flac", length=30)]}]

    async def fetch(peer, f):
        return make()
    monkeypatch.setattr(soulseek, "search", search)
    monkeypatch.setattr(soulseek, "fetch", fetch)


def _queued(lib, tmp_path):
    master = _noise(tmp_path / "master.flac")
    song = str(lib / "Song.opus")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", master, "-c:a", "libopus", "-b:a", "128k", song], check=True)
    asyncio.run(upgrade.add(song, "Song", "Artist", "Album", ""))
    return master, song


@needs_ffmpeg
def test_the_same_recording_in_flac_takes_the_place(lib, tmp_path, monkeypatch):
    master, song = _queued(lib, tmp_path)
    tagged = str(tmp_path / "tagged.flac")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", master, "-c", "copy", "-metadata", "comment=stranger",
                    "-metadata", "title=02 SONG", tagged], check=True)
    _offer(monkeypatch, lambda: tagged)
    assert asyncio.run(upgrade.step())
    assert os.listdir(lib) == ["Song.flac"] and upgrade._queue == {}
    f = mutagen.File(lib / "Song.flac")
    assert (f["title"], f["artist"], f["album"]) == (["Song"], ["Artist"], ["Album"]) and "comment" not in f


@needs_ffmpeg
@pytest.mark.parametrize("what", ["lossy", "another", "damaged", "longer"])
def test_anything_else_is_refused_and_asked_again_tomorrow(lib, tmp_path, monkeypatch, what):
    master, song = _queued(lib, tmp_path)
    fake = str(tmp_path / "fake.flac")
    if what == "lossy":
        mp3 = str(tmp_path / "x.mp3")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", master, "-b:a", "192k", mp3], check=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", mp3, fake], check=True)
    elif what == "another":
        _noise(fake, seed=4)
    elif what == "longer":
        _noise(fake, seconds=36)
    else:
        data = bytearray(open(master, "rb").read())
        data[len(data) // 2:len(data) // 2 + 400] = b"\0" * 400
        open(fake, "wb").write(data)
    _offer(monkeypatch, lambda: fake)
    assert asyncio.run(upgrade.step())
    assert os.listdir(lib) == ["Song.opus"]
    job = upgrade._queue[song]
    assert job["tries"] == 1 and job["next"] - time.time() > 23 * 3600


@needs_ffmpeg
def test_a_song_somebody_plays_is_left_alone(lib, tmp_path, monkeypatch):
    master, song = _queued(lib, tmp_path)

    def while_fetching():
        player.last_asked[song] = time.monotonic()
        return master
    _offer(monkeypatch, while_fetching)
    asyncio.run(upgrade.step())
    assert os.listdir(lib) == ["Song.opus"]
    assert upgrade._queue[song]["tries"] == 0 and upgrade._queue[song]["next"] > time.time()


def test_who_may_not_have_flac_is_not_queued(lib, monkeypatch):
    monkeypatch.setattr(downloader, "_user_allows_lossless", lambda u: False)
    asyncio.run(upgrade.add(str(lib / "Song.opus"), "Song", "Artist", "Album", "u"))
    assert upgrade._queue == {}


def test_it_gives_up_after_the_last_try_and_survives_slskd_being_down(lib, monkeypatch):
    song = str(lib / "Song.opus")
    open(song, "wb").write(b"x")
    upgrade._queue[song] = {"title": "Song", "artist": "Artist", "album": "", "user": "", "tries": 3, "next": 0}
    answers = [httpx.ConnectError("down"), "none"]

    async def replace(path, job):
        a = answers.pop(0)
        if isinstance(a, Exception):
            raise a
        return a
    monkeypatch.setattr(upgrade, "_replace", replace)
    asyncio.run(upgrade.step())
    assert song in upgrade._queue
    upgrade._queue[song]["next"] = 0
    asyncio.run(upgrade.step())
    assert song not in upgrade._queue


def test_a_paused_player_keeps_its_song(lib, tmp_path):
    job = {"title": "Song", "artist": "Artist"}
    assert not upgrade._in_use("/m/Song.opus", job)
    (tmp_path / "player/users/u").mkdir(parents=True)
    (tmp_path / "player/users/u/phone.json").write_text(
        '{"queue": [{"name": "X", "artist": "Y"}, {"name": "Song", "artist": "Artist"}], "current_index": 1}')
    assert upgrade._in_use("/m/Song.opus", job)


def test_nothing_is_replaced_right_after_a_start(lib, monkeypatch):
    monkeypatch.setattr(upgrade, "_started", time.monotonic())
    assert upgrade._in_use("/m/Song.opus", {"title": "Song", "artist": "Artist"})


def test_a_refusing_peer_gives_way_and_a_broken_song_is_given_up(lib, monkeypatch, instant):
    async def api(method, path, body=None):
        if method == "POST":
            raise httpx.HTTPStatusError("500", request=None, response=None)
    monkeypatch.setattr(downloader, "_slskd_api", api)
    assert asyncio.run(soulseek.fetch("p", _f())) is None

    song = str(lib / "Song.opus")
    open(song, "wb").write(b"x")
    upgrade._queue[song] = {"title": "Song", "artist": "Artist", "album": "", "user": "", "tries": 0, "next": 0}

    async def broken(path, job):
        raise ValueError("bad")
    monkeypatch.setattr(upgrade, "_replace", broken)
    asyncio.run(upgrade.step())
    assert upgrade._queue[song]["tries"] == 1


@needs_ffmpeg
def test_a_flac_that_cannot_be_tagged_replaces_nothing(lib, tmp_path, monkeypatch):
    from app.services import mixes
    master, song = _queued(lib, tmp_path)
    monkeypatch.setattr(mixes, "write_tags", lambda *a: False)
    _offer(monkeypatch, lambda: master)
    asyncio.run(upgrade.step())
    assert os.listdir(lib) == ["Song.opus"]


@needs_ffmpeg
def test_over_the_quota_nothing_grows(lib, tmp_path, monkeypatch):
    master, song = _queued(lib, tmp_path)
    upgrade._queue[song]["user"] = "u"
    monkeypatch.setattr(downloader, "_check_quota", lambda u: False)
    _offer(monkeypatch, lambda: master)
    asyncio.run(upgrade.step())
    assert os.listdir(lib) == ["Song.opus"]


@needs_ffmpeg
def test_what_cannot_be_judged_is_not_called_lossless(tmp_path):
    assert audiocheck.cutoff(_noise(tmp_path / "short.flac", seconds=3)) == 0
    assert audiocheck.cutoff(str(tmp_path / "missing.flac")) == 0
    assert audiocheck.cutoff(_noise(tmp_path / "fine.flac", seconds=15)) is None


def test_every_request_for_a_song_counts_as_playing_it(monkeypatch, tmp_path):
    monkeypatch.setattr(player, "_resolve_local_file", lambda n, a: {"source": "local", "path": "/m/Song.opus"})
    player._url_cache.clear()
    for _ in range(2):                  # the second answer comes from the memory
        player.last_asked.clear()
        asyncio.run(player.resolve_stream("Song", "Artist"))
        assert upgrade._in_use("/m/Song.opus", {"title": "x", "artist": "y"})
    player._url_cache.clear()
