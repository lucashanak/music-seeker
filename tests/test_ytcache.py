"""Songs from YouTube: fetched once, kept as YouTube holds them, reused for the library."""
import asyncio
import functools
import http.server
import os
import shutil
import subprocess
import threading

import mutagen
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.dependencies import _stream_auth, bind_navidrome_creds
from app.routers import player as player_router
from app.services import bpm, downloader, library, player, ytcache

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")


@pytest.fixture
def music(tmp_path, monkeypatch):
    root = tmp_path / "music"
    root.mkdir()
    (tmp_path / "tmp").mkdir()
    monkeypatch.setattr(player, "MUSIC_DIR", root)
    monkeypatch.setattr(downloader, "MUSIC_DIR", str(root))
    monkeypatch.setattr(player.tempfile, "gettempdir", lambda: str(tmp_path / "tmp"))

    async def nothing(*a, **k):
        return None
    monkeypatch.setattr(player, "_resolve_navidrome", nothing)
    monkeypatch.setattr(bpm, "analyze_and_tag", nothing)
    player._url_cache.clear()
    player._yt_failed.clear()
    monkeypatch.setattr(player, "_yt_blocked_until", 0.0)
    yield root
    player._url_cache.clear()
    player._yt_failed.clear()


def _tone(path, codec, *extra):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
                    "-c:a", codec, "-b:a", "96k", *extra, str(path)], check=True)
    return str(path)


def _no_youtube(monkeypatch):
    async def never(*a, **k):
        raise AssertionError("YouTube was asked")
    monkeypatch.setattr(player, "_ytdlp_audio", never)
    monkeypatch.setattr(player.ytpick, "search", never)
    monkeypatch.setattr(downloader, "_fetch_original", never)


def _store(ext="opus", codec="libopus", video="VID1"):
    os.makedirs(ytcache.folder(), exist_ok=True)
    path = _tone(f"{ytcache.base('Song', 'Artist')}.{ext}", codec)
    ytcache.remember("Song", "Artist", video)
    return path


def _client():
    app = FastAPI()
    app.include_router(player_router.router)
    app.dependency_overrides[_stream_auth] = lambda: {"username": "u"}
    app.dependency_overrides[bind_navidrome_creds] = lambda: {"username": "u"}
    return TestClient(app)


def _codec(path):
    return subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", path],
                          capture_output=True, text=True).stdout.split()[0].strip(",")


def test_the_store_lives_beside_the_music(music):
    assert ytcache.folder() == str(music / ".yt-cache")


@needs_ffmpeg
def test_a_stored_song_plays_without_asking_youtube_even_while_it_refuses(music, monkeypatch):
    path = _store()
    _no_youtube(monkeypatch)
    player.note_youtube_rate_limit("429")
    assert asyncio.run(player.resolve_stream("Song", "Artist")) == {"source": "youtube", "path": path}


@needs_ffmpeg
@pytest.mark.parametrize("ext,codec,source", [("opus", "libopus", "webm"), ("m4a", "aac", "mp4")])
def test_the_fetched_audio_is_copied_not_encoded(music, tmp_path, ext, codec, source):
    src = _tone(tmp_path / f"in.{source}", codec)
    web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(tmp_path)))
    threading.Thread(target=web.serve_forever, daemon=True).start()
    try:
        got = asyncio.run(player.cache_youtube_stream(
            {"url": f"http://127.0.0.1:{web.server_port}/in.{source}", "ext": ext, "video": "V"}, "Song", "Artist"))
    finally:
        web.shutdown()
    assert got.endswith("." + ext) and _codec(got) == ("opus" if ext == "opus" else "aac")
    sums = [subprocess.run(["ffmpeg", "-v", "error", "-i", p, "-map", "0:a", "-c", "copy", "-f", "streamhash", "-"],
                           capture_output=True, text=True).stdout for p in (src, got)]
    assert sums[0] and sums[0] == sums[1]
    assert ytcache.video("Song", "Artist") == "V"


@needs_ffmpeg
def test_opus_goes_only_to_who_says_it_plays_it(music, monkeypatch):
    path = _store()
    _no_youtube(monkeypatch)
    c = _client()
    url = "/api/player/stream?name=Song&artist=Artist"
    r = c.get(url + "&opus=1")
    assert r.headers["content-type"] == "audio/ogg" and r.content == open(path, "rb").read()
    for quality in ("standard", "lossless"):
        r = c.get(f"{url}&quality={quality}")
        assert r.status_code == 200 and r.headers["content-type"] == "audio/mpeg"
        head = c.head(f"{url}&quality={quality}")
        assert head.headers["content-type"] == "audio/mpeg" and int(head.headers["content-length"]) == len(r.content)
    part = c.get(url + "&opus=1", headers={"Range": "bytes=100-199"})
    assert part.status_code == 206 and len(part.content) == 100


@needs_ffmpeg
def test_an_opus_file_in_the_library_follows_the_same_rule(music):
    (music / "u/Artist/Album").mkdir(parents=True)
    path = _tone(music / "u/Artist/Album/Song.opus", "libopus")
    c = _client()
    url = "/api/player/stream?name=Song&artist=Artist"
    assert c.get(url).headers["content-type"] == "audio/mpeg"
    assert c.get(url + "&opus=1").content == open(path, "rb").read()


@needs_ffmpeg
def test_a_stored_song_joins_the_library_without_a_download(music, monkeypatch):
    path = _store()
    before = open(path, "rb").read()
    _no_youtube(monkeypatch)

    async def cover(url):
        return b"\x89PNG" + b"0" * 50, "image/png"
    monkeypatch.setattr(downloader, "_cover", cover)
    got = asyncio.run(downloader._download_track_ytdlp("Artist", "Song", "Album", "flac", "http://c", username="u"))
    assert got.startswith("Opus ") and got.endswith(" kbps")
    f = mutagen.File(music / "u/Artist/Album/Song.opus")
    assert (f["title"], f["artist"], f["album"]) == (["Song"], ["Artist"], ["Album"])
    assert "albumartist" not in f and f["metadata_block_picture"]
    assert open(path, "rb").read() == before, "the stored original may be playing right now"
    assert os.listdir(music / ".yt-dl") == []


@needs_ffmpeg
def test_mp3_is_still_mp3_for_who_asked_for_it(music, monkeypatch):
    _store()
    _no_youtube(monkeypatch)
    assert asyncio.run(downloader._download_track_ytdlp("Artist", "Song", "Album", "mp3", username="u")).startswith("MP3")
    f = mutagen.File(music / "u/Artist/Album/Song.mp3", easy=True)
    assert f["title"] == ["Song"]


@needs_ffmpeg
def test_the_players_name_of_the_track_finds_the_stored_audio(music, monkeypatch):
    _store()
    _no_youtube(monkeypatch)
    assert asyncio.run(downloader._download_track_ytdlp("Artist, Guest", "Song", "Album", "flac", username="u",
                                                        played_as=("Song", "Artist")))


def _fake_download(monkeypatch, refuse=()):
    asked = []

    async def run(cmd, timeout):
        asked.append(cmd[1])
        vid = cmd[1].rsplit("=", 1)[-1]
        if vid not in refuse:
            out = os.path.dirname(cmd[cmd.index("-o") + 1])
            open(f"{out}/{vid}.opus", "wb").write(b"x" * 10)
        return 0

    async def search(query, limit=5, timeout=20, on_stderr=None):
        return [{"id": v, "title": "t", "url": f"https://www.youtube.com/watch?v={v}", "duration": 200} for v in ("A", "B")]

    async def no_match(n, a):
        return None
    monkeypatch.setattr(downloader, "_run", run)
    monkeypatch.setattr(downloader.ytpick, "search", search)
    monkeypatch.setattr(player, "_ytmusic_match", no_match)
    return asked


def test_a_download_takes_the_video_that_was_heard(music, monkeypatch, tmp_path):
    asked = _fake_download(monkeypatch)
    ytcache.remember("Song", "Artist", "HEARD")
    got = asyncio.run(downloader._fetch_original("Artist", "Song", False, str(tmp_path)))
    assert got.endswith("HEARD.opus") and len(asked) == 1


def test_a_blocked_upload_gives_way_to_the_next(music, monkeypatch, tmp_path):
    _fake_download(monkeypatch, refuse=("A",))
    assert asyncio.run(downloader._fetch_original("Artist", "Song", False, str(tmp_path))).endswith("B.opus")


def test_a_rejected_version_is_dropped_and_not_taken_again(music, monkeypatch, tmp_path):
    os.makedirs(ytcache.folder())
    path = ytcache.base("Song", "Artist") + ".opus"
    open(path, "wb").write(b"x")
    ytcache.remember("Song", "Artist", "A")
    bpm._bpm_cache[bpm._cache_key("Song", "Artist")] = {"bpm": 90}

    async def saved():
        return None
    monkeypatch.setattr(bpm, "_save_cache_async", saved)
    r = _client().post("/api/player/wrong-version", json={"name": "Song", "artist": "Artist"})
    assert r.json() == {"status": "rejected"}
    assert not os.path.exists(path) and ytcache.video("Song", "Artist") == ""
    assert bpm.get_cached_bpm("Song", "Artist") is None
    _fake_download(monkeypatch)
    assert asyncio.run(downloader._fetch_original("Artist", "Song", False, str(tmp_path))).endswith("B.opus")
    asked = []

    async def audio(target, timeout, gone=None):
        asked.append(target)
        return {"url": "http://x", "ext": "opus", "video": "B"}
    monkeypatch.setattr(player, "_ytdlp_audio", audio)
    asyncio.run(player.resolve_stream("Song", "Artist"))
    assert asked == ["https://www.youtube.com/watch?v=B"]


def test_a_library_track_has_no_wrong_version(music):
    (music / "u/Artist/Album").mkdir(parents=True)
    f = music / "u/Artist/Album/Song.flac"
    f.write_bytes(b"x")
    assert asyncio.run(player.wrong_version("Song", "Artist")) == "library"
    assert f.exists()


def test_the_cap_drops_the_least_recently_played_and_keeps_the_notes(music, monkeypatch):
    os.makedirs(ytcache.folder())
    for i, name in enumerate(("old", "new")):
        p = ytcache.base(name, "a") + ".opus"
        open(p, "wb").write(b"x" * 1000)
        os.utime(p, (1000 + i * 1000, 1000 + i * 1000))
        ytcache.remember(name, "a", name)
    monkeypatch.setattr(ytcache, "MAX_BYTES", 1400)
    ytcache.evict()
    assert ytcache.find("old", "a") is None and ytcache.find("new", "a")
    assert ytcache.video("old", "a") == "old"


@needs_ffmpeg
def test_aac_is_decoded_for_the_analysis_and_the_rest_read_as_is(music, tmp_path):
    m4a = _tone(tmp_path / "a.m4a", "aac")
    with bpm._readable(m4a) as p:
        assert p.endswith(".wav") and _codec(p) == "pcm_s16le"
    assert not os.path.exists(p)
    with bpm._readable("/x/a.opus") as p:
        assert p == "/x/a.opus"


@needs_ffmpeg
def test_tempo_tags_reach_an_opus_file_but_never_the_store(music, tmp_path):
    lib = _tone(tmp_path / "a.opus", "libopus")
    bpm.write_tags(lib, bpm=90, key="Am")
    assert bpm.read_bpm_tag(lib) == 90 and bpm.read_key_tag(lib) == "Am"
    stored = _store()
    before = open(stored, "rb").read()
    bpm.write_tags(stored, bpm=90)
    assert open(stored, "rb").read() == before


def _build(monkeypatch, during):
    async def spawn(*args, **kw):
        open(args[-1], "wb").write(b"audio")
        during()

        class Proc:
            returncode = 0

            async def communicate(self):
                return b"", b""
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", spawn)
    return asyncio.run(player.cache_youtube_stream({"url": "http://u", "ext": "opus", "video": "A"}, "Song", "Artist"))


def test_a_version_rejected_while_it_is_fetched_is_not_stored(music, monkeypatch):
    def reject():
        ytcache.remember("Song", "Artist", "A")
        ytcache.reject("Song", "Artist")
    assert _build(monkeypatch, reject) is None
    assert ytcache.find("Song", "Artist") is None


def test_a_rejected_upload_still_plays_when_it_is_the_only_one(music, monkeypatch):
    ytcache.remember("Song", "Artist", "A")
    ytcache.reject("Song", "Artist")
    assert _build(monkeypatch, lambda: None)


def test_the_only_copy_stays_while_youtube_refuses(music):
    os.makedirs(ytcache.folder())
    open(ytcache.base("Song", "Artist") + ".opus", "wb").write(b"x")
    player.note_youtube_rate_limit("429")
    assert asyncio.run(player.wrong_version("Song", "Artist")) == "busy"
    assert ytcache.find("Song", "Artist")


def test_one_broken_track_does_not_end_the_playlist(music, monkeypatch):
    from app.services.jobs import Job

    async def one(artist, title, *a, **k):
        if title == "bad":
            raise OSError("File name too long")
        return "Opus 118 kbps"

    async def missing(*a, **k):
        return None
    monkeypatch.setattr(downloader, "_download_track_ytdlp", one)
    monkeypatch.setattr(library, "find_song_id", missing)
    job = Job(id="1", type="playlist", title="P", url="", method="yt-dlp", format="flac",
              playlist_tracks=[{"name": n, "artist": "A", "image": "x"} for n in ("bad", "good")])
    assert asyncio.run(downloader._run_ytdlp(job)) is True
    assert "1 failures" in job.progress_text


def test_a_very_long_title_fits_the_file_system(music, monkeypatch):
    _fake_download(monkeypatch)
    assert asyncio.run(downloader._download_track_ytdlp("Artist", "ř" * 300, "Album", "flac", username="u"))
    assert len(os.listdir(music / "u/Artist/Album")) == 1


@pytest.mark.parametrize("behind", [True, False])
def test_one_song_does_not_wait_for_its_analysis(music, monkeypatch, behind):
    _fake_download(monkeypatch)
    done = []

    async def go():
        gate = asyncio.Event()

        async def slow(*a):
            await gate.wait()
            done.append(a[0])
        monkeypatch.setattr(bpm, "analyze_and_tag", slow)
        job = asyncio.create_task(downloader._download_track_ytdlp("Artist", "Song", "Album", "flac", username="u",
                                                                  analyze_behind=behind))
        await asyncio.wait([job], timeout=1)
        assert job.done() is behind
        gate.set()
        await job
        await asyncio.gather(*downloader._analyses)
    asyncio.run(go())
    assert done and done[0].endswith("Song.opus")
