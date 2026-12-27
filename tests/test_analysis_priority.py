"""Who is served next: order, listener before bulk, promotion, and what goes with it."""
import asyncio
import gc
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.services import bpm
from app.services.analysis_process import AnalysisFailed, AnalysisProcess, AnalysisTimeout


@pytest.fixture
def proc():
    p = AnalysisProcess("tests.fake_analysis", timeout=20, idle=60)
    yield p
    p.close()


def test_jobs_are_served_in_the_order_asked_for(proc, tmp_path):
    proc.run("echo")
    log = tmp_path / "log"
    with ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(proc.run, "sleep", 0.02, str(log), str(i)) for i in range(20)]
        for j in jobs:
            j.result(30)
    ends = [ln.split()[1] for ln in log.read_text().splitlines() if ln.startswith("end")]
    assert ends == [str(i) for i in range(20)]


# ── bpm.py: coroutine turns ──

@pytest.fixture
def lib(monkeypatch, tmp_path):
    """A library of fake files; the analysis records what ran, in what order."""
    ran, dropped, events = [], [], []
    gate = threading.Event()
    monkeypatch.setattr(bpm, "_bpm_cache", {})
    monkeypatch.setattr(bpm, "DATA_DIR", tmp_path)
    monkeypatch.setattr(bpm, "BPM_CACHE_FILE", tmp_path / "bpm_analysis.json")
    monkeypatch.setattr(bpm, "_analysis_locks", {})

    def analyze(path):
        ran.append(path)
        events.append(("start", path))
        if len(ran) == 1:
            gate.wait(10)           # the first job holds the analysis until the test lets go
        events.append(("end", path))
        return {"bpm": 90.0}

    async def audio(_id, name, _artist):
        return name

    monkeypatch.setattr(bpm, "_analyze_or_read_tag", analyze)
    monkeypatch.setattr(bpm, "_get_audio_file", audio)
    monkeypatch.setattr(bpm, "drop_file_cache", lambda p: (dropped.append(p), events.append(("drop", p))))

    async def playlist(_pid):
        return {"name": "P", "tracks": [{"id": str(i), "name": f"t{i}", "artist": "A"} for i in range(6)]}

    monkeypatch.setattr(bpm.library, "get_playlist", playlist)
    return {"ran": ran, "gate": gate, "dropped": dropped, "events": events}


async def _until(cond):
    for _ in range(500):
        if cond():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition never became true")


async def _scan_then(lib, *asks):
    scan = asyncio.create_task(bpm.analyze_playlist("p"))
    await _until(lambda: lib["ran"])
    others = []
    for ask in asks:
        others.append(asyncio.create_task(ask()))
        await asyncio.sleep(0.02)
    lib["gate"].set()
    out = await asyncio.wait_for(asyncio.gather(scan, *others), 10)
    return out


def test_a_listener_waits_for_the_one_running_job_of_a_scan(lib):
    asyncio.run(_scan_then(lib, lambda: bpm.analyze_track("", "new", "A")))
    assert lib["ran"] == ["t0", "new", "t1", "t2", "t3", "t4", "t5"]


def test_a_listener_moves_a_queued_scan_track_ahead_and_it_runs_once(lib):
    out = asyncio.run(_scan_then(lib, lambda: bpm.analyze_track("", "t4", "A")))
    assert lib["ran"] == ["t0", "t4", "t1", "t2", "t3", "t5"]
    assert out[1]["bpm"] == 90.0 and len(out[0]) == 6


def test_the_running_job_is_joined_not_repeated(lib):
    asyncio.run(_scan_then(lib, lambda: bpm.analyze_track("", "t0", "A")))
    assert lib["ran"].count("t0") == 1


def test_download_tagging_ranks_below_a_listener(lib):
    asyncio.run(_scan_then(lib, lambda: bpm.analyze_and_tag("dl1", "d1", "A"),
                           lambda: bpm.analyze_track("", "new", "A")))
    assert lib["ran"][1] == "new" and "dl1" in lib["ran"][2:]


def test_the_sweep_ranks_below_a_listener(lib):
    async def go():
        first = asyncio.create_task(bpm.analyze_track("", "first", "A"))
        await _until(lambda: lib["ran"])
        order = []
        sweep = asyncio.create_task(bpm._run_in_pool(order.append, "sweep", executor=bpm._sweep_executor))
        await asyncio.sleep(0.02)
        listener = asyncio.create_task(bpm._run_in_pool(order.append, "listener"))
        await asyncio.sleep(0.02)
        lib["gate"].set()
        await asyncio.gather(first, sweep, listener)
        return order

    assert asyncio.run(go()) == ["listener", "sweep"]


def test_a_cancelled_caller_keeps_the_turn_until_its_thread_ends(lib):
    async def go():
        running = asyncio.create_task(bpm.analyze_track("", "a", "A"))
        await _until(lambda: lib["ran"])
        waiting = asyncio.create_task(bpm.analyze_track("", "b", "A"))
        third = asyncio.create_task(bpm.analyze_track("", "c", "A"))
        await asyncio.sleep(0.02)
        running.cancel()
        waiting.cancel()
        await asyncio.sleep(0.05)
        assert lib["ran"] == ["a"]
        lib["gate"].set()
        await asyncio.wait_for(third, 10)

    asyncio.run(go())
    assert lib["ran"] == ["a", "c"]


def test_bulk_files_leave_the_page_cache_after_their_own_analysis(lib):
    lib["gate"].set()
    asyncio.run(bpm.analyze_playlist("p"))
    asyncio.run(bpm.analyze_and_tag("dl", "d", "A"))
    asyncio.run(bpm.analyze_track("", "played", "A"))
    assert lib["dropped"] == [f"t{i}" for i in range(6)] + ["dl"]   # never a track being played
    for path in lib["dropped"]:
        assert lib["events"].index(("drop", path)) == lib["events"].index(("end", path)) + 1


def test_a_cancelled_download_is_not_dropped_while_its_thread_still_works(lib):
    async def go():
        job = asyncio.create_task(bpm.analyze_and_tag("dl", "d", "A"))
        await _until(lambda: lib["ran"])
        job.cancel()
        await asyncio.sleep(0.05)
        assert lib["dropped"] == []
        lib["gate"].set()
        await _until(lambda: lib["dropped"])

    asyncio.run(go())


# ── timeout memory ──

def test_the_default_timeout_is_minutes():
    assert AnalysisProcess().timeout == 240 == bpm.analysis.timeout


def test_a_file_that_timed_out_is_left_alone_for_a_while(proc, tmp_path):
    f = tmp_path / "hang.flac"
    f.write_bytes(b"x")
    proc.run("echo")
    proc.timeout = 0.3
    with pytest.raises(AnalysisTimeout):
        proc.run("echo_after", str(f), 30)
    proc.timeout = 20
    t = time.monotonic()
    with pytest.raises(AnalysisFailed, match="timed out recently"):
        proc.run("echo_after", str(f), 0)
    assert time.monotonic() - t < 0.2 and proc.pid is None          # nothing was even started
    assert proc.run("echo_after", str(tmp_path / "other"), 0)       # other files are not affected
    f.write_bytes(b"replaced")
    import os
    os.utime(f, ns=(1, 1))
    assert proc.run("echo_after", str(f), 0)                        # a new file is tried


def test_close_between_start_and_write_is_an_analysis_failure(proc, monkeypatch):
    real = proc._ensure

    def ensure():
        p = real()
        proc.close()
        return p

    monkeypatch.setattr(proc, "_ensure", ensure)
    with pytest.raises(AnalysisFailed):
        proc.run("echo")


# ── the server's own work after a job ──

def test_no_collection_on_the_event_loop_after_a_job(monkeypatch):
    on = []
    monkeypatch.setattr(gc, "collect", lambda *a: on.append(threading.current_thread()) or 0)
    asyncio.run(bpm._run_in_pool(len, "x"))
    assert threading.main_thread() not in on


def test_saves_are_coalesced_and_the_newest_state_reaches_the_disk(monkeypatch):
    cache, written = {}, []

    def save():
        snapshot = dict(cache)
        time.sleep(0.05)
        written.append(snapshot)

    monkeypatch.setattr(bpm, "_save_cache", save)

    async def change(i):
        cache[i] = i
        await bpm._save_cache_async()
        assert i in written[-1]                 # the caller's change is on disk on return

    async def go():
        first = asyncio.create_task(change(0))
        await asyncio.sleep(0.01)
        await asyncio.gather(first, *[change(i) for i in range(1, 10)])
        cache["gone"] = 1
        caller = asyncio.create_task(bpm._save_cache_async())
        await asyncio.sleep(0.01)
        cache["late"] = 1
        late = asyncio.create_task(bpm._save_cache_async())
        await asyncio.sleep(0.01)
        late.cancel()                           # a cancelled request does not take its save along
        await caller
        await bpm.flush_cache()

    asyncio.run(go())
    assert len(written) <= 4 and written[-1] == cache


def test_a_lifted_scan_track_does_not_pass_an_earlier_listener(lib):
    asyncio.run(_scan_then(lib, lambda: bpm.analyze_track("", "new", "A"),
                           lambda: bpm.analyze_track("", "t4", "A")))
    assert lib["ran"][:3] == ["t0", "new", "t4"]
