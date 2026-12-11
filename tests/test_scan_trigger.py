"""The scan request goes out as the service (admin) account.

Navidrome starts a scan only for an admin; asked as an ordinary user it answers
HTTP 200 with error 50 and scans nothing. That stayed hidden while Navidrome's file
watcher saw new files by itself, and surfaced when the app moved to another host."""
import asyncio
import hashlib
import logging

import pytest

from app.services import downloader, library


class _Resp:
    def __init__(self, payload, status=200):
        self._p, self.status_code = payload, status

    def json(self):
        return self._p


class _Client:
    calls: list = []
    answer = _Resp({"subsonic-response": {"status": "ok"}})

    def __init__(self, *a, **k):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, url, params=None, timeout=None):
        _Client.calls.append((url, dict(params or {})))
        return _Client.answer


@pytest.fixture
def scan(monkeypatch):
    _Client.calls = []
    _Client.answer = _Resp({"subsonic-response": {"status": "ok"}})
    monkeypatch.setattr(downloader.httpx, "AsyncClient", _Client)
    monkeypatch.setattr(downloader, "NAVIDROME_PASSWORD", "svc-pass")
    monkeypatch.setattr(downloader, "NAVIDROME_URL", "http://nd.test")
    monkeypatch.setattr(library, "NAVIDROME_USER", "svc")
    monkeypatch.setattr(library, "NAVIDROME_PASSWORD", "svc-pass")
    return _Client


def _run_as(creds):
    async def go():
        token = library._req_creds.set(creds)
        try:
            await downloader._trigger_navidrome_scan()
            # the caller's own binding is intact afterwards
            return library._req_creds.get()
        finally:
            library._req_creds.reset(token)
    return asyncio.run(go())


def test_a_bound_user_still_scans_as_the_service_account(scan):
    left = _run_as({"username": "plainuser", "password": "user-pass"})
    (url, p), = scan.calls
    assert url == "http://nd.test/rest/startScan"
    assert p["u"] == "svc"
    assert p["t"] == hashlib.md5(("svc-pass" + p["s"]).encode()).hexdigest()
    assert left == {"username": "plainuser", "password": "user-pass"}


def test_without_a_bound_user_it_is_the_service_account_too(scan):
    _run_as(None)
    assert scan.calls[0][1]["u"] == "svc"


def test_a_refusal_inside_http_200_is_logged(scan, caplog):
    scan.answer = _Resp({"subsonic-response": {
        "status": "failed",
        "error": {"code": 50, "message": "User is not authorized for the given operation"}}})
    with caplog.at_level(logging.WARNING, logger="musicseeker"):
        _run_as(None)
    assert any("scan refused" in r.message and "not authorized" in r.message for r in caplog.records)


def test_an_accepted_scan_logs_nothing(scan, caplog):
    with caplog.at_level(logging.WARNING, logger="musicseeker"):
        _run_as(None)
    assert not [r for r in caplog.records if "scan" in r.message.lower()]
