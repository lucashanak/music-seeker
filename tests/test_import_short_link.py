"""spotify.link addresses: followed hop by hop, and never to a host of somebody's choosing."""
import asyncio

import httpx
import pytest

from app.services import playlist_import as pi

PL = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"


@pytest.fixture
def web(monkeypatch):
    asked, answers = [], {}
    real = httpx.AsyncClient

    def handle(req):
        asked.append(str(req.url))
        return answers.get(str(req.url)) or httpx.Response(404)
    monkeypatch.setattr(pi.httpx, "AsyncClient",
                        lambda **kw: real(transport=httpx.MockTransport(handle), **kw))
    return asked, answers


def _expand(url):
    return asyncio.run(pi.expand_short_link(url))


def test_a_redirect_names_the_playlist(web):
    asked, answers = web
    answers["https://spotify.link/AbC1"] = httpx.Response(307, headers={"location": PL + "?si=x"})
    assert _expand("Listen: https://spotify.link/AbC1") == PL
    assert asked == ["https://spotify.link/AbC1"]


def test_the_page_may_name_it_instead(web):
    web[1]["https://spotify.link/AbC1"] = httpx.Response(200, text=f'<a href="{PL}">Open</a>')
    assert _expand("spotify.link/AbC1") == PL


def test_a_second_short_host_is_followed(web):
    web[1]["https://spotify.link/AbC1"] = httpx.Response(302, headers={"location": "https://spotify.app.link/zz"})
    web[1]["https://spotify.app.link/zz"] = httpx.Response(302, headers={"location": PL})
    assert _expand("https://spotify.link/AbC1") == PL


@pytest.mark.parametrize("target", ["http://192.168.1.22:4533/x", "https://evil.example/x", "http://spotify.link/x", "file:///etc/passwd"])
def test_no_other_host_is_asked(web, target):
    asked, answers = web
    answers["https://spotify.link/AbC1"] = httpx.Response(302, headers={"location": target})
    with pytest.raises(pi.ImportNotFound):
        _expand("https://spotify.link/AbC1")
    assert asked == ["https://spotify.link/AbC1"]


def test_a_loop_ends(web):
    asked, answers = web
    answers["https://spotify.link/AbC1"] = httpx.Response(302, headers={"location": "https://spotify.link/AbC1"})
    with pytest.raises(pi.ImportNotFound):
        _expand("https://spotify.link/AbC1")
    assert len(asked) == 3


@pytest.mark.parametrize("url", [PL, "https://notspotify.link/x", "https://evil.example/?u=1"])
def test_other_addresses_are_not_asked_at_all(web, url):
    assert _expand(url) == url
    assert web[0] == []


@pytest.mark.parametrize("status", [429, 503])
def test_a_refusal_is_not_a_missing_playlist(web, status):
    web[1]["https://spotify.link/AbC1"] = httpx.Response(status)
    with pytest.raises(pi.ImportUnavailable):
        _expand("https://spotify.link/AbC1")


def test_an_escaped_address_in_the_page_is_read(web):
    web[1]["https://spotify.link/AbC1"] = httpx.Response(200, text='{"u":"' + PL.replace("/", "\\/") + '"}')
    assert _expand("spotify.link/AbC1") == PL


def test_a_short_link_to_a_song_is_a_list_of_one(web, monkeypatch):
    web[1]["https://spotify.link/AbC1"] = httpx.Response(302, headers={"location": "https://open.spotify.com/track/abc"})

    async def text(t, creds=None):
        assert t == "https://open.spotify.com/track/abc"
        return {"tracks": [{"name": "Song", "artist": "A", "image": "i"}]}
    monkeypatch.setattr(pi, "import_from_text", text)
    d = asyncio.run(pi.import_from_url("https://spotify.link/AbC1"))
    assert (d["kind"], d["name"], d["total"], d["truncated"]) == ("track", "Song", 1, False)


def test_a_full_address_beside_a_short_one_wins(web, monkeypatch):
    async def embed(kind, pid):
        return {"name": pid, "image": "", "tracks": [{"name": "x"}], "truncated": False, "via": "embed"}
    monkeypatch.setattr(pi, "_spotify_embed_import", embed)
    monkeypatch.setattr(pi.spotify, "api_available", lambda c: False)
    d = asyncio.run(pi.import_from_url(PL + " https://spotify.link/AbC1"))
    assert d["id"] == "37i9dQZF1DXcBWIGoYBM5M" and web[0] == []
