"""The analysis process: reads jobs from stdin, answers on stdout, one at a time.

Started by app/services/analysis_process.py as `python -m audio_analysis.worker`.
A message is a 4-byte big-endian length and a pickle. A job is (kind, args), an answer
(ok, result or error text). The handlers module is imported at the first job.
"""
import ctypes
import gc
import importlib
import logging
import os
import pickle
import struct
import sys
import threading
import time


def _read_exact(stream, n: int) -> bytes | None:
    data = stream.read(n)
    return data if len(data) == n else None


def _exit_with_parent(parent: int) -> None:
    """Idle, EOF on stdin ends this process. Busy, only this notices that the parent died."""
    while os.getppid() == parent:
        time.sleep(1.0)
    os._exit(1)


def main(handlers_module: str, parent: int, nice: int) -> None:
    # The answers get their own descriptor; whatever a native library prints goes to stderr.
    out = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    try:
        os.nice(nice)                       # streaming and transcoding win the CPU
    except OSError:
        pass
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("500")                  # out of memory, this goes before the server
    except OSError:
        pass
    threading.Thread(target=_exit_with_parent, args=(parent,), daemon=True).start()
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        libc = ctypes.CDLL("libc.so.6")
    except OSError:
        libc = None

    stdin = sys.stdin.buffer
    while True:
        head = _read_exact(stdin, 4)
        if head is None:
            return
        body = _read_exact(stdin, struct.unpack(">I", head)[0])
        if body is None:
            return
        try:
            kind, args = pickle.loads(body)
            handler = importlib.import_module(handlers_module).HANDLERS[kind]
            answer = pickle.dumps((True, handler(*args)))
        except Exception as e:
            logging.getLogger("app.services.bpm").warning("analysis raised", exc_info=True)
            answer = pickle.dumps((False, f"{type(e).__name__}: {e}"))
        out.write(struct.pack(">I", len(answer)) + answer)
        out.flush()
        gc.collect()
        if libc is not None:
            libc.malloc_trim(0)


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]))
