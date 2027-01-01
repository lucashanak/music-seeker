"""One spelling per track, and audio we already hold stays playable.

Both come from the same production run (2026-11-05): a Czech album arrived with its
titles in two different Unicode spellings inside one playlist, and a block of sixteen
tracks answered 404 while the audio pipeline itself was healthy minutes later.
"""
import asyncio
import os
import unicodedata

from app.services import player, ytcache


NFC_NAME = "Divoká"
NFD_NAME = unicodedata.normalize("NFD", NFC_NAME)


def test_the_two_spellings_of_a_title_are_one_cache_key():
    assert NFD_NAME != NFC_NAME, "the fixture must really be two different strings"
    assert player._cache_key(NFD_NAME, "Vesna") == player._cache_key(NFC_NAME, "Vesna")


def test_the_two_spellings_are_one_downloaded_file():
    assert ytcache.base(NFD_NAME, "Vesna") == ytcache.base(NFC_NAME, "Vesna")


def test_a_decomposed_title_is_folded_before_anything_looks_for_it(monkeypatch):
    """The library on disk is precomposed throughout, so a glob built from the
    decomposed spelling finds nothing and the track falls through to YouTube."""
    seen = []

    def fake_local(name, artist):
        seen.append(name)
        return {"source": "local", "path": "/music/x.flac"}
    monkeypatch.setattr(player, "_resolve_local_file", fake_local)
    player._url_cache.clear()

    asyncio.run(player.resolve_stream(NFD_NAME, "Vesna"))
    assert seen == [NFC_NAME]


def test_an_empty_cache_file_is_not_offered(tmp_path, monkeypatch):
    """A download killed half-way leaves a zero-byte file; serving it is silence."""
    monkeypatch.setattr(ytcache.tempfile, "gettempdir", lambda: str(tmp_path))
    os.makedirs(ytcache.folder())
    assert ytcache.find("Podzim", "Vesna") is None
    path = ytcache.base("Podzim", "Vesna") + ".opus"
    open(path, "wb").close()
    assert ytcache.find("Podzim", "Vesna") is None
    with open(path, "wb") as f:
        f.write(b"audio")
    assert ytcache.find("Podzim", "Vesna") == path
