"""Playlist tracks carry a clean ISRC, so an exported playlist can be matched
exactly on another service (Spotify via a transfer site)."""
from app.services.library import _isrc


def test_first_real_code_is_taken():
    assert _isrc({"isrc": ["GBUM71906198", "USSM10412564"]}) == "GBUM71906198"


def test_hyphens_are_dropped_and_case_folded():
    assert _isrc({"isrc": ["nl-1vu-19-01178"]}) == "NL1VU1901178"


def test_store_ids_are_not_codes():
    assert _isrc({"isrc": ["qobuz_4081373"]}) == ""
    assert _isrc({"isrc": ["qobuz_4081373", "FRX201771172"]}) == "FRX201771172"


def test_missing_or_plain_string():
    assert _isrc({}) == ""
    assert _isrc({"isrc": None}) == ""
    assert _isrc({"isrc": "USAT20801524"}) == "USAT20801524"


def test_an_odd_scalar_does_not_break_the_playlist():
    assert _isrc({"isrc": 12345}) == ""
