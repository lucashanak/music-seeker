"""DJ search, the DJ page's paged uploads, the "New from DJs you follow" feed and the
per-user auto-download switch. No network: the payloads are the shapes the sites answered
on 2026-11-29 (trimmed), the fetchers are stand-ins."""
import asyncio
import json
from datetime import date, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.dependencies import bind_navidrome_creds
from app.routers import mixes as mixes_router
from app.services import auth, mix_feed, mix_follows, mix_sources, mixes

MC_USERS = {"viewer": {"search": {"searchQuery": {"users": {"edges": [
    {"node": {"username": "DJ_Zoukchatero", "displayName": "DJ_Zoukchatero",
              "picture": {"urlRoot": "profile/8/6/c/3/d4ed"}, "followers": {"totalCount": 42},
              "uploads": {"totalCount": 24}}},
    {"node": {"username": "refaim", "displayName": "DJ Zoukumulus", "picture": {"urlRoot": "defaults/users/v2/7.png"},
              "followers": {"totalCount": 1}, "uploads": {"totalCount": 0}}},
    {"node": {"username": "", "displayName": "nameless", "uploads": {"totalCount": 5}}},
    {"node": None},
    "junk",
]}}}}}

HT_USERS = [
    {"id": "1", "permalink": "djx", "username": "DJ X", "permalink_url": "https://hearthis.at/djx/",
     "avatar_url": "https://img.hearthis.at/a.png", "followers_count": "17", "counts": {"tracks": 9}},
    {"id": "2", "permalink": "zouk", "username": "zouk", "followers_count": "0", "track_count": "0",
     "counts": {"tracks": 0}},
    {"id": "3", "permalink": "search", "username": "reserved", "counts": {"tracks": 4}},
    "junk",
]


def _ago(days):
    """A date inside (or outside) the feed's 30-day window whenever the test runs."""
    return (date.today() - timedelta(days=days)).isoformat()


def _up(n, date="", src="soundcloud", uid="dj", title=None):
    return mix_sources.make_item(src, f"https://soundcloud.com/{uid}/mix-{n}", title or f"Mix {n}", uid, uid, "",
                                 "", 3600, mixes.nominal_quality("AAC", 160, True), date)


@pytest.fixture(autouse=True)
def store(monkeypatch, tmp_path):
    monkeypatch.setattr(mix_follows, "FOLLOWS_FILE", tmp_path / "mix_follows.json")
    monkeypatch.setattr(mix_follows, "PREFS_FILE", tmp_path / "mix_prefs.json")
    mix_follows._locks.clear()
    mix_feed.clear()
    mix_sources._cache.clear()
    mixes_router._djsearches.clear()
    mixes_router._more.clear()
    mixes_router._refreshes.clear()
    monkeypatch.setattr(auth, "_load_users", lambda: {"claude_test": {"allowed_methods": ["yt-dlp"]}})
    return tmp_path


# ── parsers ──

def test_mixcloud_users_keep_only_djs_with_uploads_and_survive_junk():
    djs = mix_sources.parse_mixcloud_users(MC_USERS)
    assert [d["user_id"] for d in djs] == ["DJ_Zoukchatero"]
    d = djs[0]
    assert (d["source"], d["followers"], d["uploads"], d["name"]) == ("mixcloud", 42, 24, "DJ_Zoukchatero")
    assert d["image"].startswith("https://thumbnailer.mixcloud.com/") and d["url"].endswith("/DJ_Zoukchatero/")
    assert mix_sources.parse_mixcloud_users({}) == [] and mix_sources.parse_mixcloud_users(None) == []


def test_hearthis_users_skip_empty_reserved_and_the_no_results_object():
    djs = mix_sources.parse_hearthis_users(HT_USERS)
    assert [(d["user_id"], d["followers"], d["uploads"]) for d in djs] == [("djx", 17, 9)]
    assert djs[0]["image"] == "https://img.hearthis.at/a.png"
    assert mix_sources.parse_hearthis_users({"success": False, "message": "No results found"}) == []


def test_the_mixcloud_queries_are_well_formed(monkeypatch):
    # The first version had one `}` too many and Mixcloud answered "Syntax Error" — which a
    # stand-in searcher cannot show. Check the text actually sent.
    sent = []

    async def gql(query, variables=None, timeout=25):
        sent.append(query)
        return {}

    monkeypatch.setattr(mix_sources, "mixcloud_graphql", gql)
    asyncio.run(mix_sources.search_djs_mixcloud("zouk"))
    with pytest.raises(mix_sources.SourceError):          # the stub knows no such user
        asyncio.run(mix_sources.uploads_mixcloud("dj", 10, 10))
    asyncio.run(mix_sources.search_mixcloud("zouk"))
    assert len(sent) == 3
    for q in sent:
        assert q.count("{") == q.count("}"), q


def test_every_found_dj_can_be_followed():
    for d in mix_sources.parse_mixcloud_users(MC_USERS) + mix_sources.parse_hearthis_users(HT_USERS):
        assert mix_sources.valid_user_id(d["source"], d["user_id"])


# ── DJ search ──

def test_search_djs_asks_two_sites_caches_and_reports_a_failing_one(monkeypatch):
    calls = []

    async def mc(q):
        calls.append(("mixcloud", q))
        return mix_sources.parse_mixcloud_users(MC_USERS)

    async def ht(q):
        calls.append(("hearthis", q))
        raise RuntimeError("boom")

    monkeypatch.setitem(mix_sources.DJ_SEARCHERS, "mixcloud", mc)
    monkeypatch.setitem(mix_sources.DJ_SEARCHERS, "hearthis", ht)
    out = asyncio.run(mix_sources.search_djs("zouk", list(mix_sources.SOURCES)))
    assert [d["user_id"] for d in out["djs"]] == ["DJ_Zoukchatero"]
    assert out["errors"] == {"hearthis": "boom"}
    asyncio.run(mix_sources.search_djs("zouk", ["mixcloud"]))
    assert calls.count(("mixcloud", "zouk")) == 1          # cached; and no yt-dlp site was ever asked
    only_sc = asyncio.run(mix_sources.search_djs("zouk", ["soundcloud", "youtube"]))
    assert only_sc["djs"] == [] and only_sc["errors"] == {}


# ── paged uploads ──

def test_uploads_ask_each_site_for_the_right_window(monkeypatch):
    seen = {}

    async def ytdlp(args, timeout=25, kind="search"):
        seen["sc"] = args
        return {"entries": []}, ""

    async def flat(args, what, kind="search"):
        seen["yt"] = args
        return {"entries": []}

    async def gql(query, variables=None, timeout=25):
        seen["mc"] = variables
        return {"userLookup": {"username": "dj", "uploads": {"edges": []}}}

    async def get_json(url, params=None, timeout=25):
        seen["ht"] = params
        return []

    monkeypatch.setattr(mix_sources, "_ytdlp_json", ytdlp)
    monkeypatch.setattr(mix_sources, "_youtube_flat", flat)
    monkeypatch.setattr(mix_sources, "mixcloud_graphql", gql)
    monkeypatch.setattr(mix_sources, "get_json", get_json)
    yt_id = "UC" + "a" * 22
    asyncio.run(mix_sources.uploads("soundcloud", "dj", 10, 3))
    asyncio.run(mix_sources.uploads("youtube", yt_id, 10, 2))
    asyncio.run(mix_sources.uploads("mixcloud", "dj", 10, 2))
    assert seen["mc"] == {"u": "dj", "after": mix_sources.mixcloud_cursor(9)}   # behind row index 9
    asyncio.run(mix_sources.uploads("mixcloud", "dj", 10, 1))
    asyncio.run(mix_sources.uploads("hearthis", "dj", 10, 3))
    assert seen["sc"][:2] == ["-J", "--playlist-items"] and seen["sc"][2] == "21-30"
    assert seen["yt"][:2] == ["--playlist-items", "11-20"]
    assert seen["ht"] == {"type": "tracks", "page": 3, "count": 10}
    # page 2 continues behind row index 9; page 1 has no cursor
    assert seen["mc"] == {"u": "dj", "after": None}


def test_uploads_still_refuse_an_unlistable_dj():
    with pytest.raises(mix_sources.SourceError):
        asyncio.run(mix_sources.uploads("youtube", "@handle", 10, 1))


# ── the feed ──

def _follow(src="soundcloud", uid="dj"):
    mix_follows.add_follow("claude_test", src, uid, uid, seen_urls=[])


def test_merge_is_newest_first_capped_per_dj_and_deduped():
    _follow(uid="a"), _follow(uid="b")
    mix_feed.put("soundcloud", "a", [_up(i, f"2026-11-{20 - i:02d}", uid="a") for i in range(8)])
    mix_feed.put("soundcloud", "b", [_up(1, "2026-11-25", uid="b"), _up(2, "", uid="b")])
    rows = mix_feed.merge(mix_follows.get_follows("claude_test"), today=date(2026, 11, 29))
    assert rows[0]["url"].endswith("/b/mix-1")
    assert [r["uploader_id"] for r in rows].count("a") == mix_feed.PER_DJ
    assert rows[-1]["date"] == ""                              # an undated upload goes last
    mix_feed.put("soundcloud", "b", [_up(1, "2026-11-25", uid="a")])      # the same URL as one of a's
    urls = [r["url"] for r in mix_feed.merge(mix_follows.get_follows("claude_test"), today=date(2026, 11, 29))]
    assert len(urls) == len(set(urls))


def test_feed_reads_the_cache_and_never_the_sites_when_fresh(monkeypatch):
    _follow()
    mix_feed.put("soundcloud", "dj", [_up(1, _ago(9))])
    called = []

    async def fetch(*a, **k):
        called.append(a)
        return []

    monkeypatch.setattr(mix_sources, "uploads", fetch)

    async def go():
        out = mix_feed.feed("claude_test")
        await asyncio.sleep(0.05)
        return out

    out = asyncio.run(go())
    assert out["pending"] == 0 and len(out["items"]) == 1 and called == []


def test_stale_djs_refresh_in_the_background_once_and_a_failure_is_remembered(monkeypatch):
    _follow(uid="ok"), _follow(uid="bad")
    calls = []

    async def fetch(source, uid, limit=10, page=1):
        calls.append(uid)
        if uid == "bad":
            raise mix_sources.SourceError("down")
        return [_up(1, _ago(8), uid=uid)]

    monkeypatch.setattr(mix_sources, "uploads", fetch)

    async def go():
        first = mix_feed.feed("claude_test")
        again = mix_feed.feed("claude_test")                   # while the task runs: no second task
        await asyncio.gather(*list(mix_feed._running.values()))
        done = mix_feed.feed("claude_test")
        await asyncio.sleep(0.05)
        return first, again, done

    first, again, done = asyncio.run(go())
    assert first["items"] == [] and first["pending"] == 2
    assert sorted(calls) == ["bad", "ok"]                      # each DJ read exactly once
    assert done["pending"] == 0 and [r["uploader_id"] for r in done["items"]] == ["ok"]
    assert done["errors"] == {"soundcloud/bad": "down"}        # and not asked again until FAIL_TTL


def test_manual_refresh_skips_djs_read_moments_ago_but_rereads_older_ones(monkeypatch):
    _follow(uid="new"), _follow(uid="old")
    mix_feed.put("soundcloud", "new", [_up(1, uid="new")])
    mix_feed.put("soundcloud", "old", [_up(1, uid="old")])
    mix_feed._cache[("soundcloud", "old")]["at"] -= mix_feed.MANUAL_MIN_AGE + 5
    calls = []

    async def fetch(source, uid, limit=10, page=1):
        calls.append(uid)
        return [_up(2, uid=uid)]

    monkeypatch.setattr(mix_sources, "uploads", fetch)

    async def go():
        mix_feed.feed("claude_test", manual=True)
        await asyncio.gather(*list(mix_feed._running.values()))

    asyncio.run(go())
    assert calls == ["old"]


def test_the_follow_check_fills_the_cache_the_feed_shows(monkeypatch):
    _follow()
    mix_follows.update_follow("claude_test", "soundcloud", "dj", auto_download=True)
    monkeypatch.setattr(mix_follows, "may_download_mixes", lambda u: True)

    async def fetch(source, uid, limit=10, page=1):
        return [_up(1, _ago(7))]

    monkeypatch.setattr(mix_sources, "uploads", fetch)

    async def owned(*a):
        return None

    asyncio.run(mix_follows.check_user("claude_test", in_library=owned, start_job=lambda u, i: None))
    assert mix_feed.get("soundcloud", "dj", 60)[0]["title"] == "Mix 1"


# ── the switch ──

def test_the_switch_defaults_on_and_turning_it_off_stops_the_check(monkeypatch):
    assert mix_follows.get_prefs("claude_test") == {"auto_download_new": True}
    _follow()
    mix_follows.update_follow("claude_test", "soundcloud", "dj", auto_download=True)
    assert mix_follows.set_prefs("claude_test", False) == {"auto_download_new": False}
    assert mix_follows.get_prefs("someone_else") == {"auto_download_new": True}

    async def fetch(*a):
        raise AssertionError("a disabled check must not read any site")

    r = asyncio.run(mix_follows.check_user("claude_test", fetch=fetch))
    assert r["status"] == "disabled" and r["checked"] == 0
    assert asyncio.run(mix_follows.check_all()) == {}


def test_turning_it_back_on_makes_what_came_meanwhile_history_not_news():
    _follow()
    mix_follows.mark_seen("claude_test", "soundcloud", "dj", [], seeded=True)
    assert mix_follows._load()["claude_test"][0]["seeded"] is True
    mix_follows.set_prefs("claude_test", False)
    mix_follows.set_prefs("claude_test", True)
    assert mix_follows._load()["claude_test"][0]["seeded"] is False      # the next check only seeds
    mix_follows.mark_seen("claude_test", "soundcloud", "dj", [], seeded=True)
    mix_follows.set_prefs("claude_test", True)                           # already on: nothing re-seeded
    assert mix_follows._load()["claude_test"][0]["seeded"] is True


# ── the API ──

NO_YTDLP = {"username": "u", "allowed_methods": ["lidarr"]}
OK = {"username": "claude_test", "allowed_methods": ["yt-dlp"]}


def _client(user):
    app = FastAPI()
    app.include_router(mixes_router.router)
    app.dependency_overrides[auth.get_current_user] = lambda: user

    async def _no_bind():
        return user
    app.dependency_overrides[bind_navidrome_creds] = _no_bind
    return TestClient(app)


@pytest.mark.parametrize("path", ["/api/mixes/djs?q=zouk", "/api/mixes/dj/soundcloud/dj/uploads",
                                  "/api/mixes/feed", "/api/mixes/prefs"])
def test_the_new_reads_need_the_ytdlp_method(path):
    assert _client(NO_YTDLP).get(path).status_code == 403


def test_djs_endpoint_validates_and_throttles(monkeypatch):
    async def mc(q):
        return []

    monkeypatch.setitem(mix_sources.DJ_SEARCHERS, "mixcloud", mc)
    monkeypatch.setitem(mix_sources.DJ_SEARCHERS, "hearthis", mc)
    c = _client(OK)
    assert c.get("/api/mixes/djs?q=%20").status_code == 400
    assert c.get("/api/mixes/djs?q=x&sources=audiomack").status_code == 400
    for i in range(mixes_router.SEARCH_LIMIT):
        assert c.get(f"/api/mixes/djs?q=q{i}").status_code == 200
    assert c.get("/api/mixes/djs?q=more").status_code == 429


def test_dj_page_pages_flags_owned_and_reuses_the_first_page(monkeypatch):
    calls = []

    async def fetch(source, uid, limit=10, page=1):
        calls.append(page)
        rows = [_up(i + page * 100, uid=uid) for i in range(limit if page == 1 else 3)]
        return rows, len(rows)

    async def owned(name, artist, album=""):
        return "id" if name == "Mix 100" else None

    from app.services import library
    monkeypatch.setattr(mix_sources, "uploads_page", fetch)
    monkeypatch.setattr(library, "find_song_id", owned)
    c = _client(OK)
    p1 = c.get("/api/mixes/dj/soundcloud/dj/uploads?page=1").json()
    assert p1["page"] == 1 and p1["done"] is False and len(p1["results"]) == 10
    assert [r["in_library"] for r in p1["results"]][:2] == [True, False]
    c.get("/api/mixes/dj/soundcloud/dj/uploads?page=1")
    assert calls == [1]                                        # the second open came from the cache
    p2 = c.get("/api/mixes/dj/soundcloud/dj/uploads?page=2").json()
    assert len(p2["results"]) == 3 and p2["done"] is True and calls == [1, 2]
    assert c.get("/api/mixes/dj/youtube/@x/uploads").status_code == 400
    assert c.get("/api/mixes/dj/soundcloud/dj/uploads?page=99").status_code == 422


def test_dj_page_reports_a_site_failure_as_502(monkeypatch):
    async def down(*a, **k):
        raise mix_sources.SourceError("down")

    monkeypatch.setattr(mix_sources, "uploads_page", down)
    r = _client(OK).get("/api/mixes/dj/soundcloud/dj/uploads")
    assert r.status_code == 502 and "down" in r.json()["detail"]


def test_prefs_endpoint_roundtrip():
    c = _client(OK)
    assert c.get("/api/mixes/prefs").json() == {"auto_download_new": True}
    assert c.put("/api/mixes/prefs", json={"auto_download_new": False}).json() == {"auto_download_new": False}
    assert c.get("/api/mixes/prefs").json() == {"auto_download_new": False}
    assert c.put("/api/mixes/prefs", json={}).json() == {"auto_download_new": False}
    assert _client({"username": "other", "allowed_methods": ["yt-dlp"]}).get("/api/mixes/prefs").json() == {"auto_download_new": True}


def test_feed_endpoint_serves_the_cache(monkeypatch):
    _follow()
    mix_feed.put("soundcloud", "dj", [_up(1, _ago(9)), _up(2, _ago(7))])

    async def owned(name, artist, album=""):
        return None

    from app.services import library
    monkeypatch.setattr(library, "find_song_id", owned)
    out = _client(OK).get("/api/mixes/feed").json()
    assert [r["title"] for r in out["items"]] == ["Mix 2", "Mix 1"]
    assert out["pending"] == 0 and out["following"] == 1 and out["items"][0]["in_library"] is False


# ── review fixes ──

def _auto_follows(*uids):
    for uid in uids:
        mix_follows.add_follow("u", "mixcloud", uid, seen_urls=[])
        mix_follows.update_follow("u", "mixcloud", uid, auto_download=True)


def _new_item(uid):
    return mix_sources.make_item("mixcloud", f"https://www.mixcloud.com/{uid}/new/", "New", uid, uid, "", "",
                                 3600, {"kbps": 320}, "2026-11-29")


def test_1_a_check_queued_behind_another_stops_when_the_switch_goes_off(monkeypatch):
    monkeypatch.setattr(mix_follows, "may_download_mixes", lambda u: True)
    _auto_follows("a", "b")
    started = []

    async def fetch(source, uid, limit=10, page=1):
        return [_new_item(uid)]

    async def owned(*a):
        return None

    async def go():
        lock = mix_follows._user_lock("u")
        await lock.acquire()                       # "Check now" is running
        t = asyncio.create_task(mix_follows.check_user("u", fetch=fetch, in_library=owned,
                                                       start_job=lambda u, it: started.append(it["url"])))
        await asyncio.sleep(0.01)
        mix_follows.set_prefs("u", False)
        lock.release()
        return await t

    r = asyncio.run(go())
    assert started == [] and r["queued"] == []


def test_1_a_running_check_stops_launching_when_the_switch_goes_off_midway(monkeypatch):
    monkeypatch.setattr(mix_follows, "may_download_mixes", lambda u: True)
    _auto_follows("a")
    mix_follows.mark_seen("u", "mixcloud", "a", [], seeded=True)
    started = []

    async def fetch(source, uid, limit=10, page=1):
        mix_follows.set_prefs("u", False)          # turned off while the site was being read
        return [_new_item(uid)]

    async def owned(*a):
        return None

    asyncio.run(mix_follows.check_user("u", fetch=fetch, in_library=owned,
                                       start_job=lambda u, it: started.append(it["url"])))
    assert started == []


def test_1_off_then_on_during_a_run_makes_the_run_seed_not_download(monkeypatch):
    monkeypatch.setattr(mix_follows, "may_download_mixes", lambda u: True)
    _auto_follows("a")
    mix_follows.mark_seen("u", "mixcloud", "a", [], seeded=True)
    started = []

    async def fetch(source, uid, limit=10, page=1):
        mix_follows.set_prefs("u", False)
        mix_follows.set_prefs("u", True)           # back on: what came meanwhile is history
        return [_new_item(uid)]

    async def owned(*a):
        return None

    asyncio.run(mix_follows.check_user("u", fetch=fetch, in_library=owned,
                                       start_job=lambda u, it: started.append(it["url"])))
    assert started == []
    assert "https://www.mixcloud.com/a/new/" in mix_follows._load()["u"][0]["seen"]


def test_2_polls_during_a_manual_refresh_still_say_pending(monkeypatch):
    for uid in ("a", "b"):
        mix_follows.add_follow("u", "mixcloud", uid, seen_urls=[])
        mix_feed.put("mixcloud", uid, [])
        mix_feed._cache[("mixcloud", uid)]["at"] -= 600      # fresh for the feed, stale for a manual refresh
    gate = asyncio.Event()

    async def slow(source, uid, limit=10, page=1):
        await gate.wait()
        return [_new_item(uid)]

    monkeypatch.setattr(mix_sources, "uploads", slow)

    async def go():
        r1 = mix_feed.feed("u", manual=True)
        await asyncio.sleep(0.01)
        r2 = mix_feed.feed("u")                              # the client's next poll
        gate.set()
        await asyncio.gather(*list(mix_feed._running.values()))
        return r1, r2, mix_feed.feed("u")

    r1, r2, r3 = asyncio.run(go())
    assert r1["pending"] == 2 and r2["pending"] == 2 and r3["pending"] == 0 and len(r3["items"]) == 2


def test_4_done_comes_from_the_sites_raw_count_not_the_parsed_rows(monkeypatch):
    def track(n, private=False):
        return {"permalink_url": f"https://hearthis.at/dj/t{n}/", "title": f"T{n}", "private": "1" if private else "0",
                "user": {"permalink": "dj", "username": "dj"}, "duration": "3600", "release_timestamp": 1700000000}

    pages = {1: [track(i, private=(i == 0)) for i in range(10)], 2: [track(i) for i in range(10, 13)]}

    async def get_json(url, params=None, timeout=25):
        return pages[params["page"]]

    monkeypatch.setattr(mix_sources, "get_json", get_json)
    c = _client(OK)
    p1 = c.get("/api/mixes/dj/hearthis/dj/uploads?page=1").json()
    assert len(p1["results"]) == 9 and p1["done"] is False       # one row dropped by the parser: more may follow
    p1_again = c.get("/api/mixes/dj/hearthis/dj/uploads?page=1").json()
    assert p1_again["done"] is False                              # and the cached first page says the same
    p2 = c.get("/api/mixes/dj/hearthis/dj/uploads?page=2").json()
    assert len(p2["results"]) == 3 and p2["done"] is True


def test_5_refresh_is_rate_limited_and_concurrent_reads_of_one_dj_are_shared(monkeypatch):
    c = _client(OK)
    _follow()
    mix_feed.put("soundcloud", "dj", [_up(1, _ago(9))])

    async def owned(*a):
        return None

    from app.services import library
    monkeypatch.setattr(library, "find_song_id", owned)
    codes = [c.get("/api/mixes/feed?refresh=true").status_code for _ in range(mixes_router.REFRESH_LIMIT + 1)]
    assert codes[:-1] == [200] * mixes_router.REFRESH_LIMIT and codes[-1] == 429
    assert c.get("/api/mixes/feed").status_code == 200            # plain reads are never throttled

    mix_feed.clear()
    mix_follows.add_follow("other", "soundcloud", "dj", seen_urls=[])
    calls = []

    async def slow(source, uid, limit=10, page=1):
        calls.append(uid)
        await asyncio.sleep(0.05)
        return [_up(1, _ago(9))]

    monkeypatch.setattr(mix_sources, "uploads", slow)

    async def go():
        mix_feed.feed("claude_test")
        mix_feed.feed("other")
        await asyncio.gather(*list(mix_feed._running.values()))

    asyncio.run(go())
    assert calls == ["dj"]                                        # two users, one DJ: one read
    assert mix_feed.get("soundcloud", "dj", 60) is not None


def test_6_a_busy_pool_is_not_remembered_as_the_sites_failure(monkeypatch):
    _follow()

    async def busy(source, uid, limit=10, page=1):
        raise mix_sources.SourceError(mix_sources.BUSY_TEXT)

    monkeypatch.setattr(mix_sources, "uploads", busy)

    async def go():
        mix_feed.feed("claude_test")
        await asyncio.gather(*list(mix_feed._running.values()))
        return mix_feed.feed("claude_test")

    out = asyncio.run(go())
    assert out["errors"] == {}
    assert ("soundcloud", "dj") not in mix_feed._cache or "error" not in mix_feed._cache[("soundcloud", "dj")]


def test_7_prefs_need_the_ytdlp_method_to_write():
    assert _client(NO_YTDLP).put("/api/mixes/prefs", json={"auto_download_new": True}).status_code == 403
    assert mix_follows.get_prefs("u") == {"auto_download_new": True}


def test_8_a_failed_prefs_write_leaves_no_temp_file(monkeypatch, store):
    def boom(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr(mix_follows.os, "replace", boom)
    with pytest.raises(OSError):
        mix_follows.set_prefs("claude_test", False)
    assert [p.name for p in store.iterdir()] == []


def test_11_put_error_respects_the_cache_cap(monkeypatch):
    monkeypatch.setattr(mix_feed, "CACHE_MAX", 3)
    for i in range(8):
        mix_feed.put_error("soundcloud", f"dj{i}", "down")
    mix_feed.put("soundcloud", "x", [])
    assert len(mix_feed._cache) <= 3


def test_12_the_feed_shows_the_last_30_days_per_dj_and_at_most_two_undated():
    _follow(uid="a"), _follow(uid="yt")
    today = date(2026, 11, 29)
    mix_feed.put("soundcloud", "a", [_up(1, "2026-11-25", uid="a"), _up(2, "2026-11-01", uid="a"),
                                     _up(3, "2026-10-30", uid="a"), _up(4, "2026-10-29", uid="a"), _up(5, "2025-01-01", uid="a")])
    mix_feed.put("soundcloud", "yt", [_up(i, "", uid="yt") for i in range(4)])
    rows = mix_feed.merge(mix_follows.get_follows("claude_test"), today=today)
    assert [r["title"] for r in rows if r["date"]] == ["Mix 1", "Mix 2", "Mix 3"]   # exactly 30 days back is in, 31 is out
    undated = [r for r in rows if not r["date"]]
    assert [r["title"] for r in undated] == ["Mix 0", "Mix 1"] and rows[-2:] == undated
