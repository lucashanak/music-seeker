import asyncio
import json
import os
import re
import uuid
import time
from dataclasses import dataclass, field, asdict
from enum import Enum
from pathlib import Path


class JobStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"
    CANCELLED = "cancelled"


# A failed download used to show the exception text as it was: httpx's
# "Client error '401 Unauthorized' for url 'http://192.168.1.22:5030/…' For more
# information check: https://developer.mozilla.org/…" — internal addresses, an MDN
# link, and nothing the user can act on. These turn it into a sentence. Applied
# when a job fails (describe_failure) AND when one is shown (to_dict), so entries
# already in the history read the same way.
_HTTPX_STATUS_RE = re.compile(
    r"^(?:Client|Server) error '(\d{3})[^']*' for url '([^']*)'", re.S)
_URL_RE = re.compile(r"\s*(?:For more information check:\s*)?https?://\S+", re.I)


def _service_name(url: str, method: str = "") -> str:
    u = (url or "").lower()
    if ":5030" in u or "slskd" in u:
        return "Soulseek (slskd)"
    if ":8686" in u or "lidarr" in u:
        return "Lidarr"
    if ":4533" in u or "navidrome" in u:
        return "Navidrome"
    if "spotify" in u:
        return "Spotify"
    return {"slskd": "Soulseek (slskd)", "lidarr": "Lidarr",
            "yt-dlp": "YouTube"}.get(method, "The download service")


def _status_sentence(status: int, service: str) -> str:
    if status in (401, 403):
        return f"{service} refused the request (its API key or login) — ask the admin to check Settings."
    if status == 404:
        return f"{service} answered “not found”."
    if status == 429:
        return f"{service} is rate-limiting us — try again in a few minutes."
    if status >= 500:
        return f"{service} had a problem (HTTP {status}) — try again later."
    return f"{service} rejected the request (HTTP {status})."


def humanize_error(text: str | None, method: str = "") -> str | None:
    """A stored error made readable: no URLs, no MDN link, a sentence for HTTP codes."""
    if not text:
        return text
    m = _HTTPX_STATUS_RE.match(text.strip())
    if m:
        return _status_sentence(int(m.group(1)), _service_name(m.group(2), method))
    cleaned = _URL_RE.sub("", text).strip()
    return cleaned or "Download failed."


def describe_failure(exc: BaseException, method: str = "") -> str:
    """What a job's `error` says for an exception raised while downloading."""
    try:
        import httpx
        if isinstance(exc, httpx.HTTPStatusError):
            url = str(exc.request.url) if exc.request is not None else ""
            return _status_sentence(exc.response.status_code, _service_name(url, method))
        if isinstance(exc, httpx.TimeoutException):
            url = str(exc.request.url) if getattr(exc, "_request", None) is not None else ""
            return f"{_service_name(url, method)} did not answer in time — try again later."
        if isinstance(exc, httpx.TransportError):
            url = str(exc.request.url) if getattr(exc, "_request", None) is not None else ""
            return f"{_service_name(url, method)} is not reachable — try again later."
    except ImportError:  # pragma: no cover - httpx is a hard dependency
        pass
    return humanize_error(str(exc), method) or "Download failed."


@dataclass
class Job:
    id: str
    type: str  # track, album, playlist
    title: str
    url: str
    method: str  # yt-dlp, slskd, lidarr
    format: str  # flac, mp3
    status: JobStatus = JobStatus.QUEUED
    progress: int = 0
    progress_text: str = ""
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    error: str | None = None
    playlist_name: str = ""
    playlist_tracks: list = field(default_factory=list)  # [{name, artist}]
    playlist_id: str = ""  # existing Navidrome playlist to add track to after download
    username: str = ""
    # Finished here, but the actual downloading happens elsewhere (Lidarr). The
    # status stays DONE on purpose: every filter in this module keys on the three
    # terminal statuses, and an unknown one would also make _load_history() raise
    # and drop the entire history on a rollback.
    handed_off: bool = False

    def to_dict(self) -> dict:
        d = asdict(self)
        d["status"] = self.status.value
        d.pop("playlist_tracks", None)  # don't expose large track list in API
        d["error"] = humanize_error(self.error, self.method)
        return d

    def to_history(self) -> dict:
        """What goes on disk — deliberately narrower than the API shape.

        An older image reads this file with `Job(**entry)`, where an unknown key
        raises inside the blanket `except` below and silently drops the whole
        history. Fields added after the format settled therefore stay out of it;
        `handed_off` describes a hand-off this process made, which is what the
        live panel needs and what an entry older than the process cannot claim.
        """
        d = self.to_dict()
        d.pop("handed_off", None)
        return d


MAX_CONCURRENT = 10

_jobs: dict[str, Job] = {}
_semaphore = asyncio.Semaphore(MAX_CONCURRENT)
_tasks: dict[str, asyncio.Task] = {}

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
HISTORY_FILE = DATA_DIR / "download_history.json"


def _load_history():
    """Load completed jobs from disk on startup."""
    if not HISTORY_FILE.exists():
        return
    try:
        entries = json.loads(HISTORY_FILE.read_text())
        for e in entries:
            e["status"] = JobStatus(e["status"])
            job = Job(**e)
            _jobs[job.id] = job
    except Exception:
        pass


def _save_history():
    """Persist finished jobs to disk."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    finished = [
        j.to_history() for j in _jobs.values()
        if j.status in (JobStatus.DONE, JobStatus.FAILED, JobStatus.CANCELLED)
    ]
    # Keep last 500 entries
    finished.sort(key=lambda j: j["started_at"], reverse=True)
    finished = finished[:500]
    HISTORY_FILE.write_text(json.dumps(finished))


def save_if_finished(job: Job):
    """Called after a job finishes to persist history."""
    if job.status in (JobStatus.DONE, JobStatus.FAILED, JobStatus.CANCELLED):
        _save_history()


# Load history on module import
_load_history()


def create_job(type_: str, title: str, url: str, method: str, fmt: str,
               playlist_name: str = "", playlist_tracks: list | None = None,
               playlist_id: str = "", username: str = "") -> Job:
    job_id = str(uuid.uuid4())[:8]
    job = Job(id=job_id, type=type_, title=title, url=url, method=method, format=fmt,
              playlist_name=playlist_name, playlist_tracks=playlist_tracks or [],
              playlist_id=playlist_id, username=username)
    _jobs[job_id] = job
    return job


def get_job(job_id: str) -> Job | None:
    return _jobs.get(job_id)


def get_all_jobs(username: str = "", is_admin: bool = False) -> list[dict]:
    jobs = _jobs.values()
    if username and not is_admin:
        jobs = [j for j in jobs if j.username == username]
    return [j.to_dict() for j in sorted(jobs, key=lambda j: j.started_at, reverse=True)]


def cancel_job(job_id: str, username: str = "", is_admin: bool = False) -> bool:
    job = _jobs.get(job_id)
    if not job:
        return False
    if username and not is_admin and job.username != username:
        return False
    task = _tasks.get(job_id)
    if task and not task.done():
        task.cancel()
    job.status = JobStatus.CANCELLED
    job.finished_at = time.time()
    _save_history()
    return True


def clear_history(username: str = "", is_admin: bool = False) -> int:
    """Remove finished jobs. Non-admins only clear their own."""
    to_remove = [
        jid for jid, j in _jobs.items()
        if j.status in (JobStatus.DONE, JobStatus.FAILED, JobStatus.CANCELLED)
        and (is_admin or not username or j.username == username)
    ]
    for jid in to_remove:
        del _jobs[jid]
        _tasks.pop(jid, None)
    _save_history()
    return len(to_remove)


def register_task(job_id: str, task: asyncio.Task):
    _tasks[job_id] = task


def get_semaphore() -> asyncio.Semaphore:
    return _semaphore


def update_semaphore(max_concurrent: int):
    global _semaphore, MAX_CONCURRENT
    MAX_CONCURRENT = max(1, max_concurrent)
    _semaphore = asyncio.Semaphore(MAX_CONCURRENT)


def get_retry_data(job_id: str) -> dict | None:
    """Get data needed to retry a failed job."""
    job = _jobs.get(job_id)
    if not job or job.status not in (JobStatus.FAILED, JobStatus.CANCELLED):
        return None
    return {
        "type": job.type,
        "title": job.title,
        "url": job.url,
        "method": job.method,
        "format": job.format,
        "username": job.username,
    }
