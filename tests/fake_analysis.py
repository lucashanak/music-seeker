"""Handlers for the analysis process in tests: no essentia, but the real worker."""
import os
import sys
import time


def echo(*args):
    print("noise on stdout")                 # must not reach the protocol
    os.write(1, b"native noise\n")
    return {"args": list(args), "pid": os.getpid(), "nice": os.nice(0),
            "app_loaded": "app" in sys.modules}


def fail(*_):
    raise ValueError("bad audio")


def crash(*_):
    os._exit(7)


def sleep(seconds, log=None, tag=""):
    if log:
        with open(log, "a") as f:
            f.write(f"start {tag}\n")
    time.sleep(seconds)
    if log:
        with open(log, "a") as f:
            f.write(f"end {tag}\n")
    return os.getpid()


HANDLERS = {"echo": echo, "fail": fail, "crash": crash, "sleep": sleep}


def echo_after(path, seconds):
    time.sleep(seconds)
    return path


HANDLERS["echo_after"] = echo_after
