"""Last.fm went Pro-only on 2026-12-01: the musicmeta facade and its free sources.

No network: Last.fm is faked at the httpx level (a real 403 Response) or at
`lastfm._get`; Deezer and MusicBrainz by monkeypatching the wrappers.
"""
import asyncio
import json
import logging
import time

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.services import cooccur, lastfm, musicmeta, radio, search_providers, tagvec
from app.services import settings as app_settings


def run(coro):
    return asyncio.run(coro)


# ── Fixtures ────────────────────────────────────────────────────────────────

# A mined-playlist cache in cooccur's own format. "richard" is a noise query
# (a tokenised name), "kizomba" / "brazilian zouk" are scene terms.
def _cooccur_cache():
    now = time.time()
    return {
        "q:brazilian zouk:6": {"ts": now, "playlists": [
            {"id": "p1", "name": "Brazilian Zouk", "n": 5},
            {"id": "p2", "name": "Zouk Flow", "n": 5}]},
        "q:kizomba:6": {"ts": now, "playlists": [{"id": "p3", "name": "Kizomba", "n": 5}]},
        "q:richard:6": {"ts": now, "playlists": [{"id": "p1", "name": "x", "n": 5}]},
        "p:p1": {"ts": now, "tracks": [
            {"name": "Gypsy", "artist": "Kaysha", "album": "A1", "image": "g.jpg", "type": "track"},
            {"name": "Zouk One", "artist": "Kaleida", "album": "Z", "image": "z1.jpg", "type": "track"},
            {"name": "Zouk Two", "artist": "Mahia Beldo", "album": "Z", "image": "z2.jpg", "type": "track"},
        ]},
        "p:p2": {"ts": now, "tracks": [
            {"name": "Gypsy (Radio Edit)", "artist": "Kaysha", "album": "A1", "image": "g.jpg", "type": "track"},
            {"name": "Zouk One", "artist": "Kaleida", "album": "Z", "image": "z1.jpg", "type": "track"},
        ]},
        "p:p3": {"ts": now, "tracks": [
            {"name": "Semba Song", "artist": "Kaleida", "album": "K", "image": "k.jpg", "type": "track"},
            {"name": "Gypsy", "artist": "Kaysha", "album": "A1", "image": "g.jpg", "type": "track"},
        ]},
    }


@pytest.fixture(autouse=True)
def _isolate(monkeypatch, tmp_path):
    monkeypatch.setattr(musicmeta, "CACHE_FILE", tmp_path / "musicmeta.json")
    monkeypatch.setattr(musicmeta, "DATA_DIR", tmp_path)
    monkeypatch.setattr(musicmeta, "_locked_until", 0.0)
    monkeypatch.setattr(musicmeta, "_mcache", {})
    monkeypatch.setattr(musicmeta, "_mloaded", True)
    monkeypatch.setattr(musicmeta, "_mdirty", 0)
    monkeypatch.setattr(musicmeta, "_related", {})
    monkeypatch.setattr(musicmeta, "_top", {})
    monkeypatch.setattr(musicmeta, "_queue", __import__("collections").deque())
    monkeypatch.setattr(musicmeta, "_queued", set())
    monkeypatch.setattr(musicmeta, "_retry_after", {})
    monkeypatch.setattr(musicmeta, "_worker", None)
    monkeypatch.setattr(musicmeta, "_idx", None)
    monkeypatch.setattr(musicmeta, "_idx_task", None)
    monkeypatch.setattr(musicmeta, "_tagcache_vocab", ((), frozenset()))
    monkeypatch.setattr(musicmeta, "MB_INTERVAL", 0.0)
    monkeypatch.setattr(musicmeta, "DEEZER_JOB_INTERVAL", 0.0)
    monkeypatch.setattr(cooccur, "_cache", _cooccur_cache())
    monkeypatch.setattr(cooccur, "_gen", cooccur._gen + 1)
    monkeypatch.setattr(cooccur, "CACHE_FILE", tmp_path / "cooccur.json")
    monkeypatch.setattr(cooccur, "DATA_DIR", tmp_path)
    monkeypatch.setattr(tagvec, "_cache", {})
    monkeypatch.setattr(tagvec, "_loaded", True)
    monkeypatch.setattr(tagvec, "_dirty", 0)
    monkeypatch.setattr(tagvec, "CACHE_FILE", tmp_path / "tag_vectors.json")
    monkeypatch.setattr(tagvec, "DATA_DIR", tmp_path)
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "")
    lastfm._cache.clear()
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "")
    yield


@pytest.fixture
def no_deezer(monkeypatch):
    """Every Deezer wrapper fails loudly; a test that expects no Deezer call
    on the request path gets an error instead of a silent network request."""
    calls = []

    def boom(name):
        async def f(*a, **k):
            calls.append(name)
            raise AssertionError(f"unexpected Deezer call {name}")
        return f
    for name in ("deezer_search", "deezer_related_artists", "_deezer_artist_by_name",
                 "_deezer_artist_top_cached", "deezer_get_playlist_tracks"):
        monkeypatch.setattr(search_providers, name, boom(name))
    return calls


@pytest.fixture
def fake_deezer(monkeypatch):
    calls = []
    artists = {"kaysha": {"id": "11", "name": "Kaysha"}, "vescan": {"id": "22", "name": "Vescan"},
               "kaleida": {"id": "33", "name": "Kaleida"}}
    related = {"11": [{"id": "91", "name": "Rel One", "image": "r1.jpg"},
                      {"id": "92", "name": "Rel Two", "image": "r2.jpg"}],
               "22": [{"id": "93", "name": "Rel Vescan", "image": ""}],
               "33": [{"id": "94", "name": "Rel Kaleida", "image": ""}]}
    tops = {"91": [{"id": "t91", "name": "Rel One Hit", "artist": "Rel One", "image": "h.jpg",
                    "type": "track"}],
            "92": [{"id": "t92", "name": "Rel Two Hit", "artist": "Rel Two", "image": "h2.jpg",
                    "type": "track"}],
            "94": [{"id": "t94", "name": "Related Only Song", "artist": "Rel Kaleida",
                    "image": "h4.jpg", "type": "track"}],
            "11": [{"id": "t11", "name": "Gypsy", "artist": "Kaysha", "image": "g.jpg",
                    "type": "track"}]}

    async def by_name(q):
        calls.append(("by_name", q))
        return artists.get(q.strip().lower())

    async def rel(aid):
        calls.append(("related", aid))
        return [{**r, "artist": r["name"], "type": "artist"} for r in related.get(aid, [])]

    async def top(aid):
        calls.append(("top", aid))
        return tops.get(aid, [])

    monkeypatch.setattr(search_providers, "_deezer_artist_by_name", by_name)
    monkeypatch.setattr(search_providers, "deezer_related_artists", rel)
    monkeypatch.setattr(search_providers, "_deezer_artist_top_cached", top)
    return calls


# ── Last.fm lock ────────────────────────────────────────────────────────────

class _FakeLastfmClient:
    """httpx.AsyncClient stand-in answering Last.fm the way it does since 12-01."""
    mode = "403"
    calls = 0
    concurrent = False

    def __init__(self, *a, **kw):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, url, params=None, **kw):
        req = httpx.Request("GET", url, params=params)
        if "audioscrobbler" not in url:  # MusicBrainz from the worker: offline
            raise httpx.ConnectError("offline", request=req)
        type(self).calls += 1
        if self.concurrent:
            # A real request yields to the loop: concurrent callers all reach
            # Last.fm before the first answer locks it.
            await asyncio.sleep(0)
        if self.mode == "timeout":
            raise httpx.ReadTimeout("timed out", request=req)
        if self.mode == "error33":
            return httpx.Response(200, request=req, json={
                "error": 33, "message": "Pro Required - The owner of this API key must "
                                       "have an active Pro subscription"})
        return httpx.Response(403, request=req, json={
            "message": "Pro Required - The owner of this API key must have an active Pro "
                       "subscription", "error": 33})


@pytest.fixture
def lastfm_http(monkeypatch):
    _FakeLastfmClient.calls = 0
    _FakeLastfmClient.mode = "403"
    _FakeLastfmClient.concurrent = False
    monkeypatch.setattr(httpx, "AsyncClient", _FakeLastfmClient)
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "secretkey123")
    return _FakeLastfmClient


def test_http_403_locks_lastfm_and_logs_one_warning(lastfm_http, caplog):
    caplog.set_level(logging.WARNING, logger="musicseeker")
    run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    assert lastfm_http.calls == 1
    assert not musicmeta.lastfm_usable()
    for _ in range(3):
        run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
        run(musicmeta.get_artist_top_tags("Kaysha"))
    assert lastfm_http.calls == 1, "a locked Last.fm must not be called again"
    warnings = [r for r in caplog.records if "Last.fm" in r.getMessage()
                and r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "secretkey123" not in caplog.text


def test_error_33_in_the_body_locks_too(lastfm_http):
    lastfm_http.mode = "error33"
    run(musicmeta.get_artist_top_tags("Kaysha"))
    assert not musicmeta.lastfm_usable()


def test_a_timeout_does_not_lock(lastfm_http):
    lastfm_http.mode = "timeout"
    run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    assert musicmeta.lastfm_usable()
    assert lastfm_http.calls == 2


def test_the_lock_expires_after_24h(lastfm_http, monkeypatch):
    run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    assert not musicmeta.lastfm_usable()
    monkeypatch.setattr(musicmeta, "_locked_until", time.time() - 1)
    assert musicmeta.lastfm_usable()


def test_lastfm_answer_is_used_when_it_works(monkeypatch):
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "k")

    async def fake_get(method, params=None):
        assert method == "track.getSimilar"
        return {"similartracks": {"track": [
            {"name": "X", "artist": {"name": "Y"}, "image": [], "match": "0.7"}]}}
    monkeypatch.setattr(lastfm, "_get", fake_get)
    rows = run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    assert rows == [{"name": "X", "artist": "Y", "image": "", "type": "track", "match": 0.7}]


def test_lastfm_tag_failure_is_visible_to_the_facade(monkeypatch):
    """lastfm.get_*_top_tags used to swallow every error into []."""
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "k")

    async def fail(method, params=None):
        raise httpx.ReadTimeout("t")
    monkeypatch.setattr(lastfm, "_get", fail)
    with pytest.raises(httpx.ReadTimeout):
        run(lastfm.get_artist_top_tags("A", strict=True))
    assert run(lastfm.get_artist_top_tags("A")) == []  # old contract kept
    res = run(musicmeta.lookup_track_tags("Gypsy", "Kaysha"))
    assert res["complete"] is False  # transient Last.fm failure: not final


# ── Names ───────────────────────────────────────────────────────────────────

def test_joined_names_split_on_the_apps_bullet():
    assert musicmeta.split_artists("Vescan • Mahia Beldo") == ["Vescan", "Mahia Beldo"]
    assert musicmeta.split_artists("Major Lazer • Jake Gosling • Mr Eazi • RAYE") == [
        "Major Lazer", "Jake Gosling", "Mr Eazi", "RAYE"]
    assert musicmeta.split_artists("A feat. B") == ["A", "B"]
    assert musicmeta.split_artists("A Ft. B") == ["A", "B"]
    assert musicmeta.split_artists("A x B") == ["A", "B"]
    assert musicmeta.split_artists("A & B, C") == ["A", "B", "C"]
    assert musicmeta.primary_artist("Vescan • Mahia Beldo") == "Vescan"
    # A real name with a comma is tried whole first; an app join never is.
    assert musicmeta._artist_candidates("Earth, Wind & Fire")[0] == "Earth, Wind & Fire"
    assert musicmeta._artist_candidates("Vescan • Mahia Beldo") == ["Vescan", "Mahia Beldo"]


def test_similar_artists_of_a_joined_credit_use_the_primary_artist(fake_deezer):
    rows = run(musicmeta.get_similar_artists("Vescan • Mahia Beldo", 5))
    assert [r["name"] for r in rows] == ["Rel Vescan"]
    assert ("by_name", "Vescan • Mahia Beldo") not in fake_deezer
    assert ("by_name", "Vescan") in fake_deezer


# ── Facade fallbacks and shapes ─────────────────────────────────────────────

def test_similar_artists_from_deezer_with_synthesized_match(fake_deezer):
    rows = run(musicmeta.get_similar_artists("Kaysha", 20))
    assert [r["name"] for r in rows] == ["Rel One", "Rel Two"]
    assert rows[0]["match"] == 1.0 and 0.2 <= rows[1]["match"] < 1.0
    assert set(rows[0]) >= {"name", "artist", "image", "type", "match"}
    assert rows[0]["type"] == "artist"
    n = len(fake_deezer)
    run(musicmeta.get_similar_artists("Kaysha", 20))
    assert len(fake_deezer) == n, "related artists are cached"


def test_artist_top_tracks_from_deezer(fake_deezer):
    rows = run(musicmeta.get_artist_top_tracks("Kaysha", 3))
    assert rows[0]["name"] == "Gypsy" and rows[0]["type"] == "track"
    rows = run(musicmeta.get_artist_top_tracks("Rel One", 3, artist_id="91"))
    assert rows[0]["name"] == "Rel One Hit"
    assert ("by_name", "Rel One") not in fake_deezer


def test_cache_only_calls_never_touch_deezer_and_queue_a_fill(no_deezer, fake_deezer):
    # fake_deezer replaced no_deezer's traps: count its calls instead.
    async def go():
        rows = await musicmeta.get_similar_artists("Kaysha", 6, allow_network=False)
        assert rows == [] and fake_deezer == []
        assert musicmeta.pending() == 1
        await musicmeta._worker
        return await musicmeta.get_similar_artists("Kaysha", 6, allow_network=False)
    rows = run(go())
    assert [r["name"] for r in rows] == ["Rel One", "Rel Two"]


def test_similar_tracks_from_shared_mined_playlists(no_deezer):
    rows = run(musicmeta.get_similar_tracks("Gypsy", "Kaysha", 10))
    names = [r["name"] for r in rows]
    # Gypsy sits in p1, p2 (as "Gypsy (Radio Edit)") and p3.
    assert names[0] == "Zouk One"  # shares p1 and p2
    assert set(names) == {"Zouk One", "Zouk Two", "Semba Song"}
    assert all(0 < r["match"] <= 1 for r in rows)
    assert rows[0]["match"] > rows[-1]["match"]
    assert set(rows[0]) >= {"name", "artist", "image", "type", "match"}
    assert run(musicmeta.get_similar_tracks("Unknown", "Nobody")) == []


def test_track_tags_merge_scene_mb_and_deezer_on_a_0_100_scale(no_deezer):
    musicmeta._mput("mb:kaysha", [["kizomba", 100], ["zouk", 40]])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [["dance", 20]])
    res = run(musicmeta.lookup_track_tags("Gypsy", "Kaysha", 10))
    tags = {t["name"]: t["count"] for t in res["tags"]}
    assert tags["brazilian zouk"] == 100  # 2 playlists
    assert tags["kizomba"] == 60  # scene 50 vs MusicBrainz 100 x 0.6: max kept
    assert tags["dance"] == 20
    assert all(0 < c <= 100 for c in tags.values())
    assert res["complete"] is True
    assert res["src"] == "deezer+mb+scene"
    assert run(musicmeta.get_track_top_tags("Gypsy", "Kaysha", 2)) == res["tags"][:2]


def test_scene_tags_keep_only_known_terms():
    tags = [t["name"] for t in musicmeta.scene_tags_for_track("Gypsy", "Kaysha")]
    assert "brazilian zouk" in tags and "kizomba" in tags
    assert "richard" not in tags
    # A term already in the tag cache counts as known.
    tagvec._cache["x\x1fy"] = {"t": [["richard", 50]], "src": "track", "ts": 1}
    tags = [t["name"] for t in musicmeta.scene_tags_for_track("Gypsy", "Kaysha")]
    assert "richard" in tags


def test_artist_tags_from_the_scene_without_any_network(no_deezer):
    tags = [t["name"] for t in run(musicmeta.get_artist_top_tags("Kaleida", 5))]
    assert set(tags) == {"brazilian zouk", "kizomba"}


def test_tag_tracks_albums_artists_from_mined_playlists(no_deezer):
    rows = run(musicmeta.get_tag_tracks("Brazilian Zouk", 2, 1, allow_network=False))
    assert [r["name"] for r in rows] == ["Gypsy", "Zouk One"]
    assert set(rows[0]) >= {"name", "artist", "image", "type", "url"}
    page2 = run(musicmeta.get_tag_tracks("brazilian zouk", 2, 2, allow_network=False))
    assert [r["name"] for r in page2] == ["Zouk Two"]  # the radio edit folds into Gypsy
    albums = run(musicmeta.get_tag_albums("brazilian zouk", 10, 1, allow_network=False))
    assert albums[0] == {"name": "A1", "artist": "Kaysha", "image": "g.jpg",
                         "type": "album", "url": ""}
    artists = run(musicmeta.get_tag_artists("brazilian zouk", 10, 1, allow_network=False))
    assert [a["name"] for a in artists][:2] == ["Kaysha", "Kaleida"]
    assert artists[0]["type"] == "artist"


def test_tag_tracks_mine_deezer_for_an_unmined_tag(monkeypatch):
    async def search(q, kind="track", limit=20, offset=0):
        assert (q, kind) == ("semba", "playlist")
        return [{"id": "s1", "name": "Semba", "total_tracks": 10}]

    async def pl(pid):
        return {"tracks": [{"name": "S1", "artist": "A"}, {"name": "S2", "artist": "B"}]}
    monkeypatch.setattr(search_providers, "deezer_search", search)
    monkeypatch.setattr(search_providers, "deezer_get_playlist_tracks", pl)
    rows = run(musicmeta.get_tag_tracks("semba", 20, 1))
    assert [r["name"] for r in rows] == ["S1", "S2"]
    assert "q:semba:6" in cooccur._cache


def test_top_tags_from_the_users_world(monkeypatch, no_deezer):
    tagvec._cache.update({
        "a\x1fb": {"t": [["pop", 50], ["kizomba", 20]], "src": "track", "ts": 1},
        "c\x1fd": {"t": [["pop", 50]], "src": "track", "ts": 1},
    })
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "Semba, zouk")
    tags = run(musicmeta.get_top_tags(50))
    names = [t["name"] for t in tags]
    assert {"pop", "kizomba", "brazilian zouk", "semba", "zouk"} <= set(names)
    assert "richard" not in names
    counts = {t["name"]: t["count"] for t in tags}
    assert counts["pop"] == 2
    assert counts["brazilian zouk"] == 3  # distinct mined tracks under the query
    assert names == sorted(names, key=lambda n: -counts[n])
    # Configured genres survive a tight limit.
    names = [t["name"] for t in run(musicmeta.get_top_tags(2))]
    assert set(names) == {"semba", "zouk"}


def test_the_cloud_folds_spellings_and_drops_non_genres(monkeypatch, no_deezer):
    def tracks(n, *tags):
        for i in range(n):
            tagvec._cache[f"{tags[0]}{i}\x1fx"] = {"t": [[t, 50] for t in tags], "src": "track", "ts": 1}
    tracks(5, "hip-hop", "american", "singer-songwriter", "female vocalists")
    tracks(3, "hip hop", "rnb", "electronic")
    tracks(2, "r&b", "electronica", "yandex music", "all")
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "")
    tags = {t["name"]: t["count"] for t in run(musicmeta.get_top_tags(200))}
    assert tags["hip-hop"] == 5 and "hip hop" not in tags
    assert tags["rnb"] == 3 and "r&b" not in tags
    assert {"electronic", "electronica"} <= set(tags), "two genres, not two spellings"
    assert not {"american", "singer-songwriter", "female vocalists", "yandex music", "all"} & set(tags)
    assert all(musicmeta.tag_may_mine(n) for n in tags), "every tile opens"
    assert musicmeta.tag_may_mine("american"), "only the cloud leaves it out"
    # What the user configured is always there, as typed, even a stop word.
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "hip hop, Cuban")
    tags = {t["name"]: t["count"] for t in run(musicmeta.get_top_tags(200))}
    assert "cuban" in tags and "hip hop" in tags and "hip-hop" not in tags


# ── MusicBrainz ─────────────────────────────────────────────────────────────

def test_musicbrainz_rejects_a_short_name_matched_to_the_wrong_artist():
    # Shapes of real search answers: the fuzzy hit for "Well" is another band.
    data = {"artists": [
        {"name": "Well Wisher", "score": 100, "tags": [{"name": "metalcore", "count": 3}]},
        {"name": "Wells", "score": 90, "tags": [{"name": "metal", "count": 1}]}]}
    assert musicmeta._mb_pick_tags("Well", data) == []
    # Exact name but not score 100.
    data = {"artists": [{"name": "Spike", "score": 87, "tags": [{"name": "jazz", "count": 2}]}]}
    assert musicmeta._mb_pick_tags("Spike", data) == []
    # Two exact matches: ambiguous, nothing.
    data = {"artists": [
        {"name": "Spike", "score": 100, "tags": [{"name": "jazz", "count": 2}]},
        {"name": "Spike", "score": 100, "tags": [{"name": "rap", "count": 2}]}]}
    assert musicmeta._mb_pick_tags("Spike", data) == []


def test_musicbrainz_accepts_one_exact_match_and_scales_counts():
    data = {"artists": [
        {"name": "Kaysha", "score": 100, "tags": [
            {"name": "Kizomba", "count": 4}, {"name": "zouk", "count": 2},
            {"name": "bad", "count": -1}],
         "genres": [{"name": "zouk", "count": 3}]},
        {"name": "Kaysha Band", "score": 80, "tags": [{"name": "rock", "count": 9}]}]}
    assert musicmeta._mb_pick_tags("kaysha", data) == [["kizomba", 100], ["zouk", 75]]


def test_the_request_path_never_waits_on_musicbrainz(monkeypatch):
    started = []
    release = None

    async def slow_mb(name):
        started.append(name)
        await release.wait()
        return [["zouk", 100]]
    monkeypatch.setattr(musicmeta, "_mb_fetch", slow_mb)

    async def go():
        nonlocal release
        release = asyncio.Event()
        t0 = time.monotonic()
        res = await musicmeta.lookup_artist_tags("Kaysha")
        elapsed = time.monotonic() - t0
        assert res["complete"] is False  # queued, not awaited
        assert elapsed < 0.5
        await asyncio.sleep(0)  # the worker starts and blocks on MusicBrainz
        assert started == ["Kaysha"]
        res2 = await asyncio.wait_for(musicmeta.lookup_artist_tags("Kaysha"), 0.5)
        assert res2["complete"] is False
        assert musicmeta.pending() == 0 and len(musicmeta._queued) == 1  # not queued twice
        release.set()
        await musicmeta._worker
        return await musicmeta.lookup_artist_tags("Kaysha")
    res = run(go())
    assert res["complete"] is True
    assert {t["name"] for t in res["tags"]} >= {"zouk"}


def test_musicbrainz_calls_are_one_at_a_time_and_paced(monkeypatch):
    monkeypatch.setattr(musicmeta, "MB_INTERVAL", 0.05)
    in_flight = 0
    peak = 0
    stamps = []

    class Client:
        def __init__(self, *a, **kw):
            self.headers = kw.get("headers") or {}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def get(self, url, params=None):
            nonlocal in_flight, peak
            assert url.startswith("https://musicbrainz.org/ws/2/artist")
            ua = self.headers.get("User-Agent", "")
            assert ua == "MusicSeeker/1.0 (self-hosted music app)"
            in_flight += 1
            peak = max(peak, in_flight)
            stamps.append(time.monotonic())
            await asyncio.sleep(0.01)
            in_flight -= 1
            return httpx.Response(200, request=httpx.Request("GET", url), json={"artists": []})
    monkeypatch.setattr(httpx, "AsyncClient", Client)

    async def go():
        for a in ("A1", "A2", "A3"):
            await musicmeta.lookup_artist_tags(a)
        await musicmeta._worker
    run(go())
    assert peak == 1 and len(stamps) == 3
    assert all(b - a >= 0.045 for a, b in zip(stamps, stamps[1:]))


def test_musicbrainz_cache_is_persistent_with_a_negative_ttl(monkeypatch, tmp_path):
    answers = {"Kaysha": [["kizomba", 100]], "Nobody": []}

    async def fake_mb(name):
        return answers[name]
    monkeypatch.setattr(musicmeta, "_mb_fetch", fake_mb)

    async def go():
        await musicmeta.lookup_artist_tags("Kaysha")
        await musicmeta.lookup_artist_tags("Nobody")
        await musicmeta._worker
    run(go())
    on_disk = json.loads((tmp_path / "musicmeta.json").read_text())
    assert on_disk["mb:kaysha"]["t"] == [["kizomba", 100]]
    assert on_disk["mb:nobody"]["t"] == []  # a negative answer is cached too

    # A fresh process reads it back.
    monkeypatch.setattr(musicmeta, "_mcache", {})
    monkeypatch.setattr(musicmeta, "_mloaded", False)
    assert musicmeta._mget("mb:kaysha")["t"] == [["kizomba", 100]]
    assert musicmeta._mget("mb:nobody") is not None
    # Negative entries expire after 30 days, positive ones do not.
    old = time.time() - 31 * 24 * 3600
    musicmeta._mcache["mb:nobody"]["ts"] = old
    musicmeta._mcache["mb:kaysha"]["ts"] = old
    assert musicmeta._mget("mb:nobody") is None
    assert musicmeta._mget("mb:kaysha") is not None


def test_a_failed_musicbrainz_lookup_is_not_cached(monkeypatch):
    async def down(name):
        raise httpx.ConnectError("down")
    monkeypatch.setattr(musicmeta, "_mb_fetch", down)

    async def go():
        await musicmeta.lookup_artist_tags("Kaysha")
        await musicmeta._worker
        return await musicmeta.lookup_artist_tags("Kaysha")
    res = run(go())
    assert "mb:kaysha" not in musicmeta._mcache
    assert res["complete"] is False
    assert musicmeta.pending() == 0  # held back for RETRY_AFTER, not re-queued hot


# ── tagvec ──────────────────────────────────────────────────────────────────

def _key(name, artist):
    return radio._norm_key({"name": name, "artist": artist})


def test_tagvec_prefetch_works_without_a_lastfm_key():
    musicmeta._mput("mb:kaysha", [])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [])
    stats = run(tagvec.prefetch([(_key("Gypsy", "Kaysha"), "Gypsy", "Kaysha")]))
    assert stats["fetched"] == 1
    entry = tagvec._cache[tagvec.cache_key(_key("Gypsy", "Kaysha"))]
    assert entry["src"] == "scene" and entry["v"] == 2
    assert dict(entry["t"])["brazilian zouk"] == 100
    assert tagvec.vector(_key("Gypsy", "Kaysha"))


def test_tagvec_does_not_cache_a_failed_or_pending_lookup(monkeypatch):
    # Last.fm key set, Last.fm times out: nothing is cached as "none".
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "k")

    async def fail(method, params=None):
        raise httpx.ReadTimeout("t")
    monkeypatch.setattr(lastfm, "_get", fail)
    k = _key("Nothing", "Nobody")
    run(tagvec.prefetch([(k, "Nothing", "Nobody")]))
    assert tagvec.cache_key(k) not in tagvec._cache
    # Free sources pending (MusicBrainz not answered yet): not cached either.
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "")
    run(tagvec.prefetch([(k, "Nothing", "Nobody")]))
    assert tagvec.cache_key(k) not in tagvec._cache
    # Every source answered, none had tags: that IS cached as "none".
    musicmeta._mput("mb:nobody", [])
    musicmeta._mput("dzg:nothing\x1fnobody", [])
    run(tagvec.prefetch([(k, "Nothing", "Nobody")]))
    assert tagvec._cache[tagvec.cache_key(k)]["src"] == "none"


def test_tagvec_drops_outage_nones_once(monkeypatch, tmp_path, caplog):
    dec2 = 1796083200.0 + 86400
    nov = 1796083200.0 - 86400
    data = {
        "a": {"t": [], "src": "none", "ts": dec2},             # outage: dropped
        "b": {"t": [], "src": "none", "ts": nov},              # before: kept
        "c": {"t": [["zouk", 100]], "src": "track", "ts": dec2},  # tags: kept
        "d": {"t": [], "src": "none", "ts": dec2, "v": 2},     # new code: kept
    }
    (tmp_path / "tag_vectors.json").write_text(json.dumps(data))
    monkeypatch.setattr(tagvec, "_loaded", False)
    caplog.set_level(logging.WARNING)
    tagvec._load()
    assert set(tagvec._cache) == {"b", "c", "d"}
    assert "dropped 1" in caplog.text
    assert set(json.loads((tmp_path / "tag_vectors.json").read_text())) == {"b", "c", "d"}
    # Idempotent: a second load drops nothing.
    monkeypatch.setattr(tagvec, "_loaded", False)
    monkeypatch.setattr(tagvec, "_cache", {})
    tagvec._load()
    assert set(tagvec._cache) == {"b", "c", "d"}


# ── Discover endpoints ──────────────────────────────────────────────────────

def _discover_client():
    from app.dependencies import bind_navidrome_creds
    from app.routers import discover
    from app.services import auth
    app = FastAPI()
    app.include_router(discover.router)
    app.dependency_overrides[auth.get_current_user] = lambda: {"username": "t"}

    async def _no_bind():
        return {"username": "t"}
    app.dependency_overrides[bind_navidrome_creds] = _no_bind
    return TestClient(app)


@pytest.fixture
def no_art(monkeypatch):
    async def nothing(items):
        return None
    monkeypatch.setattr(search_providers, "fill_missing_art", nothing)


def test_discover_works_without_a_lastfm_key(no_art, no_deezer):
    c = _discover_client()
    r = c.get("/api/discover/tags")
    assert r.status_code == 200
    assert "brazilian zouk" in [t["name"] for t in r.json()["tags"]]
    cooccur._cache["q:kizomba:6"]["ts"] = time.time()
    # Mined and fresh: no Deezer call needed even with the network allowed.
    r = c.get("/api/discover/tag/kizomba?type=track")
    assert r.status_code == 200
    assert [x["name"] for x in r.json()["results"]] == ["Semba Song", "Gypsy"]
    r = c.get("/api/discover/tag/kizomba?type=artist")
    assert r.status_code == 200 and r.json()["results"][0]["type"] == "artist"


def test_discover_with_a_locked_lastfm_falls_back(no_art, no_deezer, lastfm_http):
    c = _discover_client()
    r = c.get("/api/discover/tag/brazilian zouk?type=album")
    assert r.status_code == 200
    assert r.json()["results"][0]["name"] == "A1"
    assert lastfm_http.calls == 1


def test_a_novelty_filtered_page_still_says_whether_more_follow(no_art, monkeypatch):
    pages = {1: 20, 2: 20, 3: 7}

    async def tag_tracks(tag, limit, page):
        return [{"name": f"T{page}-{i}", "artist": "A", "type": "track"} for i in range(pages.get(page, 0))]

    async def owned(items):
        return [it["name"] == "T2-4" for it in items]
    monkeypatch.setattr(musicmeta, "get_tag_tracks", tag_tracks)
    from app.services import library
    monkeypatch.setattr(library, "check_items", owned)
    c = _discover_client()

    def get(page, novelty):
        r = c.get(f"/api/discover/tag/zouk?type=track&limit=20&page={page}&novelty={novelty}").json()
        return len(r["results"]), r["has_more"]
    assert get(1, "library") == (0, True)
    assert get(2, "library") == (1, True)
    assert get(2, "new") == (19, True)
    assert get(3, "new") == (7, False)
    assert get(4, "") == (0, False)


def test_discover_never_500s_when_every_source_fails(no_art, monkeypatch, lastfm_http):
    async def boom(*a, **k):
        raise RuntimeError("Quota limit exceeded")
    monkeypatch.setattr(search_providers, "deezer_search", boom)
    monkeypatch.setattr(search_providers, "deezer_get_playlist_tracks", boom)
    monkeypatch.setattr(cooccur, "_QUOTA_BACKOFF", 0)
    c = _discover_client()
    for t in ("track", "album", "artist"):
        r = c.get(f"/api/discover/tag/nothing-mined?type={t}")
        assert r.status_code == 200, r.text
        assert r.json()["results"] == []

    def broken(*a, **k):
        raise RuntimeError("index broken")
    monkeypatch.setattr(musicmeta, "_index", broken)
    r = c.get("/api/discover/tags")
    assert r.status_code == 200 and r.json()["tags"] == []

    async def broken_rows(*a, **k):
        raise RuntimeError("cache broken")
    monkeypatch.setattr(musicmeta, "_tag_rows", broken_rows)
    for t in ("track", "album", "artist"):
        r = c.get(f"/api/discover/tag/kizomba?type={t}")
        assert r.status_code == 200 and r.json()["results"] == []


# ── Recommendations without Last.fm ─────────────────────────────────────────

PLAYLIST = [
    {"name": "Gypsy", "artist": "Kaysha"},
    {"name": "Zouk One", "artist": "Kaleida"},
    {"name": "Zouk Two", "artist": "Mahia Beldo"},
    {"name": "Other", "artist": "Kaleida"},
]


@pytest.fixture
def reco_env(monkeypatch, fake_deezer):
    radio._profile_cache.clear()
    radio._profile_locks.clear()

    async def no_taste(user):
        return None
    monkeypatch.setattr(radio, "_build_taste_profile", no_taste)

    async def deezer_radio(artist_id, artist_name, limit):
        return [{"id": "dr1", "name": "Deezer Radio Song", "artist": "Radio Artist",
                 "image": "x.jpg", "type": "track"}]
    monkeypatch.setattr(radio, "_get_deezer_radio", deezer_radio)

    async def no_resolve(*a, **k):
        raise AssertionError("rows with art must not be re-resolved")
    monkeypatch.setattr(search_providers, "resolve", no_resolve)
    monkeypatch.setattr(radio.library, "NAVIDROME_PASSWORD", "")
    spy = {"tag": [], "similar_artists": [], "mine": []}
    orig_tag = musicmeta.get_tag_tracks
    orig_sim = musicmeta.get_similar_artists

    async def tag_spy(tag, limit=20, page=1, **kw):
        rows = await orig_tag(tag, limit, page, **kw)
        spy["tag"].append((tag, kw, len(rows)))
        return rows

    async def sim_spy(artist, limit=20, **kw):
        rows = await orig_sim(artist, limit, **kw)
        spy["similar_artists"].append((artist, limit, kw, len(rows)))
        return rows
    monkeypatch.setattr(musicmeta, "get_tag_tracks", tag_spy)
    monkeypatch.setattr(musicmeta, "get_similar_artists", sim_spy)
    orig_mine = cooccur.mine

    async def mine_spy(anchors, *a, **kw):
        spy["mine"].append(list(anchors))
        return await orig_mine(anchors, *a, **kw)
    monkeypatch.setattr(cooccur, "mine", mine_spy)
    monkeypatch.setattr(cooccur, "warm_in_background", lambda *a, **k: None)
    return spy


@pytest.mark.parametrize("flags", [(False, False), (True, True)],
                         ids=["flags-off", "prod-flags-on"])
def test_recommendation_arms_c_and_d_produce_candidates_without_lastfm(
        reco_env, monkeypatch, lastfm_http, flags):
    """Production runs RECO_TAG_VECTORS=1 and RECO_COOCCUR=1."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", flags[0])
    monkeypatch.setattr(radio, "COOCCUR_ENABLED", flags[1])

    async def go():
        await radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST)
        # Arm D's Deezer answers were queued, not awaited; let the worker fill them.
        if musicmeta._worker is not None:
            await musicmeta._worker
        radio._profile_cache.clear()
        return await radio.get_playlist_recommendations(PLAYLIST, "combined", 20,
                                                        exclude=PLAYLIST)
    recs = run(go())
    names = {r["name"] for r in recs}
    # Arm C: per-tag tracks for the profile's (scene) tags, from mined playlists.
    assert any(n > 0 and kw == {"allow_network": False} for _t, kw, n in reco_env["tag"])
    assert "Semba Song" in names or "Zouk Two" in names or flags[1]
    # Arm D: similar artists of the top artist (limit 6), cache-only, non-empty.
    assert any(lim == 6 and kw == {"allow_network": False} and n > 0
               for _a, lim, kw, n in reco_env["similar_artists"])
    assert "Related Only Song" in names
    # Last.fm was asked once, locked, and never again.
    assert lastfm_http.calls == 1


def test_cooccur_arm_gets_anchors_from_free_profile_tags(reco_env, monkeypatch, lastfm_http):
    """No discovery_genres, Last.fm locked: the profile's tags (scene tags now)
    must still anchor the co-occurrence arm."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", True)
    monkeypatch.setattr(radio, "COOCCUR_ENABLED", True)
    assert cooccur.configured_genres() == []
    profile = run(radio._build_profile(PLAYLIST))
    assert profile["top_tags"], "profile tags come from the free sources"
    run(radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST))
    assert reco_env["mine"] and reco_env["mine"][0]
    assert set(reco_env["mine"][0]) & {"brazilian zouk", "kizomba"}


def test_recommendation_request_path_makes_no_deezer_calls_for_new_arms(
        reco_env, fake_deezer, monkeypatch):
    """The facade arms add no per-request Deezer calls: misses are queued."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", True)
    monkeypatch.setattr(radio, "COOCCUR_ENABLED", True)
    monkeypatch.setattr(musicmeta, "_ensure_worker", lambda: None)
    run(radio.get_playlist_recommendations(PLAYLIST, "combined", 20, exclude=PLAYLIST))
    assert fake_deezer == []
    assert musicmeta.pending() > 0


@pytest.mark.parametrize("tagvec_on", [False, True], ids=["flags-off", "prod-flags-on"])
def test_more_like_this_radio_without_lastfm(reco_env, monkeypatch, lastfm_http, tagvec_on):
    """Seed-track radio: the similar arm comes from shared mined playlists and
    the seed-tags arm from scene tags — no Last.fm, no Deezer per row."""
    monkeypatch.setattr(radio, "TAGVEC_ENABLED", tagvec_on)
    monkeypatch.setattr(radio, "COOCCUR_ENABLED", False)
    recs = run(radio.get_track_radio({"name": "Gypsy", "artist": "Kaysha"}, "combined", 20,
                                     tempo_coherent=False))
    names = [r["name"] for r in recs]
    assert "Zouk One" in names and "Semba Song" in names
    assert "Gypsy" not in names
    assert any(kw == {"allow_network": False} and n > 0 for _t, kw, n in reco_env["tag"])


# ── Round 3 (review fixes) ──────────────────────────────────────────────────

def test_the_lock_lasts_24h(lastfm_http):
    run(musicmeta.get_similar_tracks("Gypsy", "Kaysha"))
    left = musicmeta._locked_until - time.time()
    assert 24 * 3600 - 60 < left <= 24 * 3600


def test_concurrent_403s_log_one_warning(lastfm_http, caplog):
    caplog.set_level(logging.WARNING, logger="musicseeker")
    lastfm_http.concurrent = True

    async def go():
        await asyncio.gather(*[musicmeta.get_similar_tracks("Gypsy", "Kaysha")
                               for _ in range(10)])
    run(go())
    assert lastfm_http.calls == 10, "really concurrent: all ten asked before the lock"
    warnings = [r for r in caplog.records if "Last.fm" in r.getMessage()
                and r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "secretkey123" not in caplog.text


def test_a_lastfm_timeout_is_not_cached_even_when_the_free_sources_answered(monkeypatch):
    """`transient`: the free sources being complete does not make a lookup
    whose Last.fm half timed out final."""
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "k")

    async def fail(method, params=None):
        raise httpx.ReadTimeout("t")
    monkeypatch.setattr(lastfm, "_get", fail)
    musicmeta._mput("mb:kaysha", [["zouk", 100]])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [])
    res = run(musicmeta.lookup_track_tags("Gypsy", "Kaysha"))
    assert res["tags"] and res["complete"] is False
    k = _key("Gypsy", "Kaysha")
    run(tagvec.prefetch([(k, "Gypsy", "Kaysha")]))
    assert tagvec.cache_key(k) not in tagvec._cache
    assert run(musicmeta.lookup_artist_tags("Kaysha"))["complete"] is False


def test_cleanup_keeps_a_tagged_post_cutoff_entry(monkeypatch, tmp_path):
    dec2 = 1796083200.0 + 86400
    data = {"a": {"t": [["zouk", 100]], "ts": dec2},              # tags, no src: kept
            "b": {"t": [], "src": "none", "ts": dec2}}            # outage none: dropped
    (tmp_path / "tag_vectors.json").write_text(json.dumps(data))
    monkeypatch.setattr(tagvec, "_loaded", False)
    tagvec._load()
    assert set(tagvec._cache) == {"a"}
    assert not tagvec._retry_eligible(tagvec._cache["a"])


def test_free_source_tags_are_refreshed_after_30_days(monkeypatch):
    musicmeta._mput("mb:kaysha", [])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [])
    musicmeta._mput("mb:kaleida", [])
    musicmeta._mput("dzg:zouk one\x1fkaleida", [])
    old = time.time() - 31 * 24 * 3600
    gypsy, zouk = _key("Gypsy", "Kaysha"), _key("Zouk One", "Kaleida")
    semba = _key("Semba Song", "Kaleida")
    tagvec._cache.update({
        tagvec.cache_key(gypsy): {"t": [["pop", 100]], "src": "mb", "ts": old, "v": 2},
        tagvec.cache_key(zouk): {"t": [], "src": "none", "ts": time.time(), "v": 2},
        tagvec.cache_key(semba): {"t": [["semba", 100]], "src": "track", "ts": old},
    })
    assert not tagvec._expired({"t": [["x", 1]], "src": "artist", "ts": old, "v": 2}), \
        "Last.fm entries never expire, also those the new code wrote"
    assert not tagvec._expired({"t": [["x", 1]], "src": "track", "ts": old, "v": 2})
    assert tagvec._expired({"t": [], "src": "none", "ts": old, "v": 2})
    stats = run(tagvec.prefetch([(gypsy, "Gypsy", "Kaysha"), (zouk, "Zouk One", "Kaleida"),
                                 (semba, "Semba Song", "Kaleida")]))
    assert stats["fetched"] == 1
    entry = tagvec._cache[tagvec.cache_key(gypsy)]
    assert entry["ts"] > old and dict(entry["t"]).get("brazilian zouk") == 100
    assert tagvec._cache[tagvec.cache_key(semba)]["ts"] == old, "Last.fm entries stay"


def test_concurrent_first_lookups_build_the_index_once(monkeypatch):
    builds = []
    real = musicmeta._build_index

    def counting(items, gen):
        builds.append(gen)
        time.sleep(0.02)
        return real(items, gen)
    monkeypatch.setattr(musicmeta, "_build_index", counting)
    musicmeta._mput("mb:kaysha", [])

    async def go():
        return await asyncio.gather(*[musicmeta.lookup_track_tags("Gypsy", "Kaysha")
                                      for _ in range(20)])
    res = run(go())
    assert len(builds) == 1
    assert all(r["tags"] for r in res)


def test_cooccur_gen_bumps_on_every_fetch(monkeypatch):
    async def search(q, kind="track", limit=20, offset=0):
        return [{"id": "n1", "name": "N", "total_tracks": 10}]

    async def pl(pid):
        return {"tracks": [{"name": "S1", "artist": "A"}]}
    monkeypatch.setattr(search_providers, "deezer_search", search)
    monkeypatch.setattr(search_providers, "deezer_get_playlist_tracks", pl)
    g0 = cooccur._gen
    run(cooccur._search_playlists("semba", 6))
    assert cooccur._gen == g0 + 1
    run(cooccur._playlist_tracks("n1"))
    assert cooccur._gen == g0 + 2
    run(cooccur._playlist_tracks("n1"))  # cached: no change
    assert cooccur._gen == g0 + 2


def _mining_deezer(monkeypatch, rows_per_playlist=3, delay=0.0):
    calls = []

    async def search(q, kind="track", limit=20, offset=0):
        calls.append(("search", q))
        if delay:
            await asyncio.sleep(delay)  # a real request yields to the loop
        return [{"id": f"{q}-pl{i}", "name": q, "total_tracks": 10} for i in range(2)]

    async def pl(pid):
        calls.append(("playlist", pid))
        return {"tracks": [{"name": f"{pid} song {i}", "artist": "A"}
                           for i in range(rows_per_playlist)]}
    monkeypatch.setattr(search_providers, "deezer_search", search)
    monkeypatch.setattr(search_providers, "deezer_get_playlist_tracks", pl)
    return calls


def test_a_long_tag_never_reaches_deezer(no_deezer, no_art):
    long_tag = "zouk " * 13 + "x"
    assert len(long_tag) > musicmeta.TAG_MAX_LEN
    assert run(musicmeta.get_tag_tracks(long_tag, 20, 1)) == []
    assert no_deezer == []
    r = _discover_client().get("/api/discover/tag/" + "a" * 65)
    assert r.status_code == 400
    assert no_deezer == []


def test_an_unknown_tag_answers_from_the_cache_only(no_deezer):
    assert run(musicmeta.get_tag_tracks("qwzx random words", 20, 1)) == []
    assert run(musicmeta.get_tag_tracks("qwzx random words", 20, 1, allow_network=False)) == []
    assert musicmeta.pending() == 0, "nothing queued for the background either"
    run(musicmeta._run_job(("tag", "qwzx random words")))
    assert no_deezer == []
    assert not any(k.startswith("q:qwzx") for k in cooccur._cache)


def test_a_configured_genre_may_be_mined(monkeypatch):
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "Afro House, kompa")
    calls = _mining_deezer(monkeypatch)
    rows = run(musicmeta.get_tag_tracks("afro house", 20, 1))
    assert rows and ("search", "afro house") in calls


def test_tag_pages_keep_a_bounded_number_of_queries(monkeypatch):
    monkeypatch.setattr(musicmeta, "TAG_QUERY_MAX", 2)
    calls = _mining_deezer(monkeypatch)
    anchors = {k: v for k, v in cooccur._cache.items()}
    for tag in ("semba", "lambada", "tarraxinha"):
        assert run(musicmeta.get_tag_tracks(tag, 20, 1))
    assert len(calls) == 9
    keys = set(cooccur._cache)
    assert "q:semba:6" not in keys and "p:semba-pl0" not in keys, "the oldest is evicted"
    assert {"q:lambada:6", "q:tarraxinha:6", "p:tarraxinha-pl1"} <= keys
    assert set(anchors) <= keys, "scene-mining entries are never evicted"
    on_disk = json.loads((musicmeta.DATA_DIR / "cooccur.json").read_text())
    assert "q:semba:6" not in on_disk and "q:tarraxinha:6" in on_disk


def test_tag_pages_keep_a_bounded_number_of_rows(monkeypatch):
    monkeypatch.setattr(musicmeta, "TAG_ROWS_MAX", 10)
    _mining_deezer(monkeypatch, rows_per_playlist=4)
    for tag in ("semba", "lambada"):
        run(musicmeta.get_tag_tracks(tag, 20, 1))
    rows = sum(len(v.get("tracks") or []) for k, v in cooccur._cache.items()
               if k.startswith("p:") and v.get("tag"))
    assert rows <= 10
    assert "q:lambada:6" in cooccur._cache and "q:semba:6" not in cooccur._cache


def test_background_tag_jobs_are_bounded_too(monkeypatch):
    monkeypatch.setattr(musicmeta, "TAG_QUERY_MAX", 1)
    _mining_deezer(monkeypatch)
    for tag in ("semba", "lambada"):
        run(musicmeta._run_job(("tag", tag)))
    assert "q:semba:6" not in cooccur._cache and "q:lambada:6" in cooccur._cache


def test_tag_mining_writes_its_cache_off_the_event_loop(monkeypatch):
    import threading
    on_loop = []
    real = json.dumps

    def spy(obj, *a, **kw):
        if isinstance(obj, dict) and any(str(k).startswith(("q:", "mb:")) for k in obj):
            on_loop.append(threading.current_thread() is threading.main_thread())
        return real(obj, *a, **kw)
    monkeypatch.setattr(json, "dumps", spy)
    _mining_deezer(monkeypatch)
    run(musicmeta.get_tag_tracks("semba", 20, 1))

    async def mb(name):
        return [["zouk", 100]]
    monkeypatch.setattr(musicmeta, "_mb_fetch", mb)

    async def go():
        musicmeta._schedule("mb:x", ("mb", "x"))
        await musicmeta._worker
    run(go())
    assert len(on_loop) >= 2 and not any(on_loop), on_loop


def test_a_crash_mid_write_leaves_the_old_musicmeta_cache(monkeypatch, tmp_path):
    path = tmp_path / "musicmeta.json"
    path.write_text('{"mb:old": {"t": [], "ts": 1}}')
    musicmeta._mput("mb:new", [["zouk", 100]])

    def boom(fd):
        raise OSError("disk gone")
    monkeypatch.setattr(musicmeta.jsonstore.os, "fsync", boom)
    run(musicmeta.flush())
    assert json.loads(path.read_text()) == {"mb:old": {"t": [], "ts": 1}}
    assert sorted(p.name for p in tmp_path.iterdir()) == ["musicmeta.json"]
    assert musicmeta._mdirty


def test_the_background_queue_is_bounded_and_backs_off(monkeypatch):
    monkeypatch.setattr(musicmeta, "QUEUE_MAX", 3)
    monkeypatch.setattr(musicmeta, "_ensure_worker", lambda: None)
    assert all(musicmeta._schedule(f"mb:a{i}", ("mb", f"a{i}")) for i in range(3))
    assert musicmeta._schedule("mb:a9", ("mb", "a9")) is False
    assert musicmeta.pending() == 3
    assert musicmeta._schedule("mb:a0", ("mb", "a0")) is True  # already queued: no dup
    assert musicmeta.pending() == 3
    musicmeta._queue.clear()
    musicmeta._queued.clear()
    musicmeta._retry_after["mb:a1"] = time.monotonic() + 60
    assert musicmeta._schedule("mb:a1", ("mb", "a1")) is False, "backing off"
    musicmeta._retry_after["mb:a1"] = time.monotonic() - 1
    assert musicmeta._schedule("mb:a1", ("mb", "a1")) is True, "retried after RETRY_AFTER"
    assert musicmeta.RETRY_AFTER >= 300


class _QuotaClient:
    """Deezer answering HTTP 200 with a quota error body, then (ok=True) data."""
    ok = False

    def __init__(self, *a, **kw):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, url, params=None, **kw):
        req = httpx.Request("GET", url, params=params)
        if not self.ok:
            return httpx.Response(200, request=req, json={"error": {
                "type": "Exception", "message": "Quota limit exceeded", "code": 4}})
        if url.endswith("/related"):
            return httpx.Response(200, request=req, json={"data": [
                {"id": 91, "name": "Rel One", "picture_big": ""}]})
        return httpx.Response(200, request=req, json={"data": [
            {"id": 5, "title": "Hit", "artist": {"name": "Kaysha", "id": 11},
             "album": {"title": "A", "cover_big": ""}, "duration": 200}]})


def test_a_deezer_quota_error_is_not_cached_as_empty(monkeypatch):
    async def by_name(q):
        return {"id": "11", "name": "Kaysha"}

    async def no_wait():
        return None
    monkeypatch.setattr(search_providers, "_deezer_artist_by_name", by_name)
    monkeypatch.setattr(search_providers, "_deezer_limit", no_wait)
    monkeypatch.setattr(search_providers, "_artist_top_cache", {})
    monkeypatch.setattr(httpx, "AsyncClient", _QuotaClient)
    _QuotaClient.ok = False
    with pytest.raises(RuntimeError):
        run(search_providers.deezer_related_artists("11"))
    with pytest.raises(RuntimeError):
        run(search_providers._deezer_artist_top_cached("11"))
    assert run(musicmeta.get_similar_artists("Kaysha")) == []
    assert run(musicmeta.get_artist_top_tracks("Kaysha")) == []
    assert musicmeta._related == {} and musicmeta._top == {}
    assert search_providers._artist_top_cache == {}
    _QuotaClient.ok = True
    assert [r["name"] for r in run(musicmeta.get_similar_artists("Kaysha"))] == ["Rel One"]
    assert [r["name"] for r in run(musicmeta.get_artist_top_tracks("Kaysha"))] == ["Hit"]


# ── Round 4 ─────────────────────────────────────────────────────────────────

def test_a_tag_refilled_in_place_becomes_minable_and_the_cloud_offers_only_minable_tags(
        monkeypatch, no_art):
    """Reproduced: the known-term memo was keyed by the tag cache's SIZE; a
    30-day refresh rewrites an entry in place, so 'romanian pop' showed in the
    cloud and its page stayed empty."""
    old = time.time() - 31 * 24 * 3600
    gypsy = _key("Gypsy", "Kaysha")
    tagvec._cache[tagvec.cache_key(gypsy)] = {"t": [["pop", 100]], "src": "mb", "ts": old, "v": 2}
    assert not musicmeta.tag_may_mine("romanian pop")     # the memo is built now
    musicmeta._mput("mb:kaysha", [["romanian pop", 100]])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [])
    n = len(tagvec._cache)
    run(tagvec.prefetch([(gypsy, "Gypsy", "Kaysha")]))
    assert len(tagvec._cache) == n, "refilled in place"
    assert "romanian pop" in dict(tagvec._cache[tagvec.cache_key(gypsy)]["t"])
    assert musicmeta.tag_may_mine("romanian pop")
    # The cloud: every tag it offers can be opened, none is too long.
    long_tag = "x" * 70
    tagvec._cache["l\x1fl"] = {"t": [[long_tag, 100]], "src": "mb", "ts": time.time(), "v": 2}
    tagvec._gen += 1
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "afro house, " + "y" * 80)
    tags = _discover_client().get("/api/discover/tags?limit=200").json()["tags"]
    names = [t["name"] for t in tags]
    assert "romanian pop" in names and "afro house" in names
    assert names and all(musicmeta.tag_may_mine(n) and len(n) <= musicmeta.TAG_MAX_LEN
                         for n in names), names


def test_discover_presets_in_the_js_are_known_terms():
    import pathlib
    import re
    js = (pathlib.Path(__file__).resolve().parent.parent / "static/js/discover.js").read_text()
    m = re.search(r"const ZOUK_PRESETS\s*=\s*\[([^\]]*)\]", js)
    assert m, "ZOUK_PRESETS not found in discover.js"
    presets = re.findall(r"'([^']*)'|\"([^\"]*)\"", m.group(1))
    presets = [a or b for a, b in presets]
    assert presets
    known = musicmeta._known_terms()
    assert [p for p in presets if musicmeta._norm(p) not in known] == []
    assert set(map(musicmeta._norm, presets)) <= set(musicmeta.DISCOVER_PRESETS)


def test_an_unknown_tag_queues_no_background_job(monkeypatch, no_deezer):
    monkeypatch.setattr(musicmeta, "_ensure_worker", lambda: None)
    run(musicmeta.get_tag_tracks("qwzx random words", 20, 1, allow_network=False))
    assert musicmeta.pending() == 0 and not musicmeta._queued
    run(musicmeta.get_tag_tracks("semba", 20, 1, allow_network=False))
    assert musicmeta.pending() == 1, "a known tag IS queued (the check is not vacuous)"


def test_concurrent_mining_of_one_tag_is_one_run(monkeypatch):
    calls = _mining_deezer(monkeypatch, delay=0.02)

    async def go():
        return await asyncio.gather(*[musicmeta.get_tag_tracks("semba", 20, 1)
                                      for _ in range(5)])
    res = run(go())
    assert [c for c in calls if c[0] == "search"] == [("search", "semba")]
    assert all(r == res[0] and r for r in res)
    assert musicmeta._tag_inflight == {}


class _ArtistPageClient:
    """Deezer for the artist page: artist + albums answer, /top is a quota error."""

    def __init__(self, *a, **kw):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, url, params=None, **kw):
        req = httpx.Request("GET", url, params=params)
        if url.endswith("/top"):
            return httpx.Response(200, request=req, json={"error": {
                "type": "Exception", "message": "Quota limit exceeded", "code": 4}})
        if url.endswith("/albums"):
            return httpx.Response(200, request=req, json={"data": [
                {"id": 1, "title": "Small", "fans": 5, "release_date": "2023-01-01"},
                {"id": 2, "title": "Big", "fans": 500, "release_date": "2001-01-01"}]})
        return httpx.Response(200, request=req, json={"id": 11, "name": "Kaysha",
                                                       "picture_big": "k.jpg"})


def _search_client():
    from app.routers import search
    from app.services import auth
    app = FastAPI()
    app.include_router(search.router)
    app.dependency_overrides[auth.get_current_user] = lambda: {"username": "t"}
    return TestClient(app)


def test_artist_pages_survive_a_deezer_quota_error(monkeypatch):
    """Round 3 made the top-tracks call raise on a quota body (so it is never
    cached); the artist page must still answer 200 as it did before."""
    async def no_wait():
        return None
    monkeypatch.setattr(search_providers, "_deezer_limit", no_wait)
    monkeypatch.setattr(search_providers, "_artist_top_cache", {})
    monkeypatch.setattr(search_providers, "_artist_albums_cache", {})
    monkeypatch.setattr(httpx, "AsyncClient", _ArtistPageClient)
    monkeypatch.setitem(app_settings._settings, "search_provider", "deezer")
    client = _search_client()
    r = client.get("/api/artist/11/top?provider=deezer")
    assert r.status_code == 200 and r.json() == {"tracks": []}
    r = client.get("/api/artist/11/albums?provider=deezer")
    assert r.status_code == 200
    assert [a["name"] for a in r.json()["albums"]] == ["Big", "Small"], "unranked by hits: by fans"
    assert search_providers._artist_top_cache == {}, "the failure is still not cached"
    ranked = run(search_providers.deezer_artist_albums_ranked("11"))
    assert [a["name"] for a in ranked] == ["Big", "Small"]
    with pytest.raises(RuntimeError):
        run(search_providers._deezer_artist_top_cached("11"))


# ── jsonstore: the race guards ──────────────────────────────────────────────

def test_jsonstore_an_older_snapshot_never_overwrites_a_newer_one(tmp_path):
    from app.services import jsonstore
    path = tmp_path / "c.json"
    st = jsonstore.AtomicJsonFile(".c.")
    assert st._write(path, {"v": 2}, 2) is True
    assert st._write(path, {"v": 1}, 1) is False
    assert json.loads(path.read_text()) == {"v": 2}
    assert st._write(path, {"v": 3}, 3) is True
    assert json.loads(path.read_text()) == {"v": 3}


def test_jsonstore_saves_the_snapshot_taken_on_the_loop(tmp_path, monkeypatch):
    import threading
    from app.services import jsonstore
    path = tmp_path / "c.json"
    st = jsonstore.AtomicJsonFile(".c.")
    entered, go_on = threading.Event(), threading.Event()
    real = json.dumps

    def slow(obj, *a, **kw):
        entered.set()
        go_on.wait(5)
        return real(obj, *a, **kw)
    monkeypatch.setattr(jsonstore.json, "dumps", slow)
    data = {"a": 1}

    async def go():
        task = asyncio.ensure_future(st.save(path, data))
        while not entered.is_set():
            await asyncio.sleep(0.005)
        data["b"] = 2            # the loop keeps changing the cache meanwhile
        go_on.set()
        await task
    run(go())
    assert json.loads(path.read_text()) == {"a": 1}


def test_jsonstore_writes_one_at_a_time(tmp_path, monkeypatch):
    import threading
    from app.services import jsonstore
    path = tmp_path / "c.json"
    st = jsonstore.AtomicJsonFile(".c.")
    inside = [0, 0]
    guard = threading.Lock()
    real = json.dumps

    def slow(obj, *a, **kw):
        with guard:
            inside[0] += 1
            inside[1] = max(inside[1], inside[0])
        time.sleep(0.05)
        with guard:
            inside[0] -= 1
        return real(obj, *a, **kw)
    monkeypatch.setattr(jsonstore.json, "dumps", slow)
    start = threading.Barrier(2)

    def writer(seq):
        start.wait()
        st._write(path, {"v": seq}, seq)
    ts = [threading.Thread(target=writer, args=(i,)) for i in (1, 2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert inside[1] == 1
    assert json.loads(path.read_text()) == {"v": 2}


def test_jsonstore_a_crash_at_the_rename_leaves_the_old_file(tmp_path, monkeypatch):
    from app.services import jsonstore
    path = tmp_path / "c.json"
    path.write_text('{"old": true}')
    st = jsonstore.AtomicJsonFile(".c.")

    def boom(a, b):
        raise OSError("crash at rename")
    monkeypatch.setattr(jsonstore.os, "replace", boom)
    with pytest.raises(OSError):
        st._write(path, {"new": True}, 1)
    assert json.loads(path.read_text()) == {"old": True}
    assert [p.name for p in tmp_path.iterdir()] == ["c.json"]
    monkeypatch.undo()
    assert st._write(path, {"new": True}, 1) is True, "a failed write does not count as written"
