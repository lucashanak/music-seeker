"""BPM analysis service — ensemble detection optimized for zouk music."""

import asyncio
import contextlib
import contextvars
import itertools
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

from app.services import library, ytcache
from app.services.analysis_process import AnalysisFailed, AnalysisProcess
from app.services.player import (audio_duration, find_track_file, is_audio_response,
                                 local_transcode_cache_path, carry_local_transcode, evict_cache_dir, BPM_CACHE_MAX_BYTES,
                                 cache_navidrome_stream, raw_pinned)
from audio_analysis.dsp import (BPM_ALGO_VERSION, CAMELOT_MAP, FEATURE_VERSION,  # noqa: F401
                                ENERGY_SR, ZOUK_MAX_BPM, ZOUK_MIN_BPM, clamp01,
                                energy_from_raw, energy_value, energy_window_raw,
                                normalize_bpm, snap_to_prior, tempo_feel, _aggregate_features)

logger = logging.getLogger(__name__)

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
BPM_CACHE_FILE = DATA_DIR / "bpm_analysis.json"

_bpm_cache: dict = {}

# These threads do the file work (tags) and wait for the analysis process; the analysis
# itself runs there, one job at a time (essentia holds the interpreter, see below).
_executor = ThreadPoolExecutor(max_workers=int(os.environ.get("BPM_WORKERS", "2")))


# The library-wide feature sweep has its own threads: on the shared pool it would queue
# behind (and in front of) the analysis a listener is waiting for. Their jobs also wait at
# the back of the analysis process's queue.
_sweep_executor = ThreadPoolExecutor(max_workers=max(1, int(os.environ.get("BPM_SWEEP_WORKERS", "4"))),
                                     thread_name_prefix="bpm-sweep")


# ── Whose turn it is ─────────────────────────────────────────────────────────
# One analysis runs at a time, so the waiting is done HERE, in coroutines, and not in a
# thread pool's queue: a listener's job passes everything that waits, and a queued bulk
# job can still be moved up when a listener turns out to want that very track.
LISTENER, BULK = 0, 1


class _Rank:
    __slots__ = ("value", "moved")

    def __init__(self, value: int):
        self.value = value
        self.moved = None           # its place in line once a listener has lifted it


_rank: contextvars.ContextVar = contextvars.ContextVar("bpm_rank", default=None)


@contextlib.contextmanager
def bulk():
    """Analyses asked for inside this block (playlist scan, downloads) wait for listeners."""
    token = _rank.set(_Rank(BULK))
    try:
        yield
    finally:
        _rank.reset(token)


def _rank_value() -> int:
    rank = _rank.get()
    return LISTENER if rank is None else rank.value


class _Turns:
    """One holder; the next is the lowest (rank, arrival), read at hand-over. A lifted job
    counts as arriving when the listener asked, not when the scan queued it."""

    def __init__(self):
        self._loop = None
        self._busy = False
        self._waiting: list = []
        self._seq = itertools.count()

    async def acquire(self, rank: _Rank) -> None:
        loop = asyncio.get_running_loop()
        if loop is not self._loop:          # a new event loop (tests): nothing carries over
            self._loop, self._busy, self._waiting = loop, False, []
        if not self._busy:
            self._busy = True
            return
        item = (rank, next(self._seq), loop.create_future())
        self._waiting.append(item)
        try:
            await item[2]
        except asyncio.CancelledError:
            if item in self._waiting:
                self._waiting.remove(item)
            elif not item[2].cancelled():
                self.release()              # the turn was already ours: pass it on
            raise

    def release(self) -> None:
        while self._waiting:
            item = min(self._waiting, key=lambda w: (w[0].value, w[1] if w[0].moved is None else w[0].moved))
            self._waiting.remove(item)
            if not item[2].done():
                item[2].set_result(None)
                return
        self._busy = False


_turns = _Turns()


async def _run_in_pool(fn, *args, executor=None):
    """Run an analysis fn in a thread, when it is this caller's turn."""
    loop = asyncio.get_running_loop()
    rank = _Rank(BULK) if executor is _sweep_executor else (_rank.get() or _Rank(LISTENER))
    await _turns.acquire(rank)
    try:
        job = loop.run_in_executor(executor or _executor, fn, *args)
    except BaseException:
        _turns.release()
        raise

    def done(f):
        _turns.release()
        if not f.cancelled():
            f.exception()           # retrieved, also when the caller has gone

    job.add_done_callback(done)
    # A cancelled caller leaves; its thread runs on and keeps the turn until it ends.
    return await asyncio.shield(job)


def _load_cache() -> dict:
    if BPM_CACHE_FILE.exists():
        try:
            data = json.loads(BPM_CACHE_FILE.read_text())
            # Invalidate entries from older versions that lack beat_grid/outro_start
            return {k: v for k, v in data.items()
                    if isinstance(v, dict) and v.get("beat_grid") and v.get("outro_start") is not None
                    and v.get("algo_version") == BPM_ALGO_VERSION}
        except Exception:
            pass
    return {}


# One writer at a time: the snapshot is taken inside, so the last write holds the newest state.
_save_lock = threading.Lock()


def _save_cache():
    """Compact and atomic: a kill in the middle of a plain write left truncated JSON, which
    _load_cache reads as an empty cache. Call it from a thread (`await _save_cache_async()`).

    Encoded one entry at a time: a single json.dumps of the whole cache holds the
    interpreter from start to end (~130 ms for 4 MB), thread or not. The bytes are the same."""
    with _save_lock:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = BPM_CACHE_FILE.with_name(BPM_CACHE_FILE.name + ".tmp")
        entries = list(_bpm_cache.items())
        tmp.write_text("{" + ",".join(
            json.dumps(k) + ":" + json.dumps(v, separators=(",", ":")) for k, v in entries) + "}")
        os.replace(tmp, BPM_CACHE_FILE)


_save_dirty = False
_save_task: asyncio.Task | None = None


async def _write_while_dirty():
    global _save_dirty
    while _save_dirty:
        _save_dirty = False
        await asyncio.to_thread(_save_cache)


async def _save_cache_async():
    """Returns once a write that includes the caller's change is on disk. Calls made while
    one is being written share the next one. The writer is its own task: a cancelled
    request does not take the save with it."""
    global _save_dirty, _save_task
    _save_dirty = True
    if (_save_task is None or _save_task.done()
            or _save_task.get_loop() is not asyncio.get_running_loop()):
        _save_task = asyncio.create_task(_write_while_dirty())
    await asyncio.shield(_save_task)


async def flush_cache():
    """At shutdown: wait for a write that is still owed."""
    if (_save_task and not _save_task.done()
            and _save_task.get_loop() is asyncio.get_running_loop()):
        await asyncio.shield(_save_task)


_bpm_cache = _load_cache()


def _cache_key(name: str, artist: str) -> str:
    return f"{artist.lower().strip()}::{name.lower().strip()}"


# ── The analysis process ─────────────────────────────────────────────────────
# essentia holds the interpreter (RhythmExtractor2013: ~470 ms in one call), so a thread
# does not keep the server responsive. Both entry points below block the calling thread.

analysis = AnalysisProcess(
    timeout=float(os.environ.get("BPM_WORKER_TIMEOUT", "240")),
    idle=float(os.environ.get("BPM_WORKER_IDLE", "300")),
    max_jobs=int(os.environ.get("BPM_WORKER_MAX_JOBS", "50")),
    nice=int(os.environ.get("BPM_WORKER_NICE", "10")),
)


def _run_analysis(kind: str, *args) -> dict:
    background = threading.current_thread().name.startswith("bpm-sweep")
    return analysis.run(kind, *args, background=background)


DECODE_MAX_SECONDS = 20 * 60       # a longer AAC file is a set: a WAV of it is half a gigabyte


@contextlib.contextmanager
def _readable(file_path: str):
    """A file libsndfile opens: the file itself, or a WAV of an AAC one for the time of the
    analysis. Opus, FLAC and MP3 need none."""
    if not file_path.lower().endswith((".m4a", ".aac", ".mp4")):
        yield file_path
        return
    length = audio_duration(file_path)
    if not length or length > DECODE_MAX_SECONDS:
        raise AnalysisFailed("AAC file too long to analyse, or of unknown length")
    fd, wav = tempfile.mkstemp(prefix="ms-bpm-", suffix=".wav")
    os.close(fd)
    try:
        done = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", file_path, "-vn", wav],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if done.returncode != 0:
            raise AnalysisFailed("AAC file could not be decoded")
        yield wav
    except subprocess.TimeoutExpired as e:
        raise AnalysisFailed("AAC decoding took too long") from e
    finally:
        os.unlink(wav)


def analyze_bpm(file_path: str) -> dict:
    """The full analysis (audio_analysis.dsp.analyze_bpm), in the analysis process."""
    with _readable(file_path) as path:
        return _run_analysis("full", path)


def compute_features_only(file_path: str, bpm=None) -> dict:
    """The feature backfill (audio_analysis.dsp.compute_features_only), likewise."""
    with _readable(file_path) as path:
        return _run_analysis("features", path, bpm)


def _needs_features(entry: dict) -> bool:
    """True when a cached/fast-path entry lacks current-version audio features."""
    return isinstance(entry, dict) and entry.get("feature_version") != FEATURE_VERSION


# ── File tag read/write ──

# write_tags is read-modify-write; two writers on one file would drop the whole tag block.
_tag_write_lock = threading.Lock()

def _served_to_player(file_path: str) -> bool:
    """True when *file_path* may be under a live stream response right now.

    mutagen rewrites in place (same inode), and a FileResponse keeps its open
    descriptor for the whole body, so a write that grows the tag block lands inside
    a running response. Only two cases are recognisable: a library file pinned raw by
    the player (`raw_pinned`), and anything in ms-nav-cache, which has no pin at all.
    The router also serves a local .mp3 and any lossless request via FileResponse with
    no pin, so this check is not exhaustive; write_tags replaces the file instead of
    rewriting it, which is what protects those."""
    if raw_pinned(file_path):
        return True
    if ytcache.holds(file_path):            # the original as YouTube gave it, played by everyone
        return True
    nav_dir = os.path.realpath(os.path.join(tempfile.gettempdir(), "ms-nav-cache"))
    return os.path.realpath(file_path).startswith(nav_dir + os.sep)


def _open_tags(file_path: str):
    """Open mutagen tags for reading/writing. Returns (tags, format) or (None, None)."""
    try:
        if file_path.endswith(".flac"):
            from mutagen.flac import FLAC
            return FLAC(file_path), "flac"
        elif file_path.endswith(".opus"):
            from mutagen.oggopus import OggOpus
            return OggOpus(file_path), "flac"       # the same Vorbis comments
        elif file_path.endswith(".mp3"):
            from mutagen.easyid3 import EasyID3
            try:
                return EasyID3(file_path), "mp3"
            except Exception:
                tags = EasyID3()
                tags.filename = file_path
                return tags, "mp3"
    except Exception:
        pass
    return None, None


def read_bpm_tag(file_path: str) -> int | None:
    tags, _ = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("BPM") or tags.get("bpm")
    if val:
        try:
            return int(float(val[0]))
        except Exception:
            pass
    return None


def read_key_tag(file_path: str) -> str | None:
    """Read musical key from INITIALKEY/KEY tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    if fmt == "flac":
        val = tags.get("INITIALKEY") or tags.get("KEY") or tags.get("key")
    else:
        # EasyID3 doesn't map TKEY by default, try raw
        val = tags.get("initialkey") or tags.get("key")
    if val:
        return val[0]
    return None


def read_anchor_tag(file_path: str) -> float | None:
    """Read beat anchor (time of first beat in seconds) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("BEAT_ANCHOR") or tags.get("beat_anchor")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_intro_tag(file_path: str) -> float | None:
    """Read intro end time (first beat) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("INTRO_END") or tags.get("intro_end")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_outro_tag(file_path: str) -> float | None:
    """Read outro start time (seconds) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("OUTRO_START") or tags.get("outro_start")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_downbeat_anchor_tag(file_path: str) -> float | None:
    """Read the first-downbeat anchor (seconds) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("DOWNBEAT_ANCHOR") or tags.get("downbeat_anchor")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_time_sig_tag(file_path: str) -> int | None:
    """Read time signature (beats per bar, 3 or 4) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("TIME_SIG") or tags.get("time_sig")
    if val:
        try:
            return int(float(val[0]))
        except Exception:
            pass
    return None


def read_lufs_tag(file_path: str) -> float | None:
    """Read integrated loudness (LUFS) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("LUFS") or tags.get("lufs")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_loudness_range_tag(file_path: str) -> float | None:
    """Read loudness range (LU) from custom tag."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("LOUDNESS_RANGE") or tags.get("loudness_range")
    if val:
        try:
            return float(val[0])
        except Exception:
            pass
    return None


def read_algover_tag(file_path: str) -> int | None:
    """Read the BPM algorithm version the file was last analyzed with."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("BPM_ALGO_VER") or tags.get("bpm_algo_ver")
    if val:
        try:
            return int(val[0])
        except Exception:
            pass
    return None


def read_feature_ver_tag(file_path: str) -> int | None:
    """Read the audio-feature version the file was last analyzed with."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    val = tags.get("FEATURE_VER") or tags.get("feature_ver")
    if val:
        try:
            return int(val[0])
        except Exception:
            pass
    return None


def read_feature_tags(file_path: str) -> dict | None:
    """Read energy/danceability/brightness/key_confidence + feature_version from tags.
    Returns the feature dict only when ALL feature values + a matching version are present;
    otherwise None so the caller backfills."""
    tags, fmt = _open_tags(file_path)
    if not tags:
        return None
    fv = read_feature_ver_tag(file_path)
    if fv != FEATURE_VERSION:
        return None
    out = {}
    for field, flac_key, mp3_key in [
        ("energy", "ENERGY", "energy"),
        ("danceability", "DANCEABILITY", "danceability"),
        ("brightness", "BRIGHTNESS", "brightness"),
        ("key_confidence", "KEY_CONFIDENCE", "key_confidence"),
    ]:
        val = tags.get(flac_key) or tags.get(mp3_key)
        if not val:
            return None
        try:
            out[field] = clamp01(float(val[0]))
        except Exception:
            return None
    out["feature_version"] = FEATURE_VERSION
    return out


def write_tags(file_path: str, bpm: int = None, key: str = None,
               beat_anchor: float = None, intro_end: float = None,
               outro_start: float = None, algo_ver: int = None,
               energy: float = None, danceability: float = None,
               brightness: float = None, key_confidence: float = None,
               feature_ver: int = None, downbeat_anchor: float = None,
               time_sig: int = None, lufs: float = None,
               loudness_range: float = None):
    """Write BPM, key, beat anchor, intro end, outro start, and audio features to file tags.
    Feature tags are ADDITIVE — they never block the BPM tag write.

    The write is skipped (not queued) while the file is recognisably served to the
    player; the result still lands in `_bpm_cache`. For a pinned library file the tags
    are written by a later forced analysis or after bpm_analysis.json is lost; a file
    in ms-nav-cache never gets them. Otherwise the tags are saved into a copy that
    atomically replaces the file, so a descriptor an unpinned response already holds
    keeps the old bytes. A write that would change nothing is skipped, so the file's
    mtime (which keys the MP3 transcode cache) is left alone."""
    with _tag_write_lock:
        if _served_to_player(file_path):
            logger.info("Tag write deferred, %s is being served", file_path)
            return
        tags, fmt = _open_tags(file_path)
        if tags is None:
            return
        tmp = None
        try:
            before = {k: list(v) for k, v in tags.items()}
            if bpm is not None:
                if fmt == "flac":
                    tags["BPM"] = str(bpm)
                else:
                    tags["bpm"] = str(bpm)
            if key is not None:
                if fmt == "flac":
                    tags["INITIALKEY"] = key
                else:
                    from mutagen.easyid3 import EasyID3
                    if "initialkey" not in EasyID3.valid_keys:
                        from mutagen.id3 import TKEY
                        EasyID3.RegisterTextKey("initialkey", "TKEY")
                    tags["initialkey"] = key
            if beat_anchor is not None:
                if fmt == "flac":
                    tags["BEAT_ANCHOR"] = str(round(beat_anchor, 3))
                else:
                    # MP3: store in TXXX custom frame
                    from mutagen.easyid3 import EasyID3
                    if "beat_anchor" not in EasyID3.valid_keys:
                        from mutagen.id3 import TXXX
                        EasyID3.RegisterTXXXKey("beat_anchor", "BEAT_ANCHOR")
                    tags["beat_anchor"] = str(round(beat_anchor, 3))
            for tag_name, value in [("INTRO_END", intro_end), ("OUTRO_START", outro_start),
                                    ("ENERGY", energy), ("DANCEABILITY", danceability),
                                    ("BRIGHTNESS", brightness), ("KEY_CONFIDENCE", key_confidence),
                                    ("DOWNBEAT_ANCHOR", downbeat_anchor), ("LUFS", lufs),
                                    ("LOUDNESS_RANGE", loudness_range), ("TIME_SIG", time_sig)]:
                if value is not None:
                    if fmt == "flac":
                        tags[tag_name] = str(round(value, 3))
                    else:
                        from mutagen.easyid3 import EasyID3
                        lk = tag_name.lower()
                        if lk not in EasyID3.valid_keys:
                            from mutagen.id3 import TXXX
                            EasyID3.RegisterTXXXKey(lk, tag_name)
                        tags[lk] = str(round(value, 3))
            if feature_ver is not None:
                if fmt == "flac":
                    tags["FEATURE_VER"] = str(feature_ver)
                else:
                    from mutagen.easyid3 import EasyID3
                    if "feature_ver" not in EasyID3.valid_keys:
                        from mutagen.id3 import TXXX
                        EasyID3.RegisterTXXXKey("feature_ver", "FEATURE_VER")
                    tags["feature_ver"] = str(feature_ver)
            if algo_ver is not None:
                if fmt == "flac":
                    tags["BPM_ALGO_VER"] = str(algo_ver)
                else:
                    from mutagen.easyid3 import EasyID3
                    if "bpm_algo_ver" not in EasyID3.valid_keys:
                        from mutagen.id3 import TXXX
                        EasyID3.RegisterTXXXKey("bpm_algo_ver", "BPM_ALGO_VER")
                    tags["bpm_algo_ver"] = str(algo_ver)
            if {k: list(v) for k, v in tags.items()} == before:
                return
            tmp = os.path.join(os.path.dirname(file_path),
                               ".%s.tagtmp%s" % (os.path.basename(file_path), os.getpid()))
            # The cached MP3 is keyed by this file's mtime, which the replace changes.
            old_cache = local_transcode_cache_path(file_path)
            shutil.copy2(file_path, tmp)
            tags.save(tmp)
            os.replace(tmp, file_path)
            tmp = None
            # The audio is unchanged, so re-key the cached MP3 instead of orphaning it
            # (a stream URL in flight would otherwise flip MP3 -> raw FLAC mid-track).
            carry_local_transcode(old_cache, file_path)
        except Exception as e:
            logger.error("Failed to write tags to %s: %s", file_path, e)
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass


def _reconstruct_beat_grid(bpm: float, anchor: float, file_path: str) -> tuple[list, float]:
    """Reconstruct beat grid from BPM + anchor. Returns (beat_grid, duration)."""
    try:
        import soundfile as sf
        info = sf.info(file_path)
        duration = info.duration
    except Exception:
        duration = 300  # fallback 5 min
    beat_period = 60.0 / bpm
    grid = [round(anchor + i * beat_period, 3)
            for i in range(int((duration - anchor) / beat_period) + 1)]
    return grid, duration


def _reconstruct_downbeats(bpm: float, downbeat_anchor: float, time_sig: int,
                           duration: float) -> list:
    """Reconstruct the full-track downbeat grid from bpm + first-downbeat anchor + time
    signature (parallel to _reconstruct_beat_grid). Returns [] when inputs are missing."""
    try:
        if bpm <= 0 or downbeat_anchor is None:
            return []
        beat_period = 60.0 / bpm
        bar_period = beat_period * (time_sig or 4)
        if bar_period <= 0:
            return []
        n_bars = int((duration - downbeat_anchor) / bar_period) + 1
        return [round(downbeat_anchor + i * bar_period, 3) for i in range(max(0, n_bars))]
    except Exception:
        return []


def _analyze_or_read_tag(file_path: str) -> dict:
    """Check file tags first, run full analysis if any tag missing."""
    existing_bpm = read_bpm_tag(file_path)
    existing_key = read_key_tag(file_path)
    existing_anchor = read_anchor_tag(file_path)
    existing_intro = read_intro_tag(file_path)
    existing_outro = read_outro_tag(file_path)
    existing_ver = read_algover_tag(file_path)

    if (existing_bpm and existing_key and existing_anchor is not None
            and existing_intro is not None and existing_outro is not None
            and existing_ver == BPM_ALGO_VERSION):
        # All tags present AND analyzed by the current algorithm — fast path (BPM untouched).
        bpm = float(existing_bpm)
        camelot = CAMELOT_MAP.get(existing_key)
        beat_grid, track_duration = _reconstruct_beat_grid(bpm, existing_anchor, file_path)
        # Reconstruct downbeats from anchor + time_sig (additive; [] when tags absent).
        existing_db_anchor = read_downbeat_anchor_tag(file_path)
        existing_time_sig = read_time_sig_tag(file_path)
        downbeats = _reconstruct_downbeats(bpm, existing_db_anchor, existing_time_sig,
                                           track_duration)
        result = {
            "bpm": bpm, "confidence": 1.0,
            "raw": {"tag_bpm": existing_bpm, "tag_key": existing_key},
            "normalized": {"tag": bpm},
            "key": existing_key, "camelot": camelot,
            "beat_positions": beat_grid, "beat_grid": beat_grid,
            "intro_end": existing_intro,
            "outro_start": existing_outro,
            "downbeats": downbeats,
            "time_signature": existing_time_sig,
            "lufs": read_lufs_tag(file_path),
            "loudness_range": read_loudness_range_tag(file_path),
            "algo_version": BPM_ALGO_VERSION,
        }
        # Lazy feature backfill — never blocks/breaks the BPM fast path.
        # The tags hold the four classic features only. The felt tempo needs the onset
        # rate, which is not a tag: a file whose tags say "version 3" still has to be
        # measured once per cache entry, or its badge falls back to the folded BPM for good.
        try:
            feats = compute_features_only(file_path, bpm)
        except AnalysisFailed as e:
            # No feature_version in the result: the next request tries again.
            logger.warning("feature analysis failed for %s: %s", file_path, e)
            return result
        try:
            write_tags(file_path,
                       energy=feats.get("energy"),
                       danceability=feats.get("danceability"),
                       brightness=feats.get("brightness"),
                       key_confidence=feats.get("key_confidence"),
                       # an unmeasured energy must not get the new version stamped
                       # over the file's old ENERGY tag
                       feature_ver=FEATURE_VERSION if feats.get("energy") is not None else None)
        except Exception as e:
            logger.warning("Feature tag write failed for %s: %s", file_path, e)
        result.update(feats)
        return result

    # Need full analysis (missing tag(s))
    result = analyze_bpm(file_path)
    # Write all tags
    anchor = (result.get("beat_positions") or [None])[0]
    downbeats_out = result.get("downbeats") or []
    downbeat_anchor = downbeats_out[0] if downbeats_out else None
    write_tags(file_path,
               bpm=int(round(result["bpm"])),
               key=result.get("key"),
               beat_anchor=anchor,
               intro_end=result.get("intro_end"),
               outro_start=result.get("outro_start"),
               algo_ver=BPM_ALGO_VERSION,
               energy=result.get("energy"),
               danceability=result.get("danceability"),
               brightness=result.get("brightness"),
               key_confidence=result.get("key_confidence"),
               feature_ver=FEATURE_VERSION if result.get("energy") is not None else None,
               downbeat_anchor=downbeat_anchor,
               time_sig=result.get("time_signature"),
               lufs=result.get("lufs"),
               loudness_range=result.get("loudness_range"))
    return result


def _analyze_bulk(file_path: str) -> dict:
    """_analyze_or_read_tag for one file of many: then drop it from the page cache. In the
    same thread, so the drop cannot meet a tag write still copying the file."""
    try:
        return _analyze_or_read_tag(file_path)
    finally:
        drop_file_cache(file_path)


# ── Audio file access ──

async def _get_audio_file(song_id: str, name: str, artist: str) -> str | None:
    # find_track_file falls back to several rglobs over the NAS mount on a filename
    # miss; on the loop that freezes every in-flight response, audio streams included.
    local = await asyncio.to_thread(find_track_file, name, artist)
    if local:
        return local

    if not library.NAVIDROME_PASSWORD or not song_id:
        return await asyncio.to_thread(ytcache.find, name, artist)

    # Reuse the player's shared Navidrome stream cache (ms-nav-cache/{song_id}.mp3)
    # instead of pulling a second original-FLAC copy. Lossy 320k MP3 is transparent
    # for tempo/beat-grid/key/LUFS. Analysis only reads this file; write_tags never
    # writes into it (see _served_to_player).
    shared = await cache_navidrome_stream(song_id, lossless=False)
    if shared:
        return shared
    # Fall back to original-FLAC download if the shared MP3 build failed.

    cache_dir = os.path.join(tempfile.gettempdir(), "ms-bpm-cache")
    os.makedirs(cache_dir, exist_ok=True)
    cache_path = os.path.join(cache_dir, f"{song_id}.flac")

    if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
        return cache_path

    params = library._params(id=song_id)
    url = f"{library.NAVIDROME_URL}/rest/stream"
    try:
        async with httpx.AsyncClient(timeout=120, follow_redirects=True) as client:
            async with client.stream("GET", url, params=params) as resp:
                resp.raise_for_status()
                if not is_audio_response(resp):
                    # A Subsonic error is HTTP 200 + JSON/XML; never keep it as audio.
                    logger.error("Navidrome answered song %s with %r, not audio",
                                 song_id, resp.headers.get("content-type"))
                    return None
                with open(cache_path + ".tmp", "wb") as f:
                    async for chunk in resp.aiter_bytes(8192):
                        f.write(chunk)
        os.rename(cache_path + ".tmp", cache_path)
        evict_cache_dir(cache_dir, BPM_CACHE_MAX_BYTES)
        return cache_path
    except Exception as e:
        logger.error("Failed to stream from Navidrome for BPM analysis: %s", e)
        for p in (cache_path + ".tmp", cache_path):
            if os.path.exists(p):
                os.unlink(p)
        return None


# ── Public API ──

# Per-track locks to prevent duplicate concurrent analysis (#10 fix)
_analysis_locks: dict[str, asyncio.Lock] = {}


def drop_file_cache(path: str) -> None:
    """Tell the kernel it may forget this file's cached pages.

    The container was OOM-killed on FILE cache, not on what the analysis allocates:
    2026-11-18 the cgroup stood at 0.5 GB anonymous + 1.5 GB page cache when uvicorn was
    killed (btrfs under a memory cgroup did not reclaim the cache in time). A bulk pass
    therefore drops each file once it is done with it. It helps for library files; on
    the container's overlay /tmp it gave back only ~380 MB of 1.2 GB (measured), which
    is why the sweep does not fetch anything into /tmp at all. Best effort, never raises."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        try:
            os.fsync(fd)          # dirty pages (a file we just wrote) cannot be dropped
        except OSError:
            pass
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    except (OSError, AttributeError):
        pass
    finally:
        os.close(fd)


async def _backfill_features(entry: dict, song_id: str, name: str, artist: str,
                             save: bool = True, executor=None) -> dict:
    """Lazily enrich a cached BPM entry with audio features WITHOUT recomputing BPM.
    Only the feature fields are merged in — bpm/key/camelot/beat_grid stay untouched.
    Returns the entry now in the cache."""
    if not _needs_features(entry):
        return entry
    file_path = await _get_audio_file(song_id, name, artist)
    if not file_path:
        return entry  # can't backfill without audio — leave BPM data intact
    try:
        # AnalysisFailed propagates: nothing is merged and nothing is marked.
        feats = await _run_in_pool(compute_features_only, file_path, entry.get("bpm"), executor=executor)
    finally:
        if executor is not None:  # the sweep / a background refresh: hundreds of files in a row
            await asyncio.to_thread(drop_file_cache, file_path)
    # The analysis took seconds. A forced re-analysis or a re-download may have stored a
    # NEW entry meanwhile; putting the captured object back would resurrect the old BPM
    # and beat grid (reproduced). Merge into whatever the cache holds now.
    key = _cache_key(name, artist)
    cur = _bpm_cache.get(key)
    if cur is None:
        cur = _bpm_cache[key] = entry
    if _needs_features(cur):
        cur.update(feats)  # ONLY feature fields → never overwrites bpm/key/grid
        if save:
            await _save_cache_async()
    return cur


async def _backfill_for_request(entry: dict, song_id: str, name: str, artist: str) -> dict:
    """A listener's request never fails over the features: it has its BPM already."""
    try:
        return await _backfill_features(entry, song_id, name, artist)
    except AnalysisFailed as e:
        logger.warning("feature analysis failed for %s – %s: %s", artist, name, e)
        return entry


_sweep_state = {"running": False, "done": 0, "left": 0}


SWEEP_SAVE_EVERY = 50

_bg_backfills: set[str] = set()
_bg_tasks: set = set()
# The refresh is asked for at the moment a track starts playing. For a track that lives
# only in Navidrome it would fetch and transcode the same stream the player is fetching
# right then; started together, the cold start of that track ran into the e2e's 25 s
# limit (2026-11-18). Waiting lets the player finish first — the refresh then finds the
# shared cache file instead of building a second one.
BG_REFRESH_DELAY = 45.0


def backfill_in_background(name: str, artist: str) -> bool:
    """Refresh one cached track's audio features without anybody waiting for it.
    One task per track at a time; a track whose audio is gone is marked like in the sweep."""
    key = _cache_key(name, artist)
    entry = _bpm_cache.get(key)
    if (entry is None or not _needs_features(entry) or key in _bg_backfills
            or entry.get("features_unavailable") == FEATURE_VERSION):
        return False
    from app.services import mixes
    if mixes.is_mix(name, artist):          # a set is never analysed, like in the sweep
        return False
    _bg_backfills.add(key)

    async def run():
        try:
            if BG_REFRESH_DELAY:
                await asyncio.sleep(BG_REFRESH_DELAY)
            if not _needs_features(_bpm_cache.get(key) or {}):
                return                      # the sweep or a forced analysis got there first
            try:
                song_id = await library.find_song_id(name, artist) or ""
            except Exception:
                song_id = ""
            cur = await _backfill_features(entry, song_id, name, artist, executor=_sweep_executor)
            if _needs_features(cur):
                cur["features_unavailable"] = FEATURE_VERSION
        except Exception as e:
            logger.warning("background feature refresh failed for %s – %s: %s", artist, name, e)
        finally:
            _bg_backfills.discard(key)

    task = asyncio.create_task(run())
    _bg_tasks.add(task)
    task.add_done_callback(_bg_tasks.discard)
    return True


async def backfill_stale_features(pause: float = 0.3) -> dict:
    """Bring every cached track up to the current FEATURE_VERSION, one at a time.
    Without it a new energy formula reaches a track only when somebody plays it, and
    a playlist would show (and Smart Queue would compare) old and new values side by
    side for months. BPM, key and the beat grid are never touched.

    ONLY tracks with a file in the library. A track that exists only in Navidrome would
    have to be fetched and transcoded into /tmp first, and a sweep doing that for every
    such track is what got the container OOM-killed (2026-11-18: 752 MB of streams
    written in minutes; on the overlay /tmp even POSIX_FADV_DONTNEED gave back only a
    quarter of the page cache — measured). Those tracks are refreshed one at a time,
    when somebody plays them (`backfill_in_background`).

    A track without a library file is marked (`sweep_skipped`) so the next start does
    not walk the NAS for it again; that mark does not stop the per-play refresh."""
    if _sweep_state["running"]:
        return _sweep_state
    from app.services import mixes
    stale = [(e.get("name"), e.get("artist", "")) for e in list(_bpm_cache.values())
             if _needs_features(e) and e.get("name")
             and e.get("features_unavailable") != FEATURE_VERSION
             and e.get("sweep_skipped") != FEATURE_VERSION]
    _sweep_state.update(running=True, done=0, left=len(stale))
    width = _sweep_executor._max_workers
    counters = {"unsaved": 0}
    queue = list(reversed(stale))

    async def one(name: str, artist: str):
        entry = _bpm_cache.get(_cache_key(name, artist))
        try:
            if entry is not None and _needs_features(entry) and not mixes.is_mix(name, artist):
                # song_id "" = library files only (see the docstring).
                cur = await _backfill_features(entry, "", name, artist, save=False,
                                               executor=_sweep_executor)
                if _needs_features(cur):
                    cur["sweep_skipped"] = FEATURE_VERSION
                else:
                    _sweep_state["done"] += 1
                counters["unsaved"] += 1
        except Exception as e:
            logger.warning("feature backfill failed for %s – %s: %s", artist, name, e)
        _sweep_state["left"] -= 1

    async def worker():
        while queue and not analysis.closed:
            name, artist = queue.pop()
            await one(name, artist)
            if counters["unsaved"] >= SWEEP_SAVE_EVERY:
                counters["unsaved"] = 0
                await _save_cache_async()
            await asyncio.sleep(pause)

    try:
        await asyncio.gather(*[worker() for _ in range(width)])
    finally:
        _sweep_state["running"] = False
        if counters["unsaved"]:
            await _save_cache_async()
    logger.info("feature backfill: %d of %d tracks brought to version %d",
                _sweep_state["done"], len(stale), FEATURE_VERSION)
    return _sweep_state


# Ranks of everyone holding or awaiting a track's lock. A listener arriving lifts them all,
# so it does not wait behind a bulk job's place in the queue.
_lock_ranks: dict[str, list[_Rank]] = {}


@contextlib.asynccontextmanager
async def _track_turn(key: str):
    """The per-track lock: only one analysis at a time per track."""
    mine = _Rank(_rank_value())
    ranks = _lock_ranks.setdefault(key, [])
    for other in ranks:
        if mine.value < other.value:
            other.value, other.moved = mine.value, next(_turns._seq)
    ranks.append(mine)
    try:
        if key not in _analysis_locks:
            _analysis_locks[key] = asyncio.Lock()
        async with _analysis_locks[key]:
            token = _rank.set(mine)
            try:
                yield
            finally:
                _rank.reset(token)
    finally:
        ranks.remove(mine)


async def analyze_track(song_id: str, name: str, artist: str,
                        force: bool = False) -> dict | None:
    key = _cache_key(name, artist)
    if not force and key in _bpm_cache:
        return await _backfill_for_request(_bpm_cache[key], song_id, name, artist)

    fn = _analyze_bulk if _rank_value() == BULK else _analyze_or_read_tag
    async with _track_turn(key):
        # Re-check cache after acquiring lock (another request may have finished)
        if not force and key in _bpm_cache:
            return await _backfill_for_request(_bpm_cache[key], song_id, name, artist)

        file_path = await _get_audio_file(song_id, name, artist)
        if not file_path:
            return None

        result = await _run_in_pool(fn, file_path)
        result["name"] = name
        result["artist"] = artist
        _bpm_cache[key] = result
        await _save_cache_async()
        return result


async def analyze_playlist(playlist_id: str, force: bool = False,
                           limit: int = 0, on_progress=None) -> list[dict]:
    pl = await library.get_playlist(playlist_id)
    if not pl:
        return []

    cached_results = {}
    to_analyze = []
    for track in pl["tracks"]:
        c = get_cached_bpm(track["name"], track["artist"])
        if c and not force:
            cached_results[_cache_key(track["name"], track["artist"])] = c
        else:
            to_analyze.append(track)

    if limit:
        to_analyze = to_analyze[:limit]

    # One track at a time gets the analysis, behind any listener. analyze_track is the
    # single flight a listener asking for one of these tracks joins (and moves up).
    async def _do_one(track):
        result = await analyze_track(track["id"], track["name"], track["artist"], force=force)
        if result:
            cached_results[_cache_key(track["name"], track["artist"])] = result

    with bulk():
        await asyncio.gather(*[_do_one(t) for t in to_analyze], return_exceptions=True)

    results = []
    for track in pl["tracks"]:
        key = _cache_key(track["name"], track["artist"])
        if key in cached_results:
            results.append(cached_results[key])
    return results


def get_cached_bpm(name: str, artist: str) -> dict | None:
    return _bpm_cache.get(_cache_key(name, artist))


def get_all_cached() -> dict:
    return dict(_bpm_cache)


async def forget(name: str, artist: str) -> None:
    """Drop what was measured: it belongs to another recording."""
    if _bpm_cache.pop(_cache_key(name, artist), None) is not None:
        await _save_cache_async()


async def analyze_and_tag(file_path: str, name: str, artist: str) -> dict | None:
    """A freshly downloaded file: always analysed, as bulk work."""
    key = _cache_key(name, artist)
    with bulk():
        async with _track_turn(key):
            result = await _run_in_pool(_analyze_bulk, file_path)
            result["name"] = name
            result["artist"] = artist
            _bpm_cache[key] = result
            await _save_cache_async()
    return result
