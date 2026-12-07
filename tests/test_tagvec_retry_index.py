"""Round-1 follow-ups: Last.fm-era "none" tag entries get one retry with the
free sources, and the co-occurrence index is never built on the event loop."""
import asyncio
import threading
import time

import pytest

from app.services import cooccur, lastfm, musicmeta, radio, tagvec
from app.services import settings as app_settings


def run(coro):
    return asyncio.run(coro)


def _cache():
    now = time.time()
    return {
        "q:kizomba:6": {"ts": now, "playlists": [{"id": "p1", "n": 5}]},
        "p:p1": {"ts": now, "tracks": [
            {"name": "Gypsy", "artist": "Kaysha", "image": "g.jpg"},
            {"name": "Other", "artist": "Kaleida", "image": "o.jpg"}]},
    }


@pytest.fixture(autouse=True)
def _iso(monkeypatch, tmp_path):
    monkeypatch.setattr(musicmeta, "_locked_until", 0.0)
    monkeypatch.setattr(musicmeta, "_mcache", {})
    monkeypatch.setattr(musicmeta, "_mloaded", True)
    monkeypatch.setattr(musicmeta, "CACHE_FILE", tmp_path / "musicmeta.json")
    monkeypatch.setattr(musicmeta, "_queue", __import__("collections").deque())
    monkeypatch.setattr(musicmeta, "_queued", set())
    monkeypatch.setattr(musicmeta, "_worker", None)
    monkeypatch.setattr(musicmeta, "_ensure_worker", lambda: None)
    monkeypatch.setattr(musicmeta, "_idx", None)
    monkeypatch.setattr(musicmeta, "_idx_task", None, raising=False)
    monkeypatch.setattr(musicmeta, "_tagcache_vocab", ((), frozenset()))
    monkeypatch.setattr(cooccur, "_cache", _cache())
    monkeypatch.setattr(cooccur, "_gen", cooccur._gen + 1)
    monkeypatch.setattr(tagvec, "_cache", {})
    monkeypatch.setattr(tagvec, "_loaded", True)
    monkeypatch.setattr(tagvec, "_dirty", 0)
    monkeypatch.setattr(tagvec, "CACHE_FILE", tmp_path / "tag_vectors.json")
    monkeypatch.setattr(tagvec, "DATA_DIR", tmp_path)
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "")
    monkeypatch.setitem(app_settings._settings, "discovery_genres", "")


def _key(name, artist):
    return radio._norm_key({"name": name, "artist": artist})


# ── "none" from the Last.fm era: one retry with the free sources ────────────

def test_a_lastfm_era_none_is_retried_once_and_filled(monkeypatch):
    k = _key("Gypsy", "Kaysha")
    ck = tagvec.cache_key(k)
    tagvec._cache[ck] = {"t": [], "src": "none", "ts": 1700000000.0}  # pre-2026-12-01
    musicmeta._mput("mb:kaysha", [["kizomba", 100]])
    musicmeta._mput("dzg:gypsy\x1fkaysha", [])
    # Last.fm works again (Pro) — the retry must still not ask it: it already
    # said it has nothing for this track.
    monkeypatch.setattr(lastfm, "LASTFM_API_KEY", "k")
    lastfm_calls = []

    async def fake_get(method, params=None):
        lastfm_calls.append(method)
        return {}
    monkeypatch.setattr(lastfm, "_get", fake_get)
    lookups = []
    orig = musicmeta.lookup_track_tags

    async def spy(*a, **kw):
        lookups.append(kw.get("free_only"))
        return await orig(*a, **kw)
    monkeypatch.setattr(musicmeta, "lookup_track_tags", spy)

    run(tagvec.prefetch([(k, "Gypsy", "Kaysha")]))
    entry = tagvec._cache[ck]
    assert dict(entry["t"]).get("kizomba"), entry
    assert entry["v"] == 2 and entry["src"] != "none"
    assert lookups == [True] and lastfm_calls == []
    # Done once: the entry now carries "v" and is not looked up again.
    run(tagvec.prefetch([(k, "Gypsy", "Kaysha")]))
    assert lookups == [True]


def test_a_retry_that_finds_nothing_is_marked_and_not_repeated(monkeypatch):
    k = _key("Lonely", "Nobody")
    ck = tagvec.cache_key(k)
    tagvec._cache[ck] = {"t": [], "src": "none", "ts": 1700000000.0}
    musicmeta._mput("mb:nobody", [])
    musicmeta._mput("dzg:lonely\x1fnobody", [])
    run(tagvec.prefetch([(k, "Lonely", "Nobody")]))
    assert tagvec._cache[ck]["src"] == "none" and tagvec._cache[ck]["v"] == 2
    calls = []
    orig = musicmeta.lookup_track_tags

    async def spy(*a, **kw):
        calls.append(1)
        return await orig(*a, **kw)
    monkeypatch.setattr(musicmeta, "lookup_track_tags", spy)
    run(tagvec.prefetch([(k, "Lonely", "Nobody")]))
    assert calls == []


def test_a_retry_waiting_on_musicbrainz_keeps_the_old_entry(monkeypatch):
    k = _key("Lonely", "Nobody")
    ck = tagvec.cache_key(k)
    old = {"t": [], "src": "none", "ts": 1700000000.0}
    tagvec._cache[ck] = dict(old)
    run(tagvec.prefetch([(k, "Lonely", "Nobody")]))  # MusicBrainz not answered yet
    assert tagvec._cache[ck] == old
    assert musicmeta.pending() >= 1, "the network half is queued for the background"


# ── The co-occurrence index is built in a thread ────────────────────────────

def test_the_index_is_built_off_the_event_loop(monkeypatch):
    threads = []
    orig = musicmeta._build_index

    def spy(*a, **kw):
        threads.append(threading.get_ident())
        return orig(*a, **kw)
    monkeypatch.setattr(musicmeta, "_build_index", spy)

    async def go():
        loop_thread = threading.get_ident()
        tags = await musicmeta.get_artist_top_tags("Kaysha")
        return loop_thread, tags
    loop_thread, tags = run(go())
    assert threads and all(t != loop_thread for t in threads)
    assert [t["name"] for t in tags] == ["kizomba"]


def test_a_stale_index_is_served_until_the_new_one_is_ready(monkeypatch):
    release = threading.Event()
    orig = musicmeta._build_index

    def slow(*a, **kw):
        release.wait(5)
        return orig(*a, **kw)

    async def go():
        await musicmeta.refresh_index()          # index #1 (Gypsy in p1)
        first = musicmeta._index()
        monkeypatch.setattr(musicmeta, "_build_index", slow)
        monkeypatch.setattr(musicmeta, "INDEX_MIN_AGE", 0.0)
        cooccur._cache["p:p1"] = {"ts": time.time(), "tracks": [
            {"name": "New Song", "artist": "Kaysha", "image": "n.jpg"}]}
        cooccur._gen += 1
        t0 = time.monotonic()
        served = musicmeta._index()               # must not block
        elapsed = time.monotonic() - t0
        assert served is first and elapsed < 0.1
        # The request path still answers from the old index meanwhile.
        assert musicmeta.scene_tags_for_track("Gypsy", "Kaysha")
        release.set()
        await musicmeta._idx_task
        return musicmeta._index()
    newer = run(go())
    assert ("new song", "kaysha") in newer["track_pids"]
    assert ("gypsy", "kaysha") not in newer["track_pids"]
