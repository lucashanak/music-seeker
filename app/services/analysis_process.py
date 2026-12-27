"""One lazily started child process for the audio analysis (audio_analysis/worker.py).

A plain subprocess, never a fork of the multi-threaded server. `run` blocks the calling
thread; call it from a worker thread. One job runs at a time, in the order asked for, a
listener's job ahead of background ones. The process is stopped when idle and replaced after `max_jobs`
jobs, so the native libraries' memory ratchet ends with it.
"""
import atexit
import itertools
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


class AnalysisTimeout(AnalysisFailed):
    """The analysis took too long; its file is left alone for a while."""


class AnalysisProcess:
    def __init__(self, handlers: str = "audio_analysis.dsp", timeout: float = 240.0,
                 idle: float = 300.0, max_jobs: int = 50, nice: int = 10,
                 timeout_memory: float = 3600.0):
        self.handlers = handlers
        self.timeout = timeout
        self.idle = idle
        self.max_jobs = max_jobs
        self.nice = nice
        self.timeout_memory = timeout_memory
        # (path, mtime) -> until when a file that hung the analysis is refused. Memory only.
        self._timed_out: dict[tuple, float] = {}
        self.closed = False
        self._cond = threading.Condition()
        self._busy = False
        self._waiting: set[tuple[int, int]] = set()   # tickets: (rank, arrival)
        self._ticket = itertools.count()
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
            file = self._file_key(args)
            if self._timed_out.get(file, 0) > time.monotonic():
                raise AnalysisFailed(f"not retried yet, it timed out recently: {file[0]}")
            proc = self._ensure()
            try:
                ok, value = self._exchange(proc, request)
            except BaseException as e:
                # Whatever happened, the pipe is no longer at a message boundary.
                self._discard(proc, kill=True)
                if isinstance(e, AnalysisTimeout) and file:
                    self._timed_out[file] = time.monotonic() + self.timeout_memory
                # ValueError: close() shut the pipe under this thread.
                if isinstance(e, (OSError, ValueError, EOFError, pickle.UnpicklingError)):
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

    @staticmethod
    def _file_key(args) -> tuple | None:
        if not args or not isinstance(args[0], str):
            return None
        try:
            return args[0], os.stat(args[0]).st_mtime_ns
        except OSError:
            return args[0], 0

    def _acquire(self, background: bool) -> None:
        # A ticket, not a bare wait: the thread that just finished a job comes back for
        # the next one before a woken thread runs, and would pass it every time.
        with self._cond:
            ticket = (int(background), next(self._ticket))
            self._waiting.add(ticket)
            try:
                while not self.closed and (self._busy or ticket != min(self._waiting)):
                    self._cond.wait()
                if self.closed:
                    raise AnalysisFailed("analysis process is shut down")
                self._busy = True
                self._cancel_timer()
            finally:
                self._waiting.discard(ticket)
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
                    raise AnalysisTimeout(f"analysis timed out after {self.timeout:.0f} s")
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
