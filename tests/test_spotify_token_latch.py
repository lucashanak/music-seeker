"""A refused Spotify token request: what switches the API off for everybody, and what must not."""
import asyncio

import httpx
import pytest

from app.services import spotify

PREMIUM = '{"error":"x","error_description":"Active premium subscription required for the owner of the app."}'
REVOKED = '{"error":"invalid_grant","error_description":"Refresh token revoked"}'
BAD_CLIENT = '{"error":"invalid_client"}'


@pytest.fixture
def token(monkeypatch):
    monkeypatch.setattr(spotify, "_api_disabled", {}, raising=False)
    monkeypatch.setattr(spotify, "_api_disabled_until", 0.0, raising=False)
    monkeypatch.setattr(spotify, "_api_disabled_reason", "", raising=False)
    monkeypatch.setattr(spotify, "SPOTIFY_CLIENT_ID", "ours")
    monkeypatch.setattr(spotify, "_token_cache", {})
    real = httpx.AsyncClient

    def answer(status, body):
        transport = httpx.MockTransport(lambda request: httpx.Response(status, text=body))
        monkeypatch.setattr(spotify.httpx, "AsyncClient", lambda: real(transport=transport))
    return answer


def test_the_account_wording_latches_on_a_user_token(token):
    token(400, PREMIUM)
    with pytest.raises(spotify.SpotifyUnavailable):
        asyncio.run(spotify.get_user_token({"refresh_token": "r"}))
    assert not spotify.api_available()


def test_one_users_revoked_token_does_not_latch(token):
    token(400, REVOKED)
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(spotify.get_user_token({"refresh_token": "r"}))
    assert spotify.api_available()


def test_a_refused_app_token_latches(token):
    token(400, BAD_CLIENT)
    with pytest.raises(spotify.SpotifyUnavailable):
        asyncio.run(spotify.get_app_token())
    assert not spotify.api_available()


def test_a_users_own_bad_client_id_does_not_latch(token):
    token(400, BAD_CLIENT)
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(spotify.get_app_token({"client_id": "theirs"}))
    assert spotify.api_available()


def test_a_server_error_does_not_latch(token):
    token(503, "busy")
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(spotify.get_app_token())
    assert spotify.api_available()


def test_a_good_answer_still_gives_the_token(token):
    token(200, '{"access_token":"t","expires_in":3600}')
    assert asyncio.run(spotify.get_app_token()) == "t"


THEIRS = {"client_id": "theirs", "client_secret": "s", "refresh_token": "r"}


@pytest.fixture
def by_app(token, monkeypatch):
    """Answers per client id: a refused token, a refused API call, or a working app."""
    refused: dict[str, tuple[str, int, str]] = {}
    real = httpx.AsyncClient

    def handle(request):
        if request.url.host == "accounts.spotify.com":
            cid = httpx.QueryParams(request.content.decode())["client_id"]
            where, status, body = refused.get(cid, ("", 200, ""))
            if where == "token":
                return httpx.Response(status, text=body)
            return httpx.Response(200, json={"access_token": cid, "expires_in": 3600})
        where, status, body = refused.get(request.headers["Authorization"].split()[1], ("", 200, ""))
        return httpx.Response(status, text=body) if where == "api" else httpx.Response(200, json={"ok": 1})

    monkeypatch.setattr(spotify.httpx, "AsyncClient", lambda: real(transport=httpx.MockTransport(handle)))
    return refused


@pytest.mark.parametrize("how", [("token", 400, BAD_CLIENT), ("api", 403, PREMIUM)])
def test_a_refused_server_app_leaves_a_users_own_app_working(by_app, how):
    by_app["ours"] = how
    with pytest.raises(spotify.SpotifyUnavailable):
        asyncio.run(spotify.spotify_get("search"))
    assert asyncio.run(spotify.spotify_get("me/playlists", user=True, creds=THEIRS)) == {"ok": 1}
    assert not spotify.api_available() and spotify.api_available(THEIRS)
    assert spotify.api_status()["reason"]


@pytest.mark.parametrize("how", [("token", 400, PREMIUM), ("api", 403, PREMIUM)])
def test_a_users_own_app_without_premium_leaves_the_server_app_working(by_app, how):
    by_app["theirs"] = how
    with pytest.raises(spotify.SpotifyUnavailable):
        asyncio.run(spotify.spotify_get("me/playlists", user=True, creds=THEIRS))
    assert asyncio.run(spotify.spotify_get("search")) == {"ok": 1}
    assert spotify.api_status()["available"] and not spotify.api_available(THEIRS)
    by_app.clear()   # the latch holds without asking again
    with pytest.raises(spotify.SpotifyUnavailable):
        asyncio.run(spotify.spotify_get("me/playlists", user=True, creds=THEIRS))
