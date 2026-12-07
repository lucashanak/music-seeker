"""Atomic JSON cache files written off the event loop.

The recommendation caches (cooccur.json, musicmeta.json, ytmusic_reco.json)
are hours of rate-limited lookups and reach several MB. `save()` takes a
SHALLOW snapshot on the loop — the caches replace their values, never mutate
them in place, so the snapshot cannot change under the thread — and serialises
and writes it in a worker thread.

What the thread buys, honestly: the write, the fsync and the rename no longer
block the loop. `json.dumps` (the C encoder) holds the GIL while it runs, so
the loop still pauses for the serialisation itself — measured ~41 ms for a
4.9 MB dict. Flushes are per fill (YT Music: at most one per PACE), not per
request.

Writes are atomic (temp file in the same directory, fsync, `os.replace`): a
crash mid-write leaves the previous file. One write at a time per file, and a
snapshot older than one already written is skipped instead of overwriting it.
"""

import asyncio
import json
import os
import tempfile
import threading
from pathlib import Path


class AtomicJsonFile:
    def __init__(self, prefix: str):
        self.prefix = prefix
        self._lock = threading.Lock()
        self._seq = 0
        self._written = 0

    def _next(self) -> int:
        self._seq += 1
        return self._seq

    def _write(self, path: Path, data: dict, seq: int) -> bool:
        with self._lock:
            if seq <= self._written:
                return False  # a newer snapshot is already on disk
            path.parent.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(data, separators=(",", ":"))
            fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=self.prefix, suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(payload)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            self._written = seq
            return True

    async def save(self, path: Path, data: dict) -> None:
        """Snapshot on the loop, serialise and write in a thread."""
        seq = self._next()
        snapshot = dict(data)
        await asyncio.to_thread(self._write, path, snapshot, seq)
