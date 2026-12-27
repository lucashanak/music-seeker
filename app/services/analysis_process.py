"""One lazily started child process for the audio analysis (audio_analysis/worker.py).

A plain subprocess, never a fork of the multi-threaded server. `run` blocks the calling
thread; call it from a worker thread. One job runs at a time, a listener's job ahead of
the background sweep's. The process is stopped when idle and replaced after `max_jobs`
jobs, so the native libraries' memory ratchet ends with it.
"""
import atexit
import logging
import os
import pickle
import select
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

_ROOT = str(Path(__file__).resolve().parents[2])


class AnalysisFailed(RuntimeError):
    """The analysis raised, or its process crashed, hung or was shut down."""


class AnalysisProcess:
    def __init__(self, handlers: str = "audio_analysis.dsp", timeout: float = 600.0,
                 idle: float = 300.0, max_jobs: int = 50, nice: int = 10):
        self.handlers = handlers
        self.timeout = timeout
        self.idle = idle
        self.max_jobs = max_jobs
        self.nice = nice
        self.closed = False
        self._cond = threading.Condition()
        self._busy = False
        self._foreground_waiting = 0
        self._proc: subprocess.Popen | None = None
        self._jobs = 0
        self._timer: threading.Timer | None = None
        atexit.register(self.close)

    @property
    def pid(self) -> int | None:
        proc = self._proc
        return proc.pid if proc and proc.poll() is None else None

    def open(self) -> None:
        self.closed = False

    def close(self) -> None:
        """Kill the process now; a job in progress and every waiting one fail."""
        with self._cond:
            self.closed = True
            proc, self._proc = self._proc, None
            self._cancel_timer()
            self._cond.notify_all()
        if proc:
            self._stop(proc, kill=True)

    def run(self, kind: str, *args, background: bool = False):
        request = pickle.dumps((kind, args))
        self._acquire(background)
        try:
            proc = self._ensure()
            try:
                ok, value = self._exchange(proc, request)
            except BaseException as e:
                # Whatever happened, the pipe is no longer at a message boundary.
                self._discard(proc, kill=True)
                if isinstance(e, (OSError, EOFError, pickle.UnpicklingError)):
                    raise AnalysisFailed(f"analysis process failed: {e}") from e
                raise
            self._jobs += 1
            if self.max_jobs and self._jobs >= self.max_jobs:
                self._discard(proc)
        finally:
            self._release()
        if not ok:
            raise AnalysisFailed(value)
        return value

    # ── internals ──

    def _acquire(self, background: bool) -> None:
        with self._cond:
            if not background:
                self._foreground_waiting += 1
            try:
                while not self.closed and (self._busy or (background and self._foreground_waiting)):
                    self._cond.wait()
                if self.closed:
                    raise AnalysisFailed("analysis process is shut down")
                self._busy = True
                self._cancel_timer()
            finally:
                if not background:
                    self._foreground_waiting -= 1
                    self._cond.notify_all()

    def _release(self) -> None:
        with self._cond:
            self._busy = False
            if self._proc and self.idle > 0:
                self._timer = threading.Timer(self.idle, self._reap)
                self._timer.daemon = True
                self._timer.start()
            self._cond.notify_all()

    def _cancel_timer(self) -> None:
        if self._timer:
            self._timer.cancel()
            self._timer = None

    def _reap(self) -> None:
        with self._cond:
            # A timer that fired just as a job started is not this thread's current one.
            if self._busy or self._timer is not threading.current_thread():
                return
            self._timer = None
            proc, self._proc = self._proc, None
        if proc:
            self._stop(proc)

    def _ensure(self) -> subprocess.Popen:
        with self._cond:
            if self.closed:
                raise AnalysisFailed("analysis process is shut down")
            if self._proc and self._proc.poll() is None:
                return self._proc
            self._proc = subprocess.Popen(
                [sys.executable, "-m", "audio_analysis.worker", self.handlers,
                 str(os.getpid()), str(self.nice)],
                cwd=_ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
            self._jobs = 0
            return self._proc

    def _exchange(self, proc: subprocess.Popen, request: bytes):
        deadline = time.monotonic() + self.timeout
        data = memoryview(struct.pack(">I", len(request)) + request)
        while data:
            data = data[proc.stdin.write(data):]
        fd = proc.stdout.fileno()

        def read(n: int) -> bytes:
            buf = bytearray()
            while len(buf) < n:
                left = deadline - time.monotonic()
                if left <= 0 or not select.select([fd], [], [], left)[0]:
                    raise AnalysisFailed(f"analysis timed out after {self.timeout:.0f} s")
                chunk = os.read(fd, n - len(buf))
                if not chunk:
                    raise AnalysisFailed(f"analysis process died (exit {proc.poll()})")
                buf += chunk
            return bytes(buf)

        return pickle.loads(read(struct.unpack(">I", read(4))[0]))

    def _discard(self, proc: subprocess.Popen, kill: bool = False) -> None:
        with self._cond:
            if self._proc is proc:
                self._proc = None
        self._stop(proc, kill=kill)

    @staticmethod
    def _stop(proc: subprocess.Popen, kill: bool = False) -> None:
        """End and reap the process: EOF on its stdin, SIGKILL if that is not enough."""
        if kill:
            proc.kill()
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            logger.warning("analysis process %s did not end, killing it", proc.pid)
            proc.kill()
            proc.wait()
        if not kill:
            proc.stdout.close()      # a killed one may still have a reader on this pipe
