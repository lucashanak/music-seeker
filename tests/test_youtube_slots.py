"""YouTube extractions are capped, and a stopped one takes its child processes with it.

2026-12-25: twenty-odd yt-dlp + deno pairs at once filled the container's 3 GB limit.
"""
import asyncio
import os

import pytest

from app.services import player


@pytest.fixture
def fake_ytdlp(tmp_path, monkeypatch):
    """A `yt-dlp` that starts a child (as the real one starts deno) and logs both pids."""
    def install(body):
        exe = tmp_path / "yt-dlp"
        exe.write_text(f"#!/bin/sh\ncd {tmp_path}\n{body}\n")
        exe.chmod(0o755)
        monkeypatch.setenv("PATH", f"{tmp_path}:{os.environ['PATH']}")
        monkeypatch.setattr(player, "_yt_extract_slots", asyncio.Semaphore(player.YT_EXTRACT_PARALLEL))
        return tmp_path
    return install


def _alive(pid):
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return False


SLOW = "sleep 30 & echo $! > child\nwait"


async def _child(d):
    for _ in range(200):
        if (d / "child").exists() and (d / "child").read_text().strip():
            return int((d / "child").read_text())
        await asyncio.sleep(0.02)
    raise AssertionError("the fake yt-dlp never started")


async def _gone(pid):
    for _ in range(100):
        if not _alive(pid):
            return True
        await asyncio.sleep(0.02)
    return False


def test_no_more_than_the_cap_run_at_once(fake_ytdlp):
    d = fake_ytdlp("touch run.$$; ls run.* | wc -l >> seen; sleep 0.3; rm run.$$; printf 'v\\topus\\thttp://x/%s\\n' $$")

    async def go():
        return await asyncio.gather(*(player._ytdlp_audio(f"t{i}", 20) for i in range(10)))
    urls = asyncio.run(go())
    assert all(urls)
    assert max(int(n) for n in (d / "seen").read_text().split()) <= player.YT_EXTRACT_PARALLEL


def test_a_timeout_kills_the_child_too(fake_ytdlp):
    d = fake_ytdlp(SLOW)

    async def go():
        t0 = asyncio.get_running_loop().time()
        assert await player._ytdlp_audio("t", 1.5) is None
        assert asyncio.get_running_loop().time() - t0 < 10     # a live child held the pipes for its whole life
        assert await _gone(await _child(d))
    asyncio.run(go())


def test_a_cancelled_request_kills_it_and_frees_the_slot(fake_ytdlp):
    d = fake_ytdlp(SLOW)

    async def go():
        task = asyncio.create_task(player._ytdlp_audio("t", 30))
        pid = await _child(d)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert await _gone(pid)
        assert player._yt_extract_slots._value == player.YT_EXTRACT_PARALLEL
    asyncio.run(go())
