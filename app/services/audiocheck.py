"""Two questions about a file from a stranger: is it the same recording, and is it really lossless."""
import subprocess

import numpy as np

SAME_RECORDING = 0.20       # share of differing fingerprint bits; measured: one recording < 0.01, two songs 0.48


def _run(args: list[str]) -> bytes | None:
    try:
        done = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", *args], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=180)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout if done.returncode == 0 else None


def intact(path: str) -> bool:
    """Decodes from beginning to end without an error (FLAC carries checksums)."""
    try:
        done = subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-nostdin", "-i", path, "-map", "0:a:0", "-f", "null", "-"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return done.returncode == 0


def _fingerprint(path: str) -> np.ndarray:
    raw = _run(["-t", "150", "-i", path, "-map", "0:a:0", "-f", "chromaprint", "-fp_format", "raw", "-"])
    return np.frombuffer(raw[:len(raw or b"") // 4 * 4] if raw else b"", dtype="<u4")


def difference(a: str, b: str) -> float:
    """0 = the same sound, ~0.5 = unrelated. Tries shifts up to ~5 s: a video may start later."""
    x, y = _fingerprint(a), _fingerprint(b)
    best = 1.0
    for shift in range(-40, 41):
        p, q = (x[shift:], y) if shift >= 0 else (x, y[-shift:])
        n = min(len(p), len(q))
        if n < 80:                  # ~10 s
            continue
        bits = np.unpackbits((p[:n] ^ q[:n]).view(np.uint8))
        best = min(best, float(bits.mean()))
    return best


def cutoff(path: str, start: int = 20) -> float | None:
    """The frequency (Hz) above which the file holds nothing, None when it reaches the top,
    0 when it cannot be told.

    Lossy encoders cut the spectrum off like a knife: MP3 128k at 16 kHz, 320k at 20 kHz, AAC and
    Opus at 15-20 kHz. Real recordings fade out slowly. Hence a cliff is looked for, not a level."""
    raw = _run(["-ss", str(start), "-t", "90", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "44100", "-f", "f32le", "-"])
    x = np.frombuffer(raw or b"", dtype="<f4")
    n = 4096
    if len(x) < n * 50:
        return cutoff(path, 0) if start else 0.0
    frames = x[:len(x) // n * n].reshape(-1, n) * np.hanning(n).astype("f4")
    power = (np.abs(np.fft.rfft(frames, axis=1)) ** 2).mean(axis=0)
    step = 250
    bands = [10 * np.log10(power[int(f * n / 44100):int((f + step) * n / 44100)].mean() + 1e-12)
             for f in range(12000, 21750, step)]
    for i in range(2, len(bands) - 4):
        fall = np.mean(bands[i - 2:i]) - np.mean(bands[i + 2:i + 4])
        if fall > 18 and max(bands[i + 2:]) < np.mean(bands[i - 2:i]) - 15:
            return 12000 + i * step
    return None
