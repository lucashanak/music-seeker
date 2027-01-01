"""Asking YouTube less when YouTube has stopped answering.

Measured on production 2026-11-02: an album of tracks nobody owns made the resolver
run a search plus up to five extractions per track, with no memory of failure and no
reaction to being throttled. YouTube answered 429 / "Sign in to confirm you're not a
bot", and from then on every track that was not downloaded returned 404 — the user's
"tracks I haven't downloaded stopped playing". Twenty minutes later the same queries
worked again untouched, which is what makes this our volume rather than their outage.
"""
import asyncio
import time

import pytest

from app.services import player


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    player._url_cache.clear()
    player._yt_failed.clear()
    monkeypatch.setattr(player, "_yt_blocked_until", 0.0)
    # Nothing is owned, so every lookup reaches the YouTube arm.
    monkeypatch.setattr(player, "_resolve_local_file", lambda name, artist: None)

    async def no_navidrome(name, artist):
        return None
    monkeypatch.setattr(player, "_resolve_navidrome", no_navidrome)
    yield
    player._url_cache.clear()
    player._yt_failed.clear()


def _count_youtube_calls(monkeypatch, result=None):
    calls = []

    async def fake(name, artist):
        calls.append((name, artist))
        return result
    monkeypatch.setattr(player, "_resolve_youtube", fake)
    return calls


def test_a_track_that_just_failed_is_not_looked_up_again(monkeypatch):
    calls = _count_youtube_calls(monkeypatch)

    assert asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull")) is None
    assert asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull")) is None

    assert len(calls) == 1, "the second request re-ran the whole search + extractions"


def test_the_memory_of_a_failure_expires(monkeypatch):
    calls = _count_youtube_calls(monkeypatch)
    asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull"))

    # Walk past the TTL rather than sleeping through it.
    monkeypatch.setattr(player, "YT_FAIL_TTL", 300.0)
    for key in list(player._yt_failed):
        player._yt_failed[key] = time.monotonic() - 1

    asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull"))
    assert len(calls) == 2


def test_being_rate_limited_stops_the_youtube_arm_for_every_track(monkeypatch):
    calls = _count_youtube_calls(monkeypatch)
    player.note_youtube_rate_limit("HTTP Error 429: Too Many Requests")

    assert asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull")) is None
    assert asyncio.run(player.resolve_stream("Frozen Gods", "Ragal Ironbull")) is None

    assert calls == [], "kept hammering YouTube while it was refusing us"


def test_the_cooldown_lets_go(monkeypatch):
    calls = _count_youtube_calls(monkeypatch)
    monkeypatch.setattr(player, "YT_COOLDOWN", 0.0)
    player.note_youtube_rate_limit("429")

    assert player.youtube_rate_limited() is False
    asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull"))
    assert len(calls) == 1


def test_an_owned_track_still_plays_while_we_are_backing_off(monkeypatch):
    """The guard skips the YouTube fallback only — a file on disk is found first, so a
    download finishing mid-cool-down is playable at once."""
    calls = _count_youtube_calls(monkeypatch)
    monkeypatch.setattr(player, "_resolve_local_file",
                        lambda name, artist: {"source": "local", "path": "/music/x.flac"})
    player.note_youtube_rate_limit("429")

    got = asyncio.run(player.resolve_stream("Ashfall", "Ragal Ironbull"))
    assert got == {"source": "local", "path": "/music/x.flac"}
    assert calls == []


def test_yt_dlp_saying_429_puts_us_in_the_cooldown(monkeypatch):
    assert player.youtube_rate_limited() is False
    player._note_ytdlp_stderr("search x", "ERROR: [youtube] HTTP Error 429: Too Many Requests")
    assert player.youtube_rate_limited() is True


def test_an_ordinary_yt_dlp_error_does_not(monkeypatch):
    player._note_ytdlp_stderr("extract x", "ERROR: [youtube] abc: Video unavailable")
    assert player.youtube_rate_limited() is False


def test_the_failure_memory_stays_bounded(monkeypatch):
    monkeypatch.setattr(player, "YT_FAIL_MAX", 10)
    _count_youtube_calls(monkeypatch)
    for i in range(40):
        asyncio.run(player.resolve_stream(f"track {i}", "nobody"))
    assert len(player._yt_failed) <= 10


def _fake_ytdlp(monkeypatch, stderr):
    """yt-dlp that finds five uploads and then refuses every extraction."""
    asked = []

    async def search(query, limit=5, timeout=20, on_stderr=None):
        return [{"id": str(i), "title": "t", "url": f"https://yt/{i}"} for i in range(5)]

    class Proc:
        returncode = 1

        async def communicate(self):
            return b"", stderr

    async def spawn(*args, **kw):
        asked.append(args[-1])
        return Proc()
    monkeypatch.setattr(player.ytpick, "search", search)
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", spawn)
    return asked


def test_a_refused_extraction_starts_the_cooldown_and_stops_asking(monkeypatch):
    """2026-12-24: the search still answered, every extraction said "not a bot" — and
    that stderr was dropped, so the server kept asking for five uploads per track."""
    asked = _fake_ytdlp(monkeypatch, "ERROR: [youtube] x: Sign in to confirm you’re not a bot.".encode())
    assert asyncio.run(player.resolve_stream("Ham kummst", "Seiler und Speer")) is None
    assert player.youtube_rate_limited()
    assert len(asked) == 1
    assert asyncio.run(player.resolve_stream("Another", "Artist")) is None
    assert len(asked) == 1


def test_an_unavailable_upload_still_tries_the_others(monkeypatch):
    asked = _fake_ytdlp(monkeypatch, b"ERROR: [youtube] x: Video unavailable")
    assert asyncio.run(player.resolve_stream("Song", "Artist")) is None
    assert not player.youtube_rate_limited()
    assert len(asked) == 5


def test_a_song_whose_every_upload_is_gone_is_left_alone_for_a_day(monkeypatch):
    _fake_ytdlp(monkeypatch, b"ERROR: [youtube] x: Video unavailable")
    asyncio.run(player.resolve_stream("Song", "Artist"))
    assert min(player._yt_failed.values()) - time.monotonic() > 23 * 3600


@pytest.mark.parametrize("err", [b"ERROR: timed out", b"ERROR: [youtube] x: Requested format is not available", b"ERROR: This content isn't available, try again later. Video unavailable"])
def test_any_other_failure_is_asked_again_in_five_minutes(monkeypatch, err):
    _fake_ytdlp(monkeypatch, err)
    asyncio.run(player.resolve_stream("Song", "Artist"))
    assert max(player._yt_failed.values()) - time.monotonic() <= player.YT_FAIL_TTL


def test_an_age_restricted_upload_is_not_a_rate_limit(monkeypatch):
    asked = _fake_ytdlp(monkeypatch, b"ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate")
    assert asyncio.run(player.resolve_stream("Song", "Artist")) is None
    assert not player.youtube_rate_limited()
    assert len(asked) == 5


def test_the_exact_song_of_youtube_music_goes_first(monkeypatch):
    from app.services import ytradio
    asked = _fake_ytdlp(monkeypatch, b"ERROR: Video unavailable")
    monkeypatch.setattr(ytradio, "usable", lambda: True)
    monkeypatch.setattr(ytradio, "_search_songs", lambda q: [
        {"videoId": "VERSION", "title": "Song (Jazz Version)", "artists": [{"name": "Artist"}], "resultType": "song"},
        {"videoId": "OTHER", "title": "Something else", "artists": [{"name": "Artist"}], "resultType": "song"},
        {"videoId": "EXACT", "title": "Song", "artists": [{"name": "Artist"}], "resultType": "song"}])
    asyncio.run(player.resolve_stream("Song", "Artist"))
    assert asked[0].endswith("EXACT")
    assert len(asked) == 6              # then the plain search, as before


@pytest.mark.parametrize("refusals,ok", [(1, True), (2, True), (3, False)])
def test_a_fresh_address_that_answers_403_is_tried_again(monkeypatch, tmp_path, refusals, ok):
    import tempfile
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(player, "YT_403_WAITS", (0, 0))
    runs = []

    async def spawn(*args, **kw):
        runs.append(args)
        bad = len(runs) <= refusals
        if not bad:
            with open(args[-1], "wb") as f:
                f.write(b"mp3")

        class Proc:
            returncode = 8 if bad else 0

            async def communicate(self):
                return b"", b"Server returned 403 Forbidden (access denied)" if bad else b""
        return Proc()
    monkeypatch.setattr(player.asyncio, "create_subprocess_exec", spawn)
    got = asyncio.run(player.cache_youtube_stream({"url": "https://u", "ext": "opus"}, "Song", "Artist"))
    assert bool(got) is ok
    assert len(runs) == min(refusals + 1, 3)
