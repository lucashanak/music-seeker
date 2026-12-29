"""LIBRARY-5: a user's revoked Spotify token is a named 409, not a 500 with a traceback."""
import asyncio

import httpx
import pytest
from fastapi import HTTPException

from app.routers import spotify as router


def _status_error(status, body, host="accounts.spotify.com"):
    req = httpx.Request("POST", f"https://{host}/api/token")
    return httpx.HTTPStatusError("x", request=req, response=httpx.Response(status, text=body, request=req))


async def _raise(exc):
    raise exc


async def _ok():
    return {"playlists": []}


def test_a_revoked_token_answers_409_with_a_reason():
    err = _status_error(400, '{"error":"invalid_grant","error_description":"Refresh token revoked"}')
    with pytest.raises(HTTPException) as e:
        asyncio.run(router._user_data(_raise(err)))
    assert e.value.status_code == 409
    assert "revoked" in e.value.detail and "Settings" in e.value.detail


def test_another_refusal_is_a_502_not_a_500():
    with pytest.raises(HTTPException) as e:
        asyncio.run(router._user_data(_raise(_status_error(503, "busy", "api.spotify.com"))))
    assert e.value.status_code == 502


def test_a_good_answer_passes_through():
    assert asyncio.run(router._user_data(_ok())) == {"playlists": []}


def test_the_latch_still_reaches_the_global_503_handler():
    from app.services import spotify as svc
    with pytest.raises(svc.SpotifyUnavailable):
        asyncio.run(router._user_data(_raise(svc.SpotifyUnavailable("premium"))))
