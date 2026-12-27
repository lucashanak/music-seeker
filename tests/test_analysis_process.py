"""The analysis process: result, error, crash, hang, recycle, one at a time, shutdown."""
import asyncio
import json
import os
import signal
import subprocess
import sys
import threading
import time

import pytest

from app.services import bpm
from app.services.analysis_process import AnalysisFailed, AnalysisProcess


@pytest.fixture
def make():
    made = []

    def _make(**kw):
        p = AnalysisProcess("tests.fake_analysis", **{"timeout": 20, "idle": 60, **kw})
        made.append(p)
        return p

    yield _make
    for p in made:
        p.close()


def _gone(pid: int) -> bool:
    """Neither running nor a zombie: a reaped process has no /proc entry."""
    return not os.path.exists(f"/proc/{pid}")


def _wait(cond, seconds=10.0):
    end = time.monotonic() + seconds
    while not cond():
        assert time.monotonic() < end, "condition never became true"
        time.sleep(0.02)


def _thread(fn):
    out = {}

    def run():
        try:
            out["result"] = fn()
        except Exception as e:
            out["error"] = e

    t = threading.Thread(target=run)
    t.start()
    return t, out


def test_starts_on_first_use_and_is_reused(make):
    p = make()
    assert p.pid is None
    a = p.run("echo", "x", 2.5)
    b = p.run("echo")
    assert a["args"] == ["x", 2.5] and a["pid"] == b["pid"] == p.pid != os.getpid()
    assert a["nice"] == min(19, os.nice(0) + 10) and a["app_loaded"] is False


def test_an_analysis_that_raises_is_a_failure_and_the_process_lives(make):
    p = make()
    pid = p.run("echo")["pid"]
    with pytest.raises(AnalysisFailed, match="ValueError: bad audio"):
        p.run("fail")
    assert p.run("echo")["pid"] == pid


def test_a_crash_fails_that_job_only(make):
    p = make()
    pid = p.run("echo")["pid"]
    with pytest.raises(AnalysisFailed, match="died"):
        p.run("crash")
    assert _gone(pid)
    assert p.run("echo")["pid"] != pid


def test_killed_mid_job(make, tmp_path):
    p, log = make(), tmp_path / "log"
    t, out = _thread(lambda: p.run("sleep", 30, str(log), "a"))
    _wait(log.exists)
    pid = p.pid
    os.kill(pid, signal.SIGKILL)
    t.join(10)
    assert isinstance(out["error"], AnalysisFailed) and _gone(pid)
    assert p.run("echo")["pid"] != pid


def test_killed_while_idle_is_replaced_silently(make):
    p = make()
    pid = p.run("echo")["pid"]
    os.kill(pid, signal.SIGKILL)
    _wait(lambda: p.pid is None)
    assert p.run("echo")["pid"] != pid


def test_a_hang_times_out_and_is_killed(make):
    p = make(timeout=20)
    pid = p.run("echo")["pid"]
    p.timeout = 0.5
    with pytest.raises(AnalysisFailed, match="timed out"):
        p.run("sleep", 60)
    assert _gone(pid)
    p.timeout = 20
    assert p.run("echo")["pid"] != pid


def test_recycled_after_max_jobs(make):
    p = make(max_jobs=2)
    pids = [p.run("echo")["pid"] for _ in range(4)]
    assert pids[0] == pids[1] != pids[2] == pids[3]
    assert _gone(pids[0]) and _gone(pids[2])


def test_stopped_when_idle(make):
    p = make(idle=0.3)
    pid = p.run("echo")["pid"]
    _wait(lambda: _gone(pid))
    assert p.run("echo")["pid"] != pid


def test_one_process_one_job_at_a_time(make, tmp_path):
    p, log = make(), tmp_path / "log"
    threads = [_thread(lambda i=i: p.run("sleep", 0.2, str(log), str(i))) for i in range(4)]
    for t, _ in threads:
        t.join(20)
    assert len({out["result"] for _, out in threads}) == 1
    lines = log.read_text().split("\n")[:-1]
    assert [ln.split()[0] for ln in lines] == ["start", "end"] * 4


def test_a_listener_goes_ahead_of_the_sweep(make, tmp_path):
    p, log = make(), tmp_path / "log"
    first, _ = _thread(lambda: p.run("sleep", 1.0, str(log), "running"))
    _wait(log.exists)
    sweep = [_thread(lambda i=i: p.run("sleep", 0.05, str(log), "sweep", background=True))[0] for i in range(3)]
    time.sleep(0.2)
    listener, _ = _thread(lambda: p.run("sleep", 0.05, str(log), "listener"))
    for t in [first, listener, *sweep]:
        t.join(20)
    starts = [ln.split()[1] for ln in log.read_text().splitlines() if ln.startswith("start")]
    assert starts == ["running", "listener", "sweep", "sweep", "sweep"]


def test_close_fails_the_running_and_the_waiting_job_and_leaves_nothing(make, tmp_path):
    p, log = make(), tmp_path / "log"
    running, a = _thread(lambda: p.run("sleep", 30, str(log), "a"))
    _wait(log.exists)
    waiting, b = _thread(lambda: p.run("sleep", 30, str(log), "b"))
    time.sleep(0.2)
    pid, t0 = p.pid, time.monotonic()
    p.close()
    running.join(10)
    waiting.join(10)
    assert time.monotonic() - t0 < 5
    assert isinstance(a["error"], AnalysisFailed) and isinstance(b["error"], AnalysisFailed)
    assert _gone(pid)
    with pytest.raises(AnalysisFailed, match="shut down"):
        p.run("echo")
    p.open()
    assert p.run("echo")["pid"] != pid


@pytest.mark.parametrize("busy", [False, True])
def test_the_process_does_not_outlive_a_killed_server(busy, tmp_path):
    log = tmp_path / "log"
    script = (
        "import threading, time\n"
        "from app.services.analysis_process import AnalysisProcess\n"
        "p = AnalysisProcess('tests.fake_analysis')\n"
        "print(p.run('echo')['pid'], flush=True)\n"
        + (f"threading.Thread(target=p.run, args=('sleep', 60, {str(log)!r}), daemon=True).start()\n" if busy else "")
        + "time.sleep(60)\n")
    parent = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, text=True,
                              cwd=os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    pid = None
    for line in parent.stdout:
        if line.strip().isdigit():
            pid = int(line)
            break
    if busy:
        _wait(log.exists)
    parent.kill()
    parent.wait()
    _wait(lambda: not os.path.exists(f"/proc/{pid}") or
          open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[0] == "Z")


# ── What bpm.py does with a failure ──

def _boom(*_a, **_k):
    raise AnalysisFailed("analysis process died")


def test_a_request_keeps_its_bpm_when_the_feature_analysis_fails(monkeypatch):
    entry = {"name": "S", "artist": "A", "bpm": 90.0}
    monkeypatch.setattr(bpm, "_bpm_cache", {bpm._cache_key("S", "A"): entry})
    monkeypatch.setattr(bpm, "_save_cache", lambda: None)

    async def audio(*_):
        return "/nowhere.flac"

    monkeypatch.setattr(bpm, "_get_audio_file", audio)
    monkeypatch.setattr(bpm, "compute_features_only", _boom)
    out = asyncio.run(bpm.analyze_track("", "S", "A"))
    assert out == {"name": "S", "artist": "A", "bpm": 90.0}


def test_the_sweep_marks_nothing_when_the_analysis_fails(monkeypatch):
    entry = {"name": "S", "artist": "A", "bpm": 90.0}
    monkeypatch.setattr(bpm, "_bpm_cache", {bpm._cache_key("S", "A"): entry})
    monkeypatch.setattr(bpm, "_save_cache", lambda: None)
    monkeypatch.setattr(bpm, "_sweep_state", {"running": False, "done": 0, "left": 0})

    async def audio(*_):
        return "/nowhere.flac"

    monkeypatch.setattr(bpm, "_get_audio_file", audio)
    monkeypatch.setattr(bpm, "compute_features_only", _boom)
    asyncio.run(bpm.backfill_stale_features(pause=0))
    assert entry == {"name": "S", "artist": "A", "bpm": 90.0}


def test_the_tag_fast_path_answers_without_features(monkeypatch):
    for reader, value in {"read_bpm_tag": 90, "read_key_tag": "A minor", "read_anchor_tag": 0.5,
                          "read_intro_tag": 0.5, "read_outro_tag": 100.0,
                          "read_algover_tag": bpm.BPM_ALGO_VERSION}.items():
        monkeypatch.setattr(bpm, reader, lambda _p, v=value: v)
    wrote = []
    monkeypatch.setattr(bpm, "write_tags", lambda *a, **k: wrote.append(k))
    monkeypatch.setattr(bpm, "compute_features_only", _boom)
    out = bpm._analyze_or_read_tag("/nowhere.flac")
    assert out["bpm"] == 90.0 and "feature_version" not in out and not wrote


def test_sweep_threads_are_the_background_ones(monkeypatch):
    seen = []
    monkeypatch.setattr(bpm.analysis, "run", lambda kind, *a, background=False: seen.append((kind, background)) or {})

    async def go():
        await bpm._run_in_pool(bpm.analyze_bpm, "f")
        await bpm._run_in_pool(bpm.compute_features_only, "f", 90.0, executor=bpm._sweep_executor)

    asyncio.run(go())
    assert seen == [("full", False), ("features", True)]


def test_the_cache_file_is_the_same_bytes_as_one_dumps(monkeypatch, tmp_path):
    cache = {"ař::zouk \"x\"": {"bpm": 86.1, "beat_grid": [0.5, 1.197], "key": None}, "b::c": {}}
    monkeypatch.setattr(bpm, "_bpm_cache", cache)
    monkeypatch.setattr(bpm, "DATA_DIR", tmp_path)
    monkeypatch.setattr(bpm, "BPM_CACHE_FILE", tmp_path / "bpm_analysis.json")
    asyncio.run(bpm._save_cache_async())
    assert (tmp_path / "bpm_analysis.json").read_text() == json.dumps(cache, separators=(",", ":"))
