"""YouTube Music as a recommendation source, and the guards that keep it from
ever costing playback (YouTube rate-limited this server twice in 2026-11).

No network: the ytmusicapi client is a fake (`search_providers._get_ytmusic`).
The conftest gives every test a private ytradio state and PACE 0.
"""
import asyncio
import json
import logging
import threading
import time

import pytest

from app.services import cooccur, lastfm, musicmeta, player, radio, search_providers, ytradio
from app.services import settings as app_settings


def run(coro):
    return asyncio.run(coro)


def _song(vid, title, artist, vtype="MUSIC_VIDEO_TYPE_ATV"):
    return {"videoId": vid, "title": title, "artists": [{"name": artist, "id": "UC" + vid}],
            "album": {"name": "Alb"}, "videoType": vtype,
            "thumbnail": [{"url": "small.jpg"}, {"url": f"https://yt/{vid}.jpg"}]}


class FakeYT:
    """Records every call. `songs` answers search(filter="songs") by query;
    `radios` answers get_watch_playlist by videoId."""

    def __init__(self):
        self.calls = []
        self.songs = {}
        self.radios = {}
        self.artists = {}
        self.pages = {}
        self.error = None
        self.gate = None  # threading.Event: block every call until set

    def _enter(self, what):
        self.calls.append(what)
        if self.gate is not None:
            self.gate.wait(10)
        if self.error is not None:
            raise self.error

    def search(self, query, filter=None, limit=20):
        self._enter(("search", filter, query))
        # Case-insensitive, like YouTube's own search (radio.py passes
        # lower-cased artist names for seeds).
        table = self.artists if filter == "artists" else self.songs
        return next((v for k, v in table.items() if k.lower() == query.lower()), [])

    def get_watch_playlist(self, videoId=None, radio=False, limit=25, **kw):
        self._enter(("watch", videoId))
        assert radio is True
        return self.radios.get(videoId, {"tracks": []})

    def get_artist(self, browse_id):
        self._enter(("artist", browse_id))
        return self.pages.get(browse_id, {})


@pytest.fixture
def yt(monkeypatch, tmp_path):
    fake = FakeYT()
    monkeypatch.setattr(search_providers, "_get_ytmusic", lambda: fake)
    # musicmeta: offline and isolated, as in test_musicmeta.
    monkeypatch.setattr(musicmeta, "_locked_until", 0.0)
    monkeypatch.setattr(musicmeta, "_mcache", {})
    monkeypatch.setattr(musicmeta, "_mloaded", True)
    monkeypatch.setattr(musicmeta, "CACHE_FILE", tmp_path / "musicmeta.json")
    monkeypatch.setattr(musicmeta, "_related", {})
    monkeypatch.setattr(musicmeta, "_top", {})
    monkeypatch.setattr(musicmeta, "_queue", __import__("collections").deque())
    monkeypatch.setattr(musicmeta, "_queued", set())
    monkeypatch.setattr(musicmeta, "_worker", None)
    monkeypatch.setattr(musicmeta, "_ensure_worker", lambda: None)
    monkeypatch.setattr(musicmeta, "_idx", None)
    monkeypatch.setattr(musicmeta, "_idx_task", None)
    monkeypatch.setattr(cooccur, "_cache", {})
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "")
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "")
    monkeypatch.setattr(player, "_yt_blocked_until", 0.0)
    return fake


def _seed_radio(fake, title, artist, vid, rows):
    fake.songs[f"{artist} {title}"] = [_song(vid, title, artist)]
    fake.radios[vid] = {"tracks": [_song(vid, title, artist)] + rows}


def _know_seed(title, artist, vid):
    """The seed's videoId is cached (one call left: the radio itself)."""
    tk = musicmeta._tkey(title, artist)
    ytradio._cput(ytradio._seed_key(tk), v=vid)


async def _drain_worker():
    while ytradio._worker is not None and not ytradio._worker.done():
        await asyncio.wait({ytradio._worker}, timeout=5)


async def _fill(*pairs):
    """Queue seeds the way a request does without a budget, let the worker run."""
    for title, artist in pairs:
        await ytradio.radio_for(title, artist)
    await _drain_worker()


# ── Row normalisation ───────────────────────────────────────────────────────

def test_watch_rows_are_normalised():
    data = {"tracks": [
        _song("seed", "I Don't Wanna Know", "Massimo Scalici"),            # the seed
        {**_song("a1", "Mario - Let Me Love You (Kizomba RMX)", "Malcom Beatz"), "length": "3:45"},
        {**_song("a2", "Earned it", "Dj Kayel"),
         "artists": [{"name": "Dj Kayel"}, {"name": "The Weeknd"}]},
        _song("", "No Id", "X"),                                          # no videoId
        _song("p1", "Episode 4", "Some Podcast", "MUSIC_VIDEO_TYPE_PODCAST_EPISODE"),
        {**_song("n1", "Nobody", "X"), "artists": []},                    # no artist
        _song("a3", "Mario - Let Me Love You (Kizomba RMX)", "Malcom Beatz"),  # dup
        _song("a4", "I Don't Wanna Know (Live)", "Massimo Scalici"),       # seed again
    ]}
    seed_key = musicmeta._tkey("I Don't Wanna Know", "Massimo Scalici")
    rows = ytradio.rows_from_watch(data, seed_key, "seed")
    assert [(r["name"], r["artist"]) for r in rows] == [
        ("Mario - Let Me Love You (Kizomba RMX)", "Malcom Beatz"),
        ("Earned it", "Dj Kayel"),
    ]
    assert rows[0] == {"name": "Mario - Let Me Love You (Kizomba RMX)", "artist": "Malcom Beatz",
                       "album": "Alb", "image": "https://yt/a1.jpg", "type": "track",
                       "via": "ytmusic", "duration_ms": 225000, "match": 1.0}
    assert rows[1]["duration_ms"] == 0   # not known: the row shows nothing
    assert rows[1]["match"] < 1.0
    # The player resolves by name + artist; a videoId would be dead weight.
    assert not any("video" in k.lower() or k == "id" for r in rows for k in r)


def test_seed_pick_needs_the_same_artist():
    res = [_song("x", "Secrete", "Somebody Else"), _song("y", "Secrete (Official)", "Carla's Dreams")]
    assert ytradio._pick_seed("Secrete", "Carla's Dreams", res) == "y"
    assert ytradio._pick_seed("Secrete", "Carla's Dreams • Inna", res) == "y"
    assert ytradio._pick_seed("Secrete", "Nobody", res) == ""
    assert ytradio._pick_seed("Other Song", "Carla's Dreams", res) == ""


# ── Arms produce candidates ─────────────────────────────────────────────────

PLAYLIST = [{"name": f"Song {i}", "artist": f"Artist {i}"} for i in range(6)]


@pytest.fixture
def reco(monkeypatch, yt):
    radio._profile_cache.clear()
    radio._profile_locks.clear()

    async def no_taste(user):
        return None
    monkeypatch.setattr(radio, "_build_taste_profile", no_taste)

    async def deezer_radio(artist_id, artist_name, limit):
        return [{"id": "d1", "name": "Deezer Song", "artist": "Deezer Artist",
                 "image": "d.jpg", "type": "track"}]
    monkeypatch.setattr(radio, "_get_deezer_radio", deezer_radio)
    monkeypatch.setattr(radio.library, "NAVIDROME_PASSWORD", "")
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", True)
    monkeypatch.setattr(radio, "COOCCUR_ENABLED", True)
    for i in range(6):
        _seed_radio(yt, f"Song {i}", f"Artist {i}", f"v{i}",
                    [_song(f"r{i}", f"YT Pick {i}", f"YT Artist {i}")])
    return yt


def test_ytmusic_arm_brings_candidates_into_recommendations(reco):
    async def go():
        cold = await radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST)
        # A cold seed needs two calls PACE apart: never waited for, queued.
        assert not any(r["name"].startswith("YT Pick") for r in cold)
        assert ytradio.pending() or ytradio._worker is not None
        await _drain_worker()
        radio._profile_cache.clear()
        return await radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST)
    recs = run(go())
    yt_names = {r["name"] for r in recs if r["name"].startswith("YT Pick")}
    assert len(yt_names) >= 2, "the seeds' YT Music radio reaches the next request"
    row = next(r for r in recs if r["name"].startswith("YT Pick"))
    assert row["artist"].startswith("YT Artist") and row["image"].endswith(".jpg")


def test_a_seed_with_a_known_video_id_is_waited_for(reco, monkeypatch):
    monkeypatch.setattr(ytradio, "_ensure_worker", lambda: None)
    for i in range(6):
        _know_seed(f"Song {i}", f"Artist {i}", f"v{i}")
    recs = run(radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST))
    assert [c[0] for c in reco.calls] == ["watch"], "one radio call, on the request path"
    assert any(r["name"].startswith("YT Pick") for r in recs)


def test_ytmusic_arm_in_more_like_this(reco):
    _know_seed("Song 2", "Artist 2", "v2")
    recs = run(radio.get_track_radio({"name": "Song 2", "artist": "Artist 2"}, "combined", 20,
                                     tempo_coherent=False))
    assert "YT Pick 2" in {r["name"] for r in recs}


def test_combined_radio_interleaves_ytmusic(reco):
    _know_seed("Song 1", "Artist 1", "v1")
    rows = run(radio.get_radio_tracks("combined", "Song 1", "Artist 1", "", 10))
    names = [r["name"] for r in rows]
    assert names[:2] == ["Deezer Song", "YT Pick 1"] or "YT Pick 1" in names[:3]


def test_similar_tracks_merge_cooccur_and_ytmusic(yt):
    now = time.time()
    cooccur._cache.update({
        "q:zouk:6": {"ts": now, "playlists": [{"id": "p1", "n": 5}]},
        "p:p1": {"ts": now, "tracks": [
            {"name": "Seed", "artist": "S", "image": "s.jpg"},
            {"name": "Both", "artist": "B", "image": "b.jpg"},
            {"name": "Mined Only", "artist": "M", "image": "m.jpg"}]},
    })
    _seed_radio(yt, "Seed", "S", "vs", [_song("y1", "YT Only", "Y"), _song("y2", "Both", "B")])

    async def go():
        await _fill(("Seed", "S"))
        token = ytradio._budget.set(ytradio.Budget())
        try:
            return await musicmeta.get_similar_tracks("Seed", "S", 10)
        finally:
            ytradio._budget.reset(token)
    rows = run(go())
    assert rows[0]["name"] == "Both", "found by both sources ranks first"
    assert {"YT Only", "Mined Only"} <= {r["name"] for r in rows}


def test_similar_artists_merge_deezer_and_ytmusic(yt, monkeypatch):
    async def by_name(q):
        return {"id": "1", "name": q}

    async def related(aid):
        return [{"id": "2", "name": "Shared", "image": ""}, {"id": "3", "name": "Deezer Only", "image": ""}]
    monkeypatch.setattr(search_providers, "_deezer_artist_by_name", by_name)
    monkeypatch.setattr(search_providers, "deezer_related_artists", related)
    yt.artists["Kaysha"] = [{"artist": "Kaysha", "browseId": "UCk"}]
    yt.pages["UCk"] = {"related": {"results": [
        {"title": "YT Only Artist", "browseId": "UC1"}, {"title": "Shared", "browseId": "UC2"}]}}

    async def go():
        first = await musicmeta.get_similar_artists("Kaysha", 10)
        await ytradio._worker  # the YT half fills in the background
        return first, await musicmeta.get_similar_artists("Kaysha", 10)
    first, second = run(go())
    assert [r["name"] for r in first] == ["Shared", "Deezer Only"]
    names = [r["name"] for r in second]
    assert names[0] == "Shared" and set(names) == {"Shared", "Deezer Only", "YT Only Artist"}
    assert second[0]["id"] == "2", "the Deezer row (with its id) is kept"


# ── Protection ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("err", [
    "HTTP Error 429: Too Many Requests",
    "Sign in to confirm you're not a bot",
    "Redirected to https://consent.youtube.com/m?continue=...",
])
def test_breaker_parks_on_a_rate_limit_answer_and_logs_once(yt, caplog, err):
    caplog.set_level(logging.WARNING, logger="musicseeker")
    yt.error = Exception(err)
    _seed_radio(yt, "Song 1", "Artist 1", "v1", [])
    _seed_radio(yt, "Song 2", "Artist 2", "v2", [])

    async def go():
        await _fill(("Song 1", "Artist 1"), ("Song 2", "Artist 2"))
        _know_seed("Song 3", "Artist 3", "v3")
        token = ytradio._budget.set(ytradio.Budget())
        try:
            assert await ytradio.radio_for("Song 3", "Artist 3") == []
            assert await ytradio.radio_for("Song 1", "Artist 1") == []
        finally:
            ytradio._budget.reset(token)
        await _drain_worker()
    run(go())
    assert len(yt.calls) == 1, "parked after the first answer"
    assert not ytradio.usable()
    warnings = [r for r in caplog.records if "YouTube Music" in r.getMessage()]
    assert len(warnings) == 1
    # Playback's own cool-down is untouched.
    assert not player.youtube_rate_limited()
    assert ytradio._parked_until - time.monotonic() >= 29 * 60


def test_repeated_failures_park_too(yt):
    yt.error = RuntimeError("Unable to parse response")
    for i in range(5):
        _seed_radio(yt, f"S{i}", f"A{i}", f"v{i}", [])

    run(_fill(*[(f"S{i}", f"A{i}") for i in range(5)]))
    assert len(yt.calls) == ytradio.FAIL_LIMIT
    assert not ytradio.usable()
    assert not player.youtube_rate_limited()


def test_no_call_while_playback_youtube_is_cooling_down(yt, monkeypatch):
    _seed_radio(yt, "Song 1", "Artist 1", "v1", [_song("r", "Pick", "P")])
    monkeypatch.setattr(player, "_yt_blocked_until", time.monotonic() + 300)
    assert player.youtube_rate_limited()

    async def go():
        token = ytradio._budget.set(ytradio.Budget())
        try:
            a = await ytradio.radio_for("Song 1", "Artist 1")
            b = await musicmeta.get_similar_tracks("Song 1", "Artist 1")
            c = ytradio.related_cached("Artist 1")
            await asyncio.sleep(0.05)
            return a, b, c
        finally:
            ytradio._budget.reset(token)
    assert run(go()) == ([], [], [])
    assert yt.calls == [] and ytradio.pending() == 0


def test_cooldown_reached_mid_queue_stops_the_worker(yt, monkeypatch):
    for i in range(3):
        _seed_radio(yt, f"S{i}", f"A{i}", f"v{i}", [])

    async def go():
        for i in range(3):
            await ytradio.radio_for(f"S{i}", f"A{i}")  # no budget: queued
        monkeypatch.setattr(player, "_yt_blocked_until", time.monotonic() + 300)
        await asyncio.sleep(0.05)
    run(go())
    assert yt.calls == []


@pytest.mark.parametrize("known", [False, True], ids=["cold", "video-ids-known"])
def test_at_most_three_calls_per_recommendation_request(reco, monkeypatch, known):
    monkeypatch.setattr(ytradio, "_ensure_worker", lambda: None)  # count the request only
    if known:
        for i in range(6):
            _know_seed(f"Song {i}", f"Artist {i}", f"v{i}")
    run(radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST))
    assert len(reco.calls) <= 3
    assert len(reco.calls) == (1 if known else 0)
    assert ytradio.pending() >= 2, "the other seeds were queued, not fetched"


def test_a_budget_is_spent_call_by_call():
    b = ytradio.Budget(calls=1)
    assert ytradio._spend(b) and not ytradio._spend(b)


def test_request_path_honours_the_time_budget(reco, monkeypatch):
    monkeypatch.setattr(ytradio, "REQUEST_BUDGET_S", 0.8)
    monkeypatch.setattr(ytradio, "_ensure_worker", lambda: None)
    for i in range(6):
        _know_seed(f"Song {i}", f"Artist {i}", f"v{i}")
    reco.gate = threading.Event()  # every YT Music call hangs until released

    async def go():
        t0 = time.monotonic()
        recs = await radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST)
        elapsed = time.monotonic() - t0
        reco.gate.set()
        for t in list(ytradio._inflight.values()):
            await asyncio.wait({t}, timeout=2)
        return recs, elapsed
    recs, elapsed = run(go())
    assert elapsed < 1.5, elapsed
    assert len(reco.calls) == 1
    assert recs, "the other arms still answer"
    # The waited-for seed finished in the background and is cached now: the
    # next request gets it without a call.
    assert any(k.startswith("radio:") and v.get("rows") for k, v in ytradio._c.items())


def test_a_cache_hit_makes_no_call(yt, tmp_path, monkeypatch):
    _seed_radio(yt, "Song 1", "Artist 1", "v1", [_song("r", "Pick", "P")])

    async def fill():
        token = ytradio._budget.set(ytradio.Budget())
        try:
            return await ytradio.radio_for("Song 1", "Artist 1")
        finally:
            ytradio._budget.reset(token)
    run(_fill(("Song 1", "Artist 1")))
    assert [r["name"] for r in run(fill())] == ["Pick"]
    assert len(yt.calls) == 2  # seed search + radio
    on_disk = json.loads((tmp_path / "ytmusic_reco.json").read_text())
    assert any(k.startswith("seed:") for k in on_disk) and "radio:v1" in on_disk
    # A fresh process reads it back and asks YouTube nothing.
    monkeypatch.setattr(ytradio, "_c", {})
    monkeypatch.setattr(ytradio, "_cloaded", False)
    yt.calls.clear()
    assert [r["name"] for r in run(fill())] == ["Pick"]
    assert yt.calls == []


def test_radio_answers_live_at_least_48h(yt):
    _seed_radio(yt, "Song 1", "Artist 1", "v1", [_song("r", "Pick", "P")])
    run(_fill(("Song 1", "Artist 1")))
    ytradio._c["radio:v1"]["ts"] = time.time() - 47 * 3600
    assert ytradio.cached_radio("Song 1", "Artist 1")
    assert ytradio.RADIO_TTL >= 48 * 3600


def test_calls_are_paced_and_one_at_a_time(yt, monkeypatch):
    monkeypatch.setattr(ytradio, "PACE", 0.05)
    stamps = []
    in_flight = [0, 0]
    orig = yt._enter

    def enter(what):
        in_flight[0] += 1
        in_flight[1] = max(in_flight[1], in_flight[0])
        stamps.append(time.monotonic())
        time.sleep(0.01)
        in_flight[0] -= 1
        return orig(what)
    monkeypatch.setattr(yt, "_enter", enter)
    for i in range(3):
        _seed_radio(yt, f"S{i}", f"A{i}", f"v{i}", [])

    run(_fill(*[(f"S{i}", f"A{i}") for i in range(3)]))
    assert len(stamps) == 6 and in_flight[1] == 1
    assert all(b - a >= 0.045 for a, b in zip(stamps, stamps[1:]))


def test_a_ytmusic_row_counts_as_one_source_whichever_arm_carried_it(reco, monkeypatch):
    """YT rows reach arm A (facade similar tracks, combined radio) and the
    ytmusic arm; scoring must see ONE source, not three."""
    seen = []
    orig = radio._diversify

    def spy(scored, limit, **kw):
        seen.extend(scored)
        return orig(scored, limit, **kw)
    monkeypatch.setattr(radio, "_diversify", spy)
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)
    for i in range(6):
        _know_seed(f"Song {i}", f"Artist {i}", f"v{i}")

    async def go():
        await _fill(*[(f"Song {i}", f"Artist {i}") for i in range(6)])
        await radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST)
    run(go())
    scores = {t["name"]: sc for sc, t in seen}
    # A YT-only pick at the top of its radio: 1 source (2.0) + match 1.0 x 3.0.
    yt = [sc for n, sc in scores.items() if n.startswith("YT Pick")]
    assert yt and max(yt) <= 2.0 + 3.0 + 0.5 + 1e-6


# ── Round 3 (review fixes) ──────────────────────────────────────────────────

def test_a_worker_that_stopped_on_a_cooldown_strands_nothing(yt, monkeypatch):
    """Reproduced in review: queue full, cool-down, cool-down over -> no call
    ever again (the keys stayed queued, `_enqueue` returned before starting a
    worker). Now the stopped worker drops its queue and every enqueue makes
    sure a worker runs."""
    monkeypatch.setattr(ytradio, "QUEUE_MAX", 2)
    for i in range(3):
        _seed_radio(yt, f"S{i}", f"A{i}", f"v{i}", [_song(f"r{i}", f"Pick {i}", "P")])

    async def go():
        await ytradio.radio_for("S0", "A0")
        await ytradio.radio_for("S1", "A1")            # the queue is full
        monkeypatch.setattr(player, "_yt_blocked_until", time.monotonic() + 300)
        await asyncio.sleep(0.05)                       # the worker meets the cool-down
        assert yt.calls == []
        monkeypatch.setattr(player, "_yt_blocked_until", 0.0)
        await ytradio.radio_for("S0", "A0")             # the same key again
        await ytradio.radio_for("S2", "A2")             # and a new one
        await _drain_worker()
    run(go())
    assert [r["name"] for r in ytradio.cached_radio("S0", "A0")] == ["Pick 0"]
    assert [r["name"] for r in ytradio.cached_radio("S2", "A2")] == ["Pick 2"]


def test_one_uploaders_different_songs_stay_apart():
    """'Artist - Title' uploads by one uploader are different songs: the loose
    title key (everything after ' - ' dropped) made them one row."""
    data = {"tracks": [
        _song("seed", "Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel"),
        _song("a1", "Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel"),
        _song("a2", "Drake - Hotline Bling (Kizomba Remix)", "DJ Kayel"),
        _song("a3", "Drake - One Dance (Kizomba Remix)", "DJ Kayel"),
        _song("a4", "Rihanna - Diamonds (Kizomba Remix) [Official Video]", "DJ Kayel"),
    ]}
    seed = musicmeta._fkey("Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel")
    rows = ytradio.rows_from_watch(data, seed, "seed")
    assert [r["name"] for r in rows] == [
        "Rihanna - Umbrella (Kizomba Remix)",       # a remix by another uploader: kept as is
        "Drake - Hotline Bling (Kizomba Remix)",
        "Drake - One Dance (Kizomba Remix)",
    ]


def test_two_uploads_by_one_uploader_are_two_seeds(yt):
    _seed_radio(yt, "Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel", "vd",
                [_song("x1", "From Diamonds", "X")])
    _seed_radio(yt, "Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel", "vu",
                [_song("x2", "From Umbrella", "X")])
    run(_fill(("Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel"),
              ("Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel")))
    assert [r["name"] for r in ytradio.cached_radio(
        "Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel")] == ["From Diamonds"]
    assert [r["name"] for r in ytradio.cached_radio(
        "Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel")] == ["From Umbrella"]


def test_similar_tracks_keep_one_uploaders_songs_apart(yt):
    _seed_radio(yt, "Seed", "S", "vs", [
        _song("y1", "Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel"),
        _song("y2", "Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel")])

    async def go():
        await _fill(("Seed", "S"))
        token = ytradio._budget.set(ytradio.Budget())
        try:
            return await musicmeta.get_similar_tracks("Seed", "S", 10)
        finally:
            ytradio._budget.reset(token)
    assert [r["name"] for r in run(go())] == [
        "Rihanna - Umbrella (Kizomba Remix)", "Rihanna - Diamonds (Kizomba Remix)"]


def test_video_noise_is_stripped_from_titles():
    for raw, clean in [("Hello (Official Music Video)", "Hello"),
                       ("Hello [Official Video]", "Hello"),
                       ("Hello (Official Audio)", "Hello"),
                       ("Hello (Lyric Video)", "Hello"),
                       ("Hello (Lyrics)", "Hello"),
                       ("Hello (Visualizer)", "Hello"),
                       ("Hello (Official HD Video)", "Hello"),
                       ("Hello (HD)", "Hello"),
                       ("Hello (4K)", "Hello"),
                       ("Hello (Kizomba Remix)", "Hello (Kizomba Remix)"),
                       ("Hello (Live)", "Hello (Live)"),
                       ("Adele - Hello (Zouk Remix) (Official Video)", "Adele - Hello (Zouk Remix)")]:
        assert musicmeta.clean_title(raw) == clean, raw


def test_a_music_video_title_does_not_bring_back_an_owned_song(reco):
    reco.radios["v0"]["tracks"] += [
        _song("h1", "Hello (Official Music Video)", "Adele"),
        _song("h2", "Someone Like You [Official Video]", "Adele")]
    owned = PLAYLIST + [{"name": "Hello", "artist": "Adele"}]

    async def go():
        await _fill(*[(f"Song {i}", f"Artist {i}") for i in range(6)])
        return await radio.get_playlist_recommendations(PLAYLIST, "combined", 40, exclude=owned)
    names = [r["name"] for r in run(go())]
    cached = [r["name"] for r in ytradio.cached_radio("Song 0", "Artist 0")]
    assert "Hello" in cached and "Someone Like You" in cached
    assert not any(n.lower().startswith("hello") for n in names), names
    assert "Someone Like You" in names


def test_an_unreadable_answer_is_cached_briefly_and_counts_towards_the_breaker(yt):
    for i in range(3):
        _know_seed(f"S{i}", f"A{i}", f"v{i}")
        yt.radios[f"v{i}"] = ["not", "a", "watch", "playlist"]

    async def one(i):
        token = ytradio._budget.set(ytradio.Budget())
        try:
            return await ytradio.radio_for(f"S{i}", f"A{i}")
        finally:
            ytradio._budget.reset(token)

    async def go():
        assert await one(0) == []
        assert await one(0) == []     # a second request: no second call
        assert ytradio.usable()
        await one(1)
        await one(2)
    run(go())
    assert [c for c in yt.calls if c == ("watch", "v0")] == [("watch", "v0")]
    e = ytradio._c["radio:v0"]
    assert e["bad"] and e["rows"] == []
    assert ytradio._cget("radio:v0", ytradio.RADIO_TTL) is not None
    e["ts"] = time.time() - ytradio.BAD_TTL - 1
    assert ytradio._cget("radio:v0", ytradio.RADIO_TTL) is None, "only briefly"
    assert not ytradio.usable(), "FAIL_LIMIT unreadable answers park the source"
    assert not player.youtube_rate_limited()


def test_an_unreadable_seed_search_is_cached_too(yt):
    yt.songs["A1 S1"] = {"weird": "shape"}
    run(_fill(("S1", "A1")))
    run(_fill(("S1", "A1")))
    assert yt.calls == [("search", "songs", "A1 S1")]
    assert ytradio._c[ytradio._seed_key(musicmeta._fkey("S1", "A1"))]["bad"]


def test_an_unresolvable_seed_costs_one_search_not_one_per_request(yt):
    yt.songs["A1 S1"] = [_song("zz", "Another Song", "Another Artist")]
    for _ in range(3):
        run(_fill(("S1", "A1")))
    assert yt.calls == [("search", "songs", "A1 S1")]
    assert ytradio.cached_radio("S1", "A1") == []


def test_cache_writes_never_serialise_on_the_event_loop(yt, monkeypatch):
    on_loop = []
    real = json.dumps

    def spy(obj, *a, **kw):
        if isinstance(obj, dict) and any(str(k).startswith(("seed:", "radio:")) for k in obj):
            on_loop.append(threading.current_thread() is threading.main_thread())
        return real(obj, *a, **kw)
    monkeypatch.setattr(json, "dumps", spy)
    _seed_radio(yt, "S1", "A1", "v1", [_song("r", "Pick", "P")])
    run(_fill(("S1", "A1")))
    assert on_loop and not any(on_loop), "json.dumps of the cache ran on the loop"


def test_the_yt_cache_is_bounded_per_kind(monkeypatch, tmp_path):
    monkeypatch.setattr(ytradio, "MAX_RADIO_ENTRIES", 2)
    monkeypatch.setattr(ytradio, "MAX_SEED_ENTRIES", 2)
    monkeypatch.setattr(ytradio, "MAX_RELATED_ENTRIES", 2)
    for i in range(4):
        for kind in ("radio:", "seed:", "related:"):
            ytradio._cput(f"{kind}{i}", rows=[{"name": "x"}], v="vid")
            ytradio._c[f"{kind}{i}"]["ts"] = 1000 + i
    run(ytradio.flush())
    on_disk = json.loads((tmp_path / "ytmusic_reco.json").read_text())
    for data in (ytradio._c, on_disk):
        assert sorted(data) == ["radio:2", "radio:3", "related:2", "related:3",
                                "seed:2", "seed:3"]


def test_a_crash_mid_write_leaves_the_old_yt_cache(monkeypatch, tmp_path):
    path = tmp_path / "ytmusic_reco.json"
    path.write_text('{"seed:old": {"ts": 1, "v": "x"}}')
    ytradio._cput("seed:new", v="y")

    def boom(fd):
        raise OSError("disk gone")
    monkeypatch.setattr(ytradio.jsonstore.os, "fsync", boom)
    run(ytradio.flush())
    assert json.loads(path.read_text()) == {"seed:old": {"ts": 1, "v": "x"}}
    assert [p.name for p in tmp_path.iterdir()] == ["ytmusic_reco.json"], "no temp file left"
    assert ytradio._cdirty, "still dirty: the next flush writes it"


def test_an_hourly_fuse_caps_yt_music_calls(yt, monkeypatch):
    monkeypatch.setattr(ytradio, "HOURLY_MAX", 3)
    for i in range(4):
        _seed_radio(yt, f"S{i}", f"A{i}", f"v{i}", [])
    run(_fill(*[(f"S{i}", f"A{i}") for i in range(4)]))
    assert len(yt.calls) == 3
    assert not ytradio.usable()
    assert not player.youtube_rate_limited()


def test_two_concurrent_callers_are_never_two_calls_in_flight(yt, monkeypatch):
    in_flight = [0, 0]
    lock = threading.Lock()
    orig = yt._enter

    def enter(what):
        with lock:
            in_flight[0] += 1
            in_flight[1] = max(in_flight[1], in_flight[0])
        time.sleep(0.03)
        with lock:
            in_flight[0] -= 1
        return orig(what)
    monkeypatch.setattr(yt, "_enter", enter)

    async def go():
        await asyncio.gather(*[ytradio._call(ytradio._search_songs, f"q{i}") for i in range(4)])
    run(go())
    assert len(yt.calls) == 4 and in_flight[1] == 1


def test_track_radio_counts_a_ytmusic_row_as_one_source(reco, monkeypatch):
    """The track radio's similar arm (facade) and ytmusic arm both carry YT
    rows: one source, as in the playlist recommendations."""
    seen = []
    orig = radio._diversify

    def spy(scored, limit, **kw):
        seen.extend(scored)
        return orig(scored, limit, **kw)
    monkeypatch.setattr(radio, "_diversify", spy)
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)
    _know_seed("Song 2", "Artist 2", "v2")
    run(_fill(("Song 2", "Artist 2")))
    run(radio.get_track_radio({"name": "Song 2", "artist": "Artist 2"}, "combined", 20,
                              tempo_coherent=False))
    yt_scores = [sc for sc, t in seen if t["name"] == "YT Pick 2"]
    assert yt_scores
    # match 1.0 x 3.5 + ONE source x 2.0 (two sources would be 7.5).
    assert yt_scores[0] <= 3.5 + 2.0 + 0.5 + 1e-6, yt_scores


def test_production_constants_are_pinned():
    """conftest patches PACE (and tests patch the others): read the values the
    module source sets, which is what production runs."""
    import ast
    import inspect

    def consts(mod):
        out = {}
        for node in ast.parse(inspect.getsource(mod)).body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                    and isinstance(node.targets[0], ast.Name):
                try:
                    out[node.targets[0].id] = eval(compile(ast.Expression(node.value), "c", "eval"),
                                                   {"__builtins__": {}})
                except Exception:
                    pass
        return out
    yt = consts(ytradio)
    mm = consts(musicmeta)
    assert yt["PACE"] == 2.0
    assert yt["REQUEST_BUDGET_S"] == 3.0
    assert yt["REQUEST_MAX_CALLS"] == 3
    assert yt["PARK_SECONDS"] >= 1800
    assert yt["FAIL_LIMIT"] <= 3
    assert yt["HOURLY_MAX"] <= 300
    assert yt["RADIO_TTL"] >= 48 * 3600
    assert mm["MB_INTERVAL"] >= 1.0
    assert mm["LOCK_SECONDS"] == 24 * 3600
    from app.services import tagvec
    assert consts(tagvec)["FREE_TTL"] == 30 * 24 * 3600


def test_a_comma_in_one_artists_name_still_finds_the_seed():
    results = [_song("t1", "EARFQUAKE", "Tyler, The Creator")]
    assert ytradio._pick_seed("EARFQUAKE", "Tyler, The Creator", results) == "t1"
    # Two artists joined by the app still match on the primary one.
    assert ytradio._pick_seed("EARFQUAKE", "Tyler, The Creator • Playboi Carti",
                              results) == "t1"
    assert ytradio._pick_seed("EARFQUAKE", "Tyler", [_song("x", "EARFQUAKE", "Tyler Joseph")]) == ""



# ── Round 4 ─────────────────────────────────────────────────────────────────

def test_the_hourly_fuse_blocks_at_300_recovers_after_the_hour_and_never_parks(yt):
    """Production value (300): 299 calls already this hour, one more is allowed."""
    now = time.monotonic()
    ytradio._hour.extend([now - 10] * 299)
    _know_seed("S1", "A1", "v1")
    yt.radios["v1"] = {"tracks": [_song("r", "Pick", "P")]}

    async def go():
        await ytradio._call(ytradio._watch, "v1")
        assert not ytradio.usable()
        with pytest.raises(ytradio.Unavailable):
            await ytradio._call(ytradio._watch, "v1")
    run(go())
    assert len(yt.calls) == 1
    assert ytradio._parked_until == 0.0, "the fuse never parks"
    assert not player.youtube_rate_limited(), "nor touches playback's cool-down"
    # An hour later the stamps are pruned and the source is usable again.
    aged = [t - 3601 for t in ytradio._hour]
    ytradio._hour.clear()
    ytradio._hour.extend(aged)
    assert ytradio.usable()
    assert len(ytradio._hour) == 0, "old stamps are pruned"


def test_the_yt_queue_is_bounded(monkeypatch):
    monkeypatch.setattr(ytradio, "QUEUE_MAX", 2)
    monkeypatch.setattr(ytradio, "_ensure_worker", lambda: None)
    for i in range(4):
        ytradio._enqueue(("radio", f"S{i}", f"A{i}"))
    ytradio._enqueue(("radio", "S0", "A0"))          # a duplicate is not added either
    assert ytradio.pending() == 2 and len(ytradio._queued) == 2


def test_pick_seed_keeps_distinct_dash_titles():
    results = [_song("u", "Rihanna - Umbrella (Kizomba Remix)", "DJ Kayel"),
               _song("d", "Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel")]
    assert ytradio._pick_seed("Rihanna - Diamonds (Kizomba Remix)", "DJ Kayel", results) == "d"
    assert ytradio._pick_seed("Diamonds", "DJ Kayel", results) == "d"


@pytest.mark.parametrize("broken", ["search", "page"])
def test_an_unreadable_related_artists_answer_is_cached(yt, broken):
    if broken == "search":
        yt.artists["Kaysha"] = {"not": "a list"}
    else:
        yt.artists["Kaysha"] = [{"artist": "Kaysha", "browseId": "UCk"}]
        yt.pages["UCk"] = ["not", "a", "page"]

    async def go():
        assert ytradio.related_cached("Kaysha") == []
        await _drain_worker()
        n = len(yt.calls)
        assert ytradio.related_cached("Kaysha") == []
        await _drain_worker()
        return n
    n = run(go())
    assert len(yt.calls) == n, "cached: no second call"
    assert ytradio._c["related:kaysha"]["bad"] == 1
    assert ytradio._bad == 1


def test_a_readable_answer_resets_the_unreadable_count(yt):
    for i in range(5):
        _know_seed(f"S{i}", f"A{i}", f"v{i}")
        yt.radios[f"v{i}"] = (["odd"] if i != 2
                              else {"tracks": [_song("r", "Pick", "P")]})

    async def go():
        for i in range(5):
            token = ytradio._budget.set(ytradio.Budget())
            try:
                await ytradio.radio_for(f"S{i}", f"A{i}")
            finally:
                ytradio._budget.reset(token)
    run(go())
    assert len(yt.calls) == 5
    assert ytradio.usable(), "2 unreadable, 1 readable, 2 unreadable: never 3 in a row"
    assert ytradio._bad == 2


def test_the_breaker_warns_once_per_park(yt, caplog):
    caplog.set_level(logging.WARNING, logger="musicseeker")
    ytradio._park("first")
    ytradio._park("second")          # parked already: no second warning
    assert len([r for r in caplog.records if "YouTube Music" in r.getMessage()]) == 1
    ytradio._parked_until = time.monotonic() - 1   # that park is over
    ytradio._park("third")
    assert len([r for r in caplog.records if "YouTube Music" in r.getMessage()]) == 2


# ── YT-only share of a playlist page (2026-12-07) ───────────────────────────

def _many_yt(reco, per_seed=6):
    for i in range(6):
        _seed_radio(reco, f"Song {i}", f"Artist {i}", f"v{i}",
                    [_song(f"r{i}_{j}", f"YT Pick {i}.{j}", f"YT Artist {i}.{j}")
                     for j in range(per_seed)])
        _know_seed(f"Song {i}", f"Artist {i}", f"v{i}")


def _other_rows(n):
    async def deezer_radio(artist_id, artist_name, limit):
        return [{"id": f"d{artist_name}{k}", "name": f"Deezer Song {artist_name} {k}",
                 "artist": f"Deezer Artist {artist_name} {k}", "image": "d.jpg", "type": "track"}
                for k in range(n)]
    return deezer_radio


def test_yt_only_rows_take_at_most_their_share_of_a_playlist_page(reco, monkeypatch):
    """On MyZouk YT Music filled 15 of 20 places and pushed the scene's
    co-occurrence picks out. With other candidates available it gets
    int(limit * YT_ONLY_SHARE) places."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)
    monkeypatch.setattr(radio, "_get_deezer_radio", _other_rows(4))
    _many_yt(reco)
    run(_fill(*[(f"Song {i}", f"Artist {i}") for i in range(6)]))
    recs = run(radio.get_playlist_recommendations(PLAYLIST, "combined", 10, exclude=PLAYLIST))
    yt = [r for r in recs if r["name"].startswith("YT Pick")]
    assert len(recs) == 10
    assert len(yt) == int(10 * radio.YT_ONLY_SHARE) == 4, [r["name"] for r in recs]


def test_the_share_cap_never_makes_the_page_shorter(reco, monkeypatch):
    """Autoplay plays this list: when YT Music is all there is, it fills the page."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)

    async def nothing(artist_id, artist_name, limit):
        return []
    monkeypatch.setattr(radio, "_get_deezer_radio", nothing)
    _many_yt(reco)
    run(_fill(*[(f"Song {i}", f"Artist {i}") for i in range(6)]))
    recs = run(radio.get_playlist_recommendations(PLAYLIST, "combined", 10, exclude=PLAYLIST))
    assert len(recs) == 10 and all(r["name"].startswith("YT Pick") for r in recs)


def test_track_radio_has_no_yt_share_cap(reco, monkeypatch):
    """"More like this" is one seed's radio: YT Music is the right source there."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)
    monkeypatch.setattr(radio, "_get_deezer_radio", _other_rows(4))
    _many_yt(reco, per_seed=10)
    run(_fill(("Song 2", "Artist 2")))
    recs = run(radio.get_track_radio({"name": "Song 2", "artist": "Artist 2"}, "combined", 10,
                                     tempo_coherent=False))
    # The Deezer rows are there but score lower; nothing pushes the YT picks down.
    assert all(r["name"].startswith("YT Pick") for r in recs), [r["name"] for r in recs]


def test_diversify_share_cap_defers_rather_than_drops():
    a = [{"name": f"a{i}", "artist": f"A{i}"} for i in range(5)]
    b = [{"name": f"b{i}", "artist": f"B{i}"} for i in range(2)]
    scored = [(10 - i, t) for i, t in enumerate(a + b)]
    share = {id(t) for t in a}
    # limit 5, share 0.4 -> 2 places while B rows last; a2 only fills the rest.
    out = radio._diversify(scored, 5, share_ids=share, share=0.4)
    assert sorted(t["name"] for t in out) == ["a0", "a1", "a2", "b0", "b1"]
    # Autoplay plays in order: the capped rows never lead, the overflow comes last.
    assert [t["name"] for t in out] == ["b0", "b1", "a0", "a1", "a2"]
    out = radio._diversify(scored, 7, share_ids=share, share=0.4)
    assert [t["name"] for t in out] == ["b0", "b1", "a0", "a1", "a2", "a3", "a4"]


def test_capped_rows_are_spread_through_the_page():
    a = [{"name": f"a{i}", "artist": f"A{i}"} for i in range(8)]
    b = [{"name": f"b{i}", "artist": f"B{i}"} for i in range(12)]
    scored = [(30 - i, t) for i, t in enumerate(a + b)]   # every A outscores every B
    out = radio._diversify(scored, 20, share_ids={id(t) for t in a}, share=0.4)
    names = [t["name"] for t in out]
    assert sum(n.startswith("a") for n in names) == 8
    for p in range(1, 21):
        assert sum(n.startswith("a") for n in names[:p]) <= p * 0.4 + 1e-9, names
    assert [n for n in names if n.startswith("a")] == [f"a{i}" for i in range(8)]
    assert [n for n in names if n.startswith("b")] == [f"b{i}" for i in range(12)]


def test_a_share_of_zero_puts_capped_rows_last_but_keeps_them():
    a = [{"name": "a", "artist": "A"}]
    b = [{"name": "b", "artist": "B"}]
    out = radio._diversify([(2, a[0]), (1, b[0])], 2, share_ids={id(a[0])}, share=0.0)
    assert [t["name"] for t in out] == ["b", "a"]
    # A full page with share 0 has no place for it at all.
    out = radio._diversify([(2, a[0]), (1, b[0])], 1, share_ids={id(a[0])}, share=0.0)
    assert [t["name"] for t in out] == ["b"]


def test_diversify_caps_tracks_per_artist():
    one = [{"name": f"x{i}", "artist": "Same"} for i in range(8)]
    out = radio._diversify([(10 - i, t) for i, t in enumerate(one)], 8)
    assert len(out) == radio.DIVERSIFY_MAX_PER_ARTIST


@pytest.mark.parametrize("raw,want", [
    (None, 0.4), ("0.25", 0.25), ("abc", 0.4), ("nan", 0.4), ("inf", 0.4),
    ("-1", 0.0), ("2", 1.0), ("", 0.4),
])
def test_a_bad_share_setting_never_breaks_recommendations(raw, want):
    assert radio._share_from_env(raw) == want


def test_a_yt_row_resolved_through_deezer_stays_one_capped_source(monkeypatch):
    """A YT row without a thumbnail is looked up; the found dict must keep `via`."""
    async def resolve(name, artist, kind, provider=None, fallback=None):
        return {"id": "dz1", "name": name, "artist": artist, "image": "d.jpg", "type": "track"}
    monkeypatch.setattr(radio.search_providers, "resolve", resolve)
    rows = run(radio._resolve_lastfm_tracks(
        [{"name": "N", "artist": "A", "via": "ytmusic"}, {"name": "M", "artist": "B"}],
        "deezer", ""))
    assert rows[0]["via"] == "ytmusic" and "via" not in rows[1]


def test_diversify_fill_keeps_the_per_artist_cap():
    one = [{"name": f"x{i}", "artist": "Same"} for i in range(8)]
    other = [{"name": "o", "artist": "Other"}]
    scored = [(10 - i, t) for i, t in enumerate(one + other)]
    out = radio._diversify(scored, 9, share_ids={id(t) for t in one}, share=1 / 9)
    assert sum(t["artist"] == "Same" for t in out) == radio.DIVERSIFY_MAX_PER_ARTIST


def test_a_yt_row_another_arm_also_found_is_not_capped(reco, monkeypatch):
    """Only rows YT Music ALONE found count against the share; a pick Deezer
    confirms is ordinary evidence."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", False)
    _many_yt(reco)

    async def deezer_echo(artist_id, artist_name, limit):
        # Deezer returns the YT picks of every seed (same title + artist).
        return [{"id": f"d{i}{j}", "name": f"YT Pick {i}.{j}", "artist": f"YT Artist {i}.{j}",
                 "image": "d.jpg", "type": "track"} for i in range(6) for j in range(6)] + \
               [{"id": f"o{k}", "name": f"Deezer Only {k}", "artist": f"Deezer Only {k}",
                 "image": "d.jpg", "type": "track"} for k in range(10)]
    monkeypatch.setattr(radio, "_get_deezer_radio", deezer_echo)
    shares = []
    orig = radio._diversify

    def spy(scored, limit, **kw):
        shares.append(len(kw.get("share_ids") or ()))
        return orig(scored, limit, **kw)
    monkeypatch.setattr(radio, "_diversify", spy)
    run(_fill(*[(f"Song {i}", f"Artist {i}") for i in range(6)]))
    recs = run(radio.get_playlist_recommendations(PLAYLIST, "combined", 10, exclude=PLAYLIST))
    assert shares == [0], "every YT pick is also a Deezer pick: none is capped"
    assert len(recs) == 10 and all(r["name"].startswith("YT Pick") for r in recs)
