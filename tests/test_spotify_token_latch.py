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
    monkeypatch.setattr(spotify, "_api_disabled_until", 0.0)
    monkeypatch.setattr(spotify, "_api_disabled_reason", "")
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
