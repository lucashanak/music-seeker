"""Discover's own chips come from the user's liked songs, through caches only (SEARCH-15).

A visit to Discover must not ask any provider: the tags are read from the tag-vector
cache, a liked song nobody has tagged yet simply does not count, and only a tag a click
can open (a known term) becomes a chip.
"""
import asyncio

import pytest

from app.services import discover_mine, musicmeta, radio, tagvec


def _key(name, artist):
    return tagvec.cache_key(radio._norm_key({"name": name, "artist": artist}))


@pytest.fixture
def cache(monkeypatch):
    data: dict = {}
    monkeypatch.setattr(tagvec, "_cache", data)
    monkeypatch.setattr(tagvec, "_load", lambda: None)
    known = {"zouk", "kizomba", "pop", "hip hop", "hip-hop", "french"}
    monkeypatch.setattr(musicmeta, "tag_may_mine", lambda t: musicmeta._norm(t) in known)
    return data


def _forbid_network(monkeypatch):
    async def boom(*a, **kw):
        raise AssertionError("a Discover visit asked a provider")
    for mod, name in ((musicmeta, "get_tag_tracks"), (musicmeta, "get_top_tags"),
                      (tagvec, "prefetch")):
        monkeypatch.setattr(mod, name, boom)


def test_counts_liked_songs_per_tag_most_first(cache, monkeypatch):
    _forbid_network(monkeypatch)
    cache[_key("A", "X")] = {"t": [["zouk", 100], ["kizomba", 50]]}
    cache[_key("B", "Y")] = {"t": [["zouk", 100]]}
    cache[_key("C", "Z")] = {"t": [["pop", 100], ["zouk", 10]]}
    liked = [{"name": "A", "artist": "X"}, {"name": "B", "artist": "Y"},
             {"name": "C", "artist": "Z"}, {"name": "Untagged", "artist": "Q"}]
    out = discover_mine.liked_tags(liked, 10)
    assert out["tags"][0] == {"name": "zouk", "tracks": 3}
    assert {t["name"] for t in out["tags"]} == {"zouk", "kizomba", "pop"}
    assert out["liked"] == 4 and out["tagged"] == 3


def test_only_openable_tags_and_no_country_words(cache):
    cache[_key("A", "X")] = {"t": [["seen live", 100], ["french", 90], ["zouk", 80]]}
    out = discover_mine.liked_tags([{"name": "A", "artist": "X"}], 10)
    assert [t["name"] for t in out["tags"]] == ["zouk"]


def test_spellings_of_one_genre_are_one_chip(cache):
    cache[_key("A", "X")] = {"t": [["hip hop", 100]]}
    cache[_key("B", "Y")] = {"t": [["hip-hop", 100]]}
    cache[_key("C", "Z")] = {"t": [["hip hop", 100]]}
    out = discover_mine.liked_tags([{"name": n, "artist": a} for n, a in (("A", "X"), ("B", "Y"), ("C", "Z"))], 10)
    assert [t["name"] for t in out["tags"]] == ["hip hop"]


def test_a_song_votes_with_its_first_tags_only(cache):
    tags = [[f"t{i}", 100] for i in range(discover_mine.TAGS_PER_TRACK)] + [["zouk", 1]]
    cache[_key("A", "X")] = {"t": tags}
    out = discover_mine.liked_tags([{"name": "A", "artist": "X"}], 10)
    assert out["tags"] == []


def test_limit_and_bad_rows(cache):
    cache[_key("A", "X")] = {"t": [["zouk", 100], ["kizomba", 90], ["pop", 80]]}
    out = discover_mine.liked_tags([None, {"artist": "nameless"}, {"name": "A", "artist": "X"}], 2)
    assert len(out["tags"]) == 2


def test_endpoint_reads_the_callers_likes_only(cache, monkeypatch):
    from app.routers import discover as router, library as lib_router
    cache[_key("A", "X")] = {"t": [["zouk", 100]]}
    cache[_key("B", "Y")] = {"t": [["pop", 100]]}
    monkeypatch.setattr(lib_router, "_load_likes", lambda: {
        "alice": {"k1": {"name": "A", "artist": "X"}},
        "bob": {"k2": {"name": "B", "artist": "Y"}},
    })
    out = asyncio.run(router.discover_mine(limit=10, user={"username": "alice"}))
    assert [t["name"] for t in out["tags"]] == ["zouk"]
    out = asyncio.run(router.discover_mine(limit=10, user={"username": "carol"}))
    assert out == {"tags": [], "liked": 0, "tagged": 0}


# ── the personal rows ──

def _rows(monkeypatch, pages):
    asked = []

    async def tag_rows(tag, allow_network):
        asked.append((tag, allow_network))
        return pages.get(tag, [])
    monkeypatch.setattr(musicmeta, "_tag_rows", tag_rows)
    return asked


def test_picks_are_cache_only_unliked_and_spread_over_artists(monkeypatch):
    many = [{"name": f"S{i}", "artist": "Same", "co_count": 9} for i in range(10)]
    asked = _rows(monkeypatch, {
        "zouk": many + [{"name": "A", "artist": "X", "co_count": 50}, {"name": "B", "artist": "Y", "co_count": 1}],
        "kizomba": [{"name": "B", "artist": "Y", "co_count": 2}],
    })
    out = asyncio.run(discover_mine.picks("u", [{"name": "A", "artist": "X"}], ["zouk", "kizomba"], day="d1"))
    assert asked == [("zouk", False), ("kizomba", False)]
    names = [t["name"] for t in out]
    assert "A" not in names and names.count("B") == 1
    assert sum(t["artist"] == "Same" for t in out) == discover_mine.PER_ARTIST
    assert all(t["type"] == "track" and "co_count" not in t for t in out)


def test_picks_hold_for_a_day_and_change_the_next(monkeypatch):
    _rows(monkeypatch, {"zouk": [{"name": f"S{i}", "artist": f"A{i}", "co_count": 1} for i in range(60)]})
    run = lambda day: [t["name"] for t in asyncio.run(discover_mine.picks("u", [], ["zouk"], day=day))]
    assert run("d1") == run("d1") and len(run("d1")) == 12
    assert run("d1") != run("d2")


def test_new_releases_newest_first_with_the_provider():
    out = discover_mine.new_releases(provider="deezer", artists=[
        {"name": "A", "provider": "deezer", "image": "a.jpg", "new_release": {"id": 1, "name": "Old", "release_date": "2026-01-01"}},
        {"name": "B", "provider": "deezer", "new_release": {"id": "2", "name": "New", "release_date": "2026-12-01"}},
        {"name": "C", "new_release": None},
    ])
    assert [(r["id"], r["name"], r["artist"]) for r in out] == [("2", "New", "B"), ("1", "Old", "A")]
    assert out[1]["type"] == "album" and out[1]["provider"] == "deezer"
    assert out[1]["image"] == "", "the artist's photo is not the album's cover"


def test_new_release_carries_the_provider_that_issued_its_id():
    out = discover_mine.new_releases([
        {"name": "A", "provider": "deezer", "new_release": {"id": "1", "name": "R", "provider": "itunes", "image": "c.jpg"}},
        {"name": "B", "provider": "deezer", "new_release": {"id": "2", "name": "S"}},
    ], provider="itunes")
    assert [(r["provider"], r["image"]) for r in out] == [("itunes", "c.jpg"), ("itunes", "")]


def test_the_check_stores_provider_and_cover(monkeypatch):
    from app.services import favorites, search_providers, settings as app_settings
    data = {"artists": [{"name": "A", "provider": "deezer", "last_album_id": "old"}]}
    monkeypatch.setitem(app_settings._settings, "search_provider", "itunes")
    monkeypatch.setattr(favorites, "get_all_usernames", lambda: ["alice"])
    monkeypatch.setattr(favorites, "load_favorites", lambda u: data)
    monkeypatch.setattr(favorites, "save_favorites", lambda *a: None)

    async def found(name, provider):
        return {"id": "9", "name": name}

    async def latest(aid, provider):
        return {"id": "7", "name": "R", "release_date": "2026-12-01", "image": "c.jpg"}

    async def no_sleep(_):
        return None
    monkeypatch.setattr(search_providers, "find_artist_by_name", found)
    monkeypatch.setattr(search_providers, "artist_latest_album", latest)
    monkeypatch.setattr(asyncio, "sleep", no_sleep)
    asyncio.run(favorites.check_new_releases())
    assert data["artists"][0]["new_release"] == {
        "id": "7", "name": "R", "release_date": "2026-12-01", "provider": "itunes", "image": "c.jpg"}


def test_foryou_parts_fail_alone(cache, monkeypatch):
    from app.routers import discover as router, library as lib_router
    from app.services import favorites
    monkeypatch.setattr(lib_router, "_load_likes", lambda: {"alice": {
        "a": {"name": "Older", "artist": "X", "ts": 1}, "b": {"name": "Newer", "artist": "Y", "ts": 2}}})

    async def boom(*a, **kw):
        raise RuntimeError("cache broken")
    monkeypatch.setattr(discover_mine, "picks", boom)
    monkeypatch.setattr(favorites, "get_favorites", lambda u: [{"name": u, "new_release": {"id": "1", "name": "R"}}])
    out = asyncio.run(router.discover_foryou(user={"username": "alice"}))
    assert out["tracks"] == [] and out["based_on"] == []
    assert out["last_liked"]["name"] == "Newer"
    assert [r["artist"] for r in out["releases"]] == ["alice"]
