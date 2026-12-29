"""UX review 2026-12-29, shell package: password change, failed-download text,
Clear History scope (SHELL-4, SHELL-5, SHELL-6)."""

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import auth as auth_router, downloads
from app.services import auth, downloader, jobs
from app.services.jobs import JobStatus


@pytest.fixture
def users_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(auth, "DATA_DIR", tmp_path)
    monkeypatch.setattr(auth, "USERS_FILE", tmp_path / "users.json")
    monkeypatch.setattr(auth, "_users_cache", None)
    monkeypatch.setattr(auth, "_users_cache_mtime", -1.0)
    auth_router._login_attempts.clear()

    async def _no_sleep(_s):
        return None
    monkeypatch.setattr(auth_router.asyncio, "sleep", _no_sleep)
    assert auth.create_user("alice", "alicepass1")
    assert auth.create_user("bob", "bobpass12")
    return tmp_path


def _auth_client(user: dict) -> TestClient:
    app = FastAPI()
    app.include_router(auth_router.router)
    app.dependency_overrides[auth.get_current_user] = lambda: user
    return TestClient(app)


ALICE = {"username": "alice", "is_admin": False}
ADMIN = {"username": "root", "is_admin": True}


# ── SHELL-4: change password ──

def test_own_change_requires_the_current_password(users_dir):
    c = _auth_client(ALICE)
    r = c.put("/api/users/alice/password", json={"new_password": "newpass123"})
    assert r.status_code == 403
    assert auth.login("alice", "alicepass1")          # unchanged


def test_own_change_with_a_wrong_current_password_is_403_not_401(users_dir):
    c = _auth_client(ALICE)
    r = c.put("/api/users/alice/password",
              json={"current_password": "nope", "new_password": "newpass123"})
    assert r.status_code == 403                        # a 401 would sign the client out
    assert auth.login("alice", "alicepass1")


def test_own_change_with_the_current_password_works(users_dir):
    c = _auth_client(ALICE)
    r = c.put("/api/users/alice/password",
              json={"current_password": "alicepass1", "new_password": "newpass123"})
    assert r.status_code == 200
    assert auth.login("alice", "newpass123")
    assert not auth.login("alice", "alicepass1")


def test_a_short_password_is_422_not_500(users_dir):
    c = _auth_client(ALICE)
    r = c.put("/api/users/alice/password",
              json={"current_password": "alicepass1", "new_password": "short"})
    assert r.status_code == 422
    assert "at least" in r.json()["detail"]


def test_wrong_current_passwords_are_rate_limited(users_dir):
    c = _auth_client(ALICE)
    for _ in range(auth_router._MAX_ATTEMPTS):
        assert c.put("/api/users/alice/password",
                     json={"current_password": "x", "new_password": "newpass123"}).status_code == 403
    r = c.put("/api/users/alice/password",
              json={"current_password": "alicepass1", "new_password": "newpass123"})
    assert r.status_code == 429
    assert auth.login("alice", "alicepass1")


def test_admin_resets_another_user_without_their_password(users_dir):
    c = _auth_client(ADMIN)
    r = c.put("/api/users/bob/password", json={"new_password": "resetpass9"})
    assert r.status_code == 200
    assert auth.login("bob", "resetpass9")


def test_non_admin_cannot_change_someone_else(users_dir):
    c = _auth_client(ALICE)
    r = c.put("/api/users/bob/password",
              json={"current_password": "bobpass12", "new_password": "newpass123"})
    assert r.status_code == 403
    assert auth.login("bob", "bobpass12")


# ── SHELL-5: failed-download text ──

RAW = ("Client error '401 Unauthorized' for url 'http://192.168.1.22:5030/api/v0/searches'\n"
       "For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/401")


def test_stored_httpx_error_reads_as_a_sentence():
    out = jobs.humanize_error(RAW, "slskd")
    assert "192.168" not in out and "mozilla" not in out
    assert out.startswith("Soulseek (slskd) refused the request")


def test_an_old_history_entry_is_shown_humanised():
    job = jobs.create_job(type_="track", title="A - B", url="", method="slskd",
                          fmt="flac", username="alice")
    job.status = JobStatus.FAILED
    job.error = RAW
    assert "192.168" not in job.to_dict()["error"]
    jobs._jobs.pop(job.id, None)


def test_plain_messages_stay_and_urls_go():
    assert jobs.humanize_error("No results on Soulseek", "slskd") == "No results on Soulseek"
    assert "http" not in jobs.humanize_error("Failed at http://10.0.0.1:1/x now", "")
    assert jobs.humanize_error(None) is None


def test_describe_failure_for_httpx_exceptions():
    req = httpx.Request("GET", "http://192.168.1.22:8686/api/v1/artist")
    resp = httpx.Response(503, request=req)
    e = httpx.HTTPStatusError("boom", request=req, response=resp)
    assert jobs.describe_failure(e, "lidarr").startswith("Lidarr had a problem (HTTP 503)")
    ce = httpx.ConnectError("refused", request=req)
    assert jobs.describe_failure(ce, "lidarr") == "Lidarr is not reachable — try again later."
    te = httpx.ReadTimeout("slow")
    assert "did not answer in time" in jobs.describe_failure(te, "slskd")


def test_run_download_stores_the_sentence(monkeypatch):
    job = jobs.create_job(type_="track", title="A - B", url="", method="slskd",
                          fmt="flac", username="alice")
    req = httpx.Request("GET", "http://192.168.1.22:5030/api/v0/searches")

    async def _fail(_job):
        raise httpx.HTTPStatusError(RAW, request=req, response=httpx.Response(401, request=req))
    monkeypatch.setattr(downloader, "_run_slskd", _fail)
    monkeypatch.setattr(downloader, "save_if_finished", lambda j: None)
    import asyncio
    asyncio.run(downloader.run_download(job))
    assert job.status == JobStatus.FAILED
    assert "192.168" not in job.error and "refused" in job.error
    jobs._jobs.pop(job.id, None)


# ── SHELL-6: Clear History clears only the caller's own jobs ──

def test_admin_clear_history_keeps_other_users_jobs(monkeypatch):
    monkeypatch.setattr(jobs, "_save_history", lambda: None)
    mine = jobs.create_job(type_="track", title="mine", url="", method="yt-dlp", fmt="mp3", username="root")
    theirs = jobs.create_job(type_="track", title="theirs", url="", method="yt-dlp", fmt="mp3", username="bob")
    mine.status = theirs.status = JobStatus.FAILED
    app = FastAPI()
    app.include_router(downloads.router)
    app.dependency_overrides[auth.get_current_user] = lambda: {"username": "root", "is_admin": True}
    r = TestClient(app).delete("/api/jobs")
    assert r.status_code == 200
    assert mine.id not in jobs._jobs
    assert theirs.id in jobs._jobs
    jobs._jobs.pop(theirs.id, None)
