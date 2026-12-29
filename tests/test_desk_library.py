"""GET /api/desk/library — the DJ desk's whole-library pool."""

import gzip
import json
import time

import pytest

from app.services import desklib, mixes


def entry(name, artist, **over):
    e = {"name": name, "artist": artist, "bpm": 84.0, "tempo_feel": 84.0, "camelot": "8A",
         "energy": 0.4, "feature_version": 5, "confidence": 0.9, "key_confidence": 0.7,
         "beat_grid": [0.1] * 400}
    e.update(over)
    return e


def put(root, *parts):
    p = root.joinpath(*parts)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x")
    return p


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    desklib._walks.clear()
    monkeypatch.setattr(mixes, "_registry", {})


def rows(music, user, entries):
    data = json.loads(desklib.library_payload(str(music), user, entries, False))
    return data, [dict(zip(data["fields"], r)) for r in data["rows"]]


def test_only_the_callers_own_files(tmp_path):
    put(tmp_path, "me", "Mine", "Album", "Song.flac")
    put(tmp_path, "other", "Theirs", "Album", "Secret.flac")
    data, got = rows(tmp_path, "me", [entry("Song", "Mine"), entry("Secret", "Theirs"),
                                      entry("Gone", "Mine")])
    assert [r["name"] for r in got] == ["Song"]
    assert "Secret" not in json.dumps(data)


def test_matches_the_downloader_file_names_and_shape(tmp_path):
    put(tmp_path, "me", "AC_DC", "Unknown Album", "What_ Now.mp3")
    data, got = rows(tmp_path, "me", [entry("What? Now", "AC/DC")])
    assert got == [{"name": "What? Now", "artist": "AC/DC", "bpm": 84.0, "tempo_feel": 84.0,
                    "camelot": "8A", "energy": 0.4, "feature_version": 5, "confidence": 0.9,
                    "key_confidence": 0.7, "duration_ms": None}]
    assert data["fields"] == desklib.FIELDS


def test_a_leading_track_number_still_matches_and_the_rest_is_counted(tmp_path):
    put(tmp_path, "me", "A", "B", "03 - Intro.flac")
    put(tmp_path, "me", "A", "B", "04. Outro.mp3")
    put(tmp_path, "me", "A", "B", "1999.flac")
    put(tmp_path, "me", "A", "B", "Never analysed.flac")
    data, got = rows(tmp_path, "me", [entry("Intro", "A"), entry("Outro", "A"), entry("1999", "A")])
    assert sorted(r["name"] for r in got) == ["1999", "Intro", "Outro"]
    assert (data["files"], data["unmatched"]) == (4, 1)


def test_unknown_energy_stays_null(tmp_path):
    for n in ("None", "Old"):
        put(tmp_path, "me", "A", "B", f"{n}.flac")
    _, got = rows(tmp_path, "me", [entry("None", "A", energy=None),
                                   entry("Old", "A", energy=0.7, feature_version=2)])
    assert [r["energy"] for r in got] == [None, None]


def test_mixes_and_tracks_without_bpm_are_excluded(tmp_path, monkeypatch):
    put(tmp_path, "me", "Dj", "DJ Sets", "Sunday.m4a")
    registered = put(tmp_path, "me", "Dj2", "Elsewhere", "Set.m4a")
    put(tmp_path, "me", "A", "B", "Unmeasured.flac")
    monkeypatch.setattr(mixes, "_registry", {mixes._key("Set", "Dj2"): {"path": str(registered)}})
    _, got = rows(tmp_path, "me", [entry("Sunday", "Dj"), entry("Set", "Dj2"),
                                   entry("Unmeasured", "A", bpm=None)])
    assert got == []


def test_hidden_scratch_and_odd_user_names(tmp_path):
    put(tmp_path, "me", ".mix-dl", "x", "Song.flac")
    put(tmp_path, "me", "A", "B", "Song.flac")
    assert rows(tmp_path, "me.", [entry("Song", "A")])[1] == []
    assert len(rows(tmp_path, "me", [entry("Song", "A"), entry("song", "a")])[1]) == 1


def test_large_cache_timing(tmp_path):
    entries = []
    for i in range(5000):
        put(tmp_path, "me", f"Artist {i % 400}", "Album", f"Track number {i}.flac")
        entries.append(entry(f"Track number {i}", f"Artist {i % 400}"))
    entries += [entry(f"Elsewhere {i}", "Nobody") for i in range(3000)]
    t = time.perf_counter()
    body = desklib.library_payload(str(tmp_path), "me", entries, True)
    cold = time.perf_counter() - t
    t = time.perf_counter()
    desklib.library_payload(str(tmp_path), "me", entries, True)
    warm = time.perf_counter() - t
    raw = gzip.decompress(body)
    print(f"\n5000 own of 8000 cached: cold {cold * 1000:.0f} ms, warm {warm * 1000:.0f} ms, "
          f"{len(raw)} B json, {len(body)} B gzip")
    assert len(json.loads(raw)["rows"]) == 5000
    assert cold < 5.0 and warm < 2.0 and len(raw) < 600_000


def test_endpoint_needs_a_login_and_answers_gzip(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import create_app
    from app.services import auth, bpm
    from app.dependencies import bind_navidrome_creds
    put(tmp_path, "me", "A", "B", "Song.flac")
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    monkeypatch.setattr(bpm, "_bpm_cache", {"a::song": entry("Song", "A")})
    app = create_app()
    client = TestClient(app)
    assert client.get("/api/desk/library").status_code in (401, 403)
    app.dependency_overrides[auth.get_current_user] = lambda: {"username": "me"}
    app.dependency_overrides[bind_navidrome_creds] = lambda: {"username": "me"}
    r = client.get("/api/desk/library")
    assert r.status_code == 200 and r.headers["content-encoding"] == "gzip"
    assert r.json()["rows"][0][0] == "Song"
