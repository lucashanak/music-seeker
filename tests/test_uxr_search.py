"""UX review 2026-12-29, Search package (SEARCH-1, SEARCH-14): server side.

SEARCH-1: Lidarr adds a whole ARTIST and searches every missing album, so a
single track must never reach it — the endpoint refuses, and a job that got the
method from defaults (add-and-download, retry) falls back to yt-dlp.
SEARCH-14: a mix link yt-dlp cannot read shows a plain sentence, not
"Mixcloud: [mixcloud] Track not found".
"""

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import downloads
from app.services import auth, downloader, jobs, mixes


def _client(monkeypatch) -> TestClient:
    app = FastAPI()
    app.include_router(downloads.router)
    app.dependency_overrides[auth.get_current_user] = lambda: {
        "username": "uxr_search_t", "allowed_formats": ["mp3", "flac"],
        "allowed_methods": ["yt-dlp", "slskd", "lidarr"], "is_admin": False}

    async def _noop(job):
        return None

    monkeypatch.setattr(downloader, "run_download", _noop)
    return TestClient(app)


@pytest.mark.parametrize("type_", ["track", "playlist", "episode", "show"])
def test_lidarr_is_refused_for_anything_but_an_artist_or_album(monkeypatch, type_):
    resp = _client(monkeypatch).post("/api/download", json={
        "url": "https://www.deezer.com/track/1", "title": "Daft Punk - Instant Crush",
        "method": "lidarr", "format": "flac", "type": type_})
    assert resp.status_code == 400
    assert "Lidarr" in resp.json()["detail"]


@pytest.mark.parametrize("type_", ["album", "artist"])
def test_lidarr_still_takes_an_album_or_artist(monkeypatch, type_):
    resp = _client(monkeypatch).post("/api/download", json={
        "url": "https://www.deezer.com/album/1", "title": "Daft Punk - Discovery",
        "method": "lidarr", "format": "flac", "type": type_})
    assert resp.status_code == 200


def _run(job, monkeypatch):
    calls = []

    async def fake_ytdlp(j):
        calls.append(("yt-dlp", j.method))
        return False

    async def fake_lidarr(j):
        calls.append(("lidarr", j.method))

    async def fake_slskd(j):
        calls.append(("slskd", j.method))
        return False

    monkeypatch.setattr(downloader, "_run_ytdlp", fake_ytdlp)
    monkeypatch.setattr(downloader, "_run_slskd", fake_slskd)
    monkeypatch.setattr(downloader, "_run_lidarr", fake_lidarr)
    asyncio.run(downloader.run_download(job))
    return calls


def test_a_track_job_with_lidarr_never_reaches_lidarr(monkeypatch):
    monkeypatch.setattr(downloader, "_may_use", lambda u, m: True)
    job = jobs.create_job(type_="track", title="Daft Punk - Instant Crush", url="",
                          method="lidarr", fmt="flac", username="uxr_search_t")
    assert _run(job, monkeypatch) == [("yt-dlp", "yt-dlp")]


def test_without_yt_dlp_a_track_job_falls_back_to_soulseek(monkeypatch):
    monkeypatch.setattr(downloader, "_may_use", lambda u, m: m != "yt-dlp")
    job = jobs.create_job(type_="track", title="Daft Punk - Instant Crush", url="",
                          method="lidarr", fmt="flac", username="uxr_search_t")
    assert _run(job, monkeypatch) == [("slskd", "slskd")]


def test_a_lidarr_only_account_gets_an_honest_failure_not_yt_dlp(monkeypatch):
    monkeypatch.setattr(downloader, "_may_use", lambda u, m: False)
    job = jobs.create_job(type_="track", title="Daft Punk - Instant Crush", url="",
                          method="lidarr", fmt="flac", username="uxr_search_t")
    assert _run(job, monkeypatch) == []
    assert job.status == jobs.JobStatus.FAILED


def test_may_use_reads_the_accounts_methods(monkeypatch):
    monkeypatch.setattr(auth, "_load_users", lambda: {
        "a": {"allowed_methods": ["lidarr"]}, "b": {}})
    assert downloader._may_use("a", "yt-dlp") is False
    assert downloader._may_use("b", "yt-dlp") is True


def test_an_album_job_with_lidarr_still_goes_to_lidarr(monkeypatch):
    job = jobs.create_job(type_="album", title="Daft Punk - Discovery", url="",
                          method="lidarr", fmt="flac", username="uxr_search_t")
    assert _run(job, monkeypatch) == [("lidarr", "lidarr")]


# ── SEARCH-14 ──

@pytest.mark.parametrize("raw", [
    "[mixcloud] Track not found",
    "[mixcloud] four-tet: Unable to download JSON metadata: HTTP Error 404: Not Found",
    "[soundcloud] x: This track is private",
])
def test_a_missing_mix_reads_as_one_plain_sentence(raw):
    text = mixes.info_error_text("mixcloud", raw)
    assert text == "This mix wasn't found on Mixcloud — it may be private or removed."
    assert "[" not in text


def test_another_failure_keeps_its_reason_without_the_extractor_tag():
    text = mixes.info_error_text("soundcloud", "[soundcloud] Connection reset by peer")
    assert text == "SoundCloud: Connection reset by peer"


@pytest.mark.parametrize("raw", [
    "[mixcloud] x: Unable to download JSON metadata: HTTP Error 503: Service Unavailable (caused by <HTTPError 503: Service Unavailable>)",
    "[soundcloud] x: Unable to download webpage: HTTP Error 502: Bad Gateway",
])
def test_a_site_in_trouble_is_not_a_missing_mix(raw):
    text = mixes.info_error_text("mixcloud", raw)
    assert text == "Mixcloud is having trouble right now — try again in a few minutes."


@pytest.mark.parametrize("raw", [
    "Postprocessing: ffprobe and ffmpeg not found. Please install or provide the path using --ffmpeg-location",
    "ffprobe not found",
    "[soundcloud] x: Unable to download webpage: Host not found",
])
def test_our_own_trouble_keeps_its_reason(raw):
    text = mixes.info_error_text("soundcloud", raw)
    assert text.startswith("SoundCloud: ") and "not found" in text and "removed" not in text


def test_a_removed_video_is_still_a_missing_mix():
    assert "wasn't found on YouTube" in mixes.info_error_text("youtube", "[youtube] abc: Video unavailable. This video has been removed")


def test_fetch_info_raises_the_plain_text(monkeypatch):
    async def fake_run(cmd, timeout):
        return 1, "", "ERROR: [mixcloud] Track not found\n"

    monkeypatch.setattr(mixes, "_run_capture", fake_run)
    with pytest.raises(ValueError) as ei:
        asyncio.run(mixes.fetch_info("https://www.mixcloud.com/NTSRadio/four-tet-16th-january-2017/"))
    assert str(ei.value) == "This mix wasn't found on Mixcloud — it may be private or removed."
