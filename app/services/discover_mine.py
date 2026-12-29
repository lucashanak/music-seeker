"""Discover's personal part: chips from the genres of the user's own liked songs, tracks
picked from those genres' cached pages, and new releases of followed artists.

The chips are read from caches only — the tag-vector cache (tagvec) and the known-term set the tag
pages can mine (musicmeta.tag_may_mine). Nothing here calls Last.fm, MusicBrainz,
Deezer or YouTube Music, so opening Discover costs no request to anyone: a liked song
whose tags were never fetched simply does not count until the reco engine's
background worker has met it.
"""

import datetime
import random

from app.services import musicmeta, radio, tagvec

# A song votes for its first few tags only: the tail of a tag list is noise
# ("seen live", a label name) and would outvote the genre on a long list of likes.
TAGS_PER_TRACK = 5


def liked_tags(liked: list[dict], limit: int = 10) -> dict:
    """{"tags": [{"name", "tracks"}], "liked": n, "tagged": n} from liked tracks.

    `tracks` is how many of the liked songs carry the tag. Only tags a click can open
    are offered (the rule of the tag cloud), spellings of one genre fold into one chip.
    """
    tagvec._load()
    counts: dict[str, int] = {}
    tagged = 0
    for t in liked or []:
        if not isinstance(t, dict) or not t.get("name"):
            continue
        entry = tagvec._cache.get(tagvec.cache_key(radio._norm_key(t)))
        tags = (entry or {}).get("t") or []
        seen: set[str] = set()
        for tag in tags[:TAGS_PER_TRACK]:
            name = musicmeta._norm(tag[0] if isinstance(tag, (list, tuple)) and tag else "")
            if not name:
                continue
            key = musicmeta._cloud_key(name)
            if key in seen:
                continue
            seen.add(key)
            counts[name] = counts.get(name, 0) + 1
        if seen:
            tagged += 1
    picked: list[dict] = []
    folded: set[str] = set()
    for name, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])):
        if len(picked) >= max(limit, 0):
            break
        key = musicmeta._cloud_key(name)
        if key in folded or key in musicmeta.CLOUD_STOP or not musicmeta.tag_may_mine(name):
            continue
        folded.add(key)
        picked.append({"name": name, "tracks": n})
    return {"tags": picked, "liked": sum(1 for t in liked or [] if isinstance(t, dict)), "tagged": tagged}


# How many top rows of the merged genre pages the day's picks are drawn from, and how
# many picks one artist may take.
PICK_POOL = 80
PER_ARTIST = 2


async def picks(username: str, liked: list[dict], tags: list[str], limit: int = 12,
                day: str = "") -> list[dict]:
    """Tracks for the user from the cached pages of their own top genres.

    Cache only on the request: a genre whose page is missing or old is handed to
    musicmeta's background worker (Deezer, paced, at most once a week per genre) and
    helps the next visit. YouTube Music is never involved. Liked songs are left out;
    the draw is seeded by user + day, so the row changes daily and not on every visit.
    """
    have = {radio._norm_key(t) for t in liked or [] if isinstance(t, dict) and t.get("name")}
    merged: dict = {}
    for tag in tags:
        for r in await musicmeta._tag_rows(tag, False):
            key = radio._norm_key(r)
            if not r.get("name") or key in have:
                continue
            count = r.get("co_count") or 1
            if key in merged:
                merged[key]["co_count"] += count
            else:
                merged[key] = {**r, "co_count": count, "type": "track"}
    pool = sorted(merged.values(), key=lambda r: -r["co_count"])[:PICK_POOL]
    rng = random.Random(f"{username}|{day or datetime.date.today().isoformat()}")
    # Weighted draw without replacement: a track many playlists share comes up more often.
    pool.sort(key=lambda r: rng.random() ** (1.0 / r["co_count"]), reverse=True)
    out: list[dict] = []
    per: dict[str, int] = {}
    for r in pool:
        if len(out) >= limit:
            break
        artist = musicmeta.primary_artist(r.get("artist"))
        if per.get(artist, 0) >= PER_ARTIST:
            continue
        per[artist] = per.get(artist, 0) + 1
        out.append({k: v for k, v in r.items() if k != "co_count"})
    return out


def new_releases(artists: list[dict], limit: int = 6, provider: str = "") -> list[dict]:
    """Albums the periodic check (favorites.py) already found for followed artists.

    `provider`: whose ids the entries stored before they named one carry (the configured
    search provider — the check never used the artist's own). The artist's photo is not
    the album's cover, so an entry without one has none."""
    rows = []
    for a in artists or []:
        rel = a.get("new_release")
        if not isinstance(rel, dict) or not rel.get("id"):
            continue
        rows.append({
            "type": "album", "id": str(rel["id"]), "name": rel.get("name") or "",
            "artist": a.get("name") or "", "image": rel.get("image") or "",
            "release_date": rel.get("release_date") or "", "provider": rel.get("provider") or provider,
        })
    rows.sort(key=lambda r: r["release_date"], reverse=True)
    return rows[:limit]
