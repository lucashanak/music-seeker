from pydantic import BaseModel, Field, field_validator


class LoginRequest(BaseModel):
    username: str
    password: str


class DownloadRequest(BaseModel):
    url: str = ""
    title: str = ""
    method: str = "yt-dlp"
    format: str = "flac"
    type: str = "track"
    playlist_name: str = ""
    playlist_tracks: list[dict] = []


class MixInfoRequest(BaseModel):
    url: str


class MixFollowRequest(BaseModel):
    source: str
    user_id: str
    name: str = ""
    image: str = ""
    url: str = ""


class MixPrefsUpdate(BaseModel):
    auto_download_new: bool | None = None


class MixFollowUpdate(BaseModel):
    auto_download: bool | None = None
    min_kbps: int | None = None
    min_minutes: int | None = None


class MixDeleteRequest(BaseModel):
    dj: str
    file: str


class ResolveRequest(BaseModel):
    name: str
    artist: str = ""
    type: str = "track"


class FollowArtistRequest(BaseModel):
    artist_id: str
    name: str
    image: str = ""


class UpdateFavoriteRequest(BaseModel):
    auto_download: bool | None = None


class LibraryCheckRequest(BaseModel):
    items: list[dict]


class SettingsUpdate(BaseModel):
    default_format: str | None = None
    default_method: str | None = None
    search_provider: str | None = None
    search_fallback: str | None = None
    podcast_provider: str | None = None
    max_concurrent: int | None = None
    navidrome_url: str | None = None
    navidrome_user: str | None = None
    navidrome_password: str | None = None
    slskd_url: str | None = None
    slskd_api_key: str | None = None
    recommendation_source: str | None = None
    discovery_genres: str | None = None
    spotify_refresh_token: str | None = None
    dlna_renderer_url: str | None = None


class CreateUserRequest(BaseModel):
    username: str
    password: str
    is_admin: bool = False
    allowed_formats: list[str] = ["mp3", "flac"]
    allowed_methods: list[str] = ["yt-dlp", "slskd", "lidarr"]


class UpdateUserPermsRequest(BaseModel):
    allowed_formats: list[str] | None = None
    allowed_methods: list[str] | None = None
    quota_gb: float | None = None


class ChangePasswordRequest(BaseModel):
    new_password: str


class SpotifyConnectRequest(BaseModel):
    client_id: str
    client_secret: str
    refresh_token: str


class UserSettingRequest(BaseModel):
    hide_spotify: bool | None = None


class QueueState(BaseModel):
    queue: list[dict] = []
    current_index: int = -1
    position_seconds: float = 0.0
    volume: float = 1.0
    playlist_mode: dict | None = None
    # {"played": [queue positions], "tail": [...]} — the shuffle permutation, so a
    # restart resumes the running order instead of dealing a new one.
    shuffle_order: dict | None = None


class AddToQueueRequest(BaseModel):
    tracks: list[dict]
    play_now: bool = False


class CreatePlaylistRequest(BaseModel):
    name: str
    description: str | None = None


class PlaylistDetailsRequest(BaseModel):
    name: str | None = None
    description: str | None = None


class PlaylistCoverRequest(BaseModel):
    image_url: str


class AddTracksByIdRequest(BaseModel):
    song_ids: list[str]


class ReorderRequest(BaseModel):
    song_ids: list[str]
    # What the client read before it built song_ids. When given, the write happens only
    # if the playlist still holds exactly that, and only as a reordering of it.
    read_ids: list[str] | None = None


class RemoveTracksRequest(BaseModel):
    indices: list[int]


class AddTrackByNameRequest(BaseModel):
    name: str
    artist: str = ""
    album: str = ""
    index: int | None = None  # optional exact row index to remove (duplicate-safe)


class DeleteAlbumRequest(BaseModel):
    artist: str
    album: str


class TrackRef(BaseModel):
    name: str
    artist: str = ""


class PrewarmRequest(BaseModel):
    tracks: list[dict] = []  # [{name, artist, id}], bounded to <=3 server-side


class RecommendationRequest(BaseModel):
    tracks: list[dict] = Field(..., max_length=500)
    limit: int = Field(15, ge=1, le=50)
    skipped: list[dict] = []
    accepted: list[dict] = []
    tempo_coherent: bool = False
    # Seed pool — a window of `tracks` around the listener's position. `tracks`
    # stays the profile and the exclusion set; seeds are drawn from here, so
    # recall follows where the listener IS in a long playlist rather than its
    # tail. Empty = draw seeds from `tracks` (previous behavior).
    seed_tracks: list[dict] = Field(default_factory=list, max_length=80)
    # Extra keys to keep out of the results on top of `tracks` — the station's
    # already-shown recommendations, so a top-up spends its limit on NEW tracks
    # instead of duplicates the client then filters out.
    exclude: list[dict] = Field(default_factory=list, max_length=200)
    # Mood axis: None | "calm" | "energy". Anything else normalizes to None
    # rather than 422 — a mood is a preference, not a contract.
    vibe: str | None = None
    # Scene anchors for co-occurrence mining — typically the source playlist's
    # name. Measured to matter more than any scoring change: a playlist whose
    # name names its scene had 49 of 53 held-out members reachable, one whose
    # name does not had a fraction of that.
    anchors: list[str] = Field(default_factory=list, max_length=8)

    @field_validator("vibe")
    @classmethod
    def _normalize_vibe(cls, v: str | None) -> str | None:
        v = (v or "").strip().lower()
        return v if v in ("calm", "energy") else None


class LikeRequest(BaseModel):
    name: str
    artist: str = ""
    album: str = ""
    id: str = ""
    image: str = ""
    duration_ms: int = Field(0, ge=0)


class PodcastSubRequest(BaseModel):
    show_name: str
    spotify_id: str
    image: str = ""
    max_episodes: int = 0
    feed_url: str = ""


class PodcastSubUpdate(BaseModel):
    max_episodes: int | None = None


class DeviceSettingRequest(BaseModel):
    name: str = ""
    output_mode: str = "default"  # "default" | "local" | "dlna_only"
    dlna_renderer_url: str = ""


class FeedbackRequest(BaseModel):
    kind: str = "bug"          # "bug" | "feature"
    # Limits match the truncation applied in app/services/feedback.py so an
    # over-long submission gets a clear 422 instead of silent data loss.
    title: str = Field(max_length=120)
    description: str = Field("", max_length=5000)
    # data URL: "data:image/jpeg;base64,...." — capped so an oversized payload is
    # rejected at parse time, before any base64 decode is attempted.
    screenshot: str = Field("", max_length=6 * 1024 * 1024)
    context: dict = {}


class FeedbackPromoteRequest(BaseModel):
    title: str | None = Field(None, max_length=200)
    description: str | None = Field(None, max_length=8000)
