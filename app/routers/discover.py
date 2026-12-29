import logging

from fastapi import APIRouter, HTTPException, Query, Depends

from app.models import ResolveRequest
from app.services import auth, library, musicmeta, search_providers, settings as app_settings, radio
from app.services import discover_mine as discover_mine_svc
from app.dependencies import bind_navidrome_creds

logger = logging.getLogger("musicseeker")

# Router-level so it cannot be forgotten on a new endpoint: every handler here
# can reach Navidrome (directly or through a service), and without the binding
# it silently acts as the shared `lucas` service account.
router = APIRouter(prefix="/api", tags=["discover"],
                   dependencies=[Depends(bind_navidrome_creds)])


@router.get("/discover/tags")
async def discover_tags(
    limit: int = Query(50, ge=1, le=200),
    user: dict = Depends(auth.get_current_user),
):
    # No key needed: the facade answers from the user's own tag/scene caches
    # when Last.fm does not. A failing source is an empty cloud, never a 500.
    try:
        tags = await musicmeta.get_top_tags(limit)
    except Exception as e:
        logger.warning("Discover tag cloud failed: %s", type(e).__name__)
        tags = []
    return {"tags": tags}


@router.get("/discover/mine")
async def discover_mine(
    limit: int = Query(10, ge=1, le=30),
    user: dict = Depends(auth.get_current_user),
):
    """Discover's own chips: the genres of the user's liked songs, from caches only
    (no provider is asked on a visit). Empty when nothing liked is tagged yet — the
    page then keeps its fixed picks."""
    from app.routers.library import _load_likes  # read-only; the file is that router's
    try:
        liked = list((_load_likes().get(user["username"]) or {}).values())
        return discover_mine_svc.liked_tags(liked, limit)
    except Exception as e:
        logger.warning("Discover own tags failed: %s", type(e).__name__)
        return {"tags": [], "liked": 0, "tagged": 0}


@router.get("/discover/foryou")
async def discover_foryou(user: dict = Depends(auth.get_current_user)):
    """Discover's personal rows, from what the server already holds: picks from the user's
    own genres, new releases of followed artists, the last liked song. Each part fails
    alone; an empty part is not shown."""
    from app.routers.library import _load_likes
    from app.services import favorites
    out: dict = {"tracks": [], "based_on": [], "releases": [], "last_liked": None}
    name = user["username"]
    try:
        liked = [t for t in (_load_likes().get(name) or {}).values()
                 if isinstance(t, dict) and t.get("name")]
        if liked:
            last = max(liked, key=lambda t: t.get("ts") or 0)
            out["last_liked"] = {k: last.get(k) or "" for k in ("name", "artist", "album", "id", "image")}
        tags = [t["name"] for t in discover_mine_svc.liked_tags(liked, 3)["tags"]]
        out["tracks"] = await discover_mine_svc.picks(name, liked, tags)
        out["based_on"] = tags if out["tracks"] else []
    except Exception as e:
        logger.warning("Discover picks failed: %s", type(e).__name__)
    try:
        out["releases"] = discover_mine_svc.new_releases(
            favorites.get_favorites(name), provider=app_settings._settings.get("search_provider", "deezer"))
    except Exception as e:
        logger.warning("Discover releases failed: %s", type(e).__name__)
    return out


@router.get("/discover/tag/{tag_name}")
async def discover_tag(
    tag_name: str,
    type: str = Query("track", pattern="^(track|album|artist|playlist)$"),
    limit: int = Query(20, ge=1, le=50),
    page: int = Query(1, ge=1),
    novelty: str = Query("", pattern="^(new|library|)$"),
    depth: str = Query("", pattern="^(deep|popular|)$"),
    user: dict = Depends(auth.get_current_user),
):
    # depth=deep: skip past the most-popular page to surface lesser-known tracks.
    # Both sources are ordered by popularity within the tag (Last.fm by relevance,
    # mined playlists by how many of them carry the track), so paging deeper is
    # the reliable way to reach deeper cuts.
    if len(tag_name.strip()) > musicmeta.TAG_MAX_LEN:
        raise HTTPException(400, "Tag too long")
    fetch_page = page
    if depth == "deep" and type == "track":
        fetch_page = page + 2

    try:
        if type == "track":
            results = await musicmeta.get_tag_tracks(tag_name, limit, fetch_page)
            # If any listener counts came through, refine ordering within the page.
            if depth == "deep" and any(r.get("listeners") for r in results):
                results.sort(key=lambda r: r.get("listeners") or 0)
            elif depth == "popular" and any(r.get("listeners") for r in results):
                results.sort(key=lambda r: r.get("listeners") or 0, reverse=True)
        elif type == "album":
            results = await musicmeta.get_tag_albums(tag_name, limit, page)
        else:
            results = await musicmeta.get_tag_artists(tag_name, limit, page)
    except Exception as e:
        # A provider failure (Deezer quota, network) is an empty page with 200;
        # the client shows its empty state.
        logger.warning("Discover tag %r failed: %s", tag_name, e.__class__.__name__)  # `type` is a parameter here
        results = []

    # Before the novelty filter: a filtered page is short because rows were taken out
    # of it, which says nothing about the pages behind it.
    has_more = len(results) >= limit

    # novelty filter: keep only new (not in library) or only owned tracks.
    # Degrades to no-filter if the library is unavailable / check fails.
    if novelty and results and type in ("track", "album"):
        try:
            owned = await library.check_items(results)
            if len(owned) == len(results):
                if novelty == "new":
                    results = [r for r, o in zip(results, owned) if not o]
                elif novelty == "library":
                    results = [r for r, o in zip(results, owned) if o]
        except Exception:
            pass

    # Last.fm gives tracks and artists only its placeholder star (GitHub #9),
    # mined rows carry no artist picture.
    try:
        await search_providers.fill_missing_art(results)
    except Exception:
        pass

    return {"results": results, "tag": tag_name, "type": type, "has_more": has_more}


@router.post("/discover/resolve")
async def discover_resolve(req: ResolveRequest, user: dict = Depends(auth.get_current_user)):
    provider = app_settings._settings.get("search_provider", "deezer")
    fallback = app_settings._settings.get("search_fallback", "")
    result = await search_providers.resolve(req.name, req.artist, req.type, provider=provider, fallback=fallback)
    if not result:
        raise HTTPException(404, "Not found")
    return result


@router.get("/radio")
async def get_radio(
    track: str = "",
    artist: str = "",
    artist_id: str = "",
    limit: int = Query(25, ge=1, le=50),
    user: dict = Depends(auth.get_current_user),
):
    source = app_settings._settings.get("recommendation_source", "combined")
    tracks = await radio.get_radio_tracks(source, track, artist, artist_id, limit)
    if not tracks:
        raise HTTPException(404, "No radio tracks found")
    return {"tracks": tracks, "source": source}


@router.get("/radio/track")
async def get_track_radio_endpoint(
    track: str = Query(..., min_length=1),
    artist: str = Query(..., min_length=1),
    album: str = "",
    id: str = "",
    camelot: str = "",
    bpm: float | None = None,
    limit: int = Query(25, ge=1, le=50),
    vibe: str = Query("", pattern="^(calm|energy|)$"),
    user: dict = Depends(auth.get_current_user),
):
    source = app_settings._settings.get("recommendation_source", "combined")
    seed = {
        "name": track,
        "artist": artist,
        "album": album,
        "id": id,
        "camelot": camelot,
        "bpm": bpm,
    }
    recs = await radio.get_track_radio(seed, source, limit, vibe=vibe or None)
    if not recs:
        raise HTTPException(404, "No radio tracks found")
    return {"tracks": recs, "seed": {"name": track, "artist": artist}, "source": source}
