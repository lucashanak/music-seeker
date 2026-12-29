import asyncio
import time

from fastapi import APIRouter, HTTPException, Depends, Request

from app.models import LoginRequest, SpotifyConnectRequest, UserSettingRequest, ChangePasswordRequest
from app.services import auth as auth_service, spotify as spotify_service


class PasswordChangeRequest(ChangePasswordRequest):
    # Required for a change of one's OWN password: a stolen 30-day session token
    # alone must not be enough to take the account over. An admin resetting
    # another user's password does not know theirs and need not send it.
    current_password: str | None = None

router = APIRouter(prefix="/api", tags=["auth"])

# Simple rate limiter: {ip: [timestamps]}
_login_attempts: dict[str, list[float]] = {}
_MAX_ATTEMPTS = 5
_WINDOW_SECONDS = 300  # 5 minutes


@router.post("/auth/login")
async def login(req: LoginRequest, request: Request):
    ip = request.client.host if request.client else "unknown"
    now = time.time()
    # Clean old attempts
    attempts = [t for t in _login_attempts.get(ip, []) if now - t < _WINDOW_SECONDS]
    if len(attempts) >= _MAX_ATTEMPTS:
        raise HTTPException(429, "Too many login attempts. Try again later.")
    token = auth_service.login(req.username, req.password)
    if not token:
        attempts.append(now)
        _login_attempts[ip] = attempts
        await asyncio.sleep(1)  # slow down brute force
        raise HTTPException(401, "Invalid username or password")
    _login_attempts.pop(ip, None)  # clear on success
    return {"token": token}


@router.get("/auth/me")
async def get_me(user: dict = Depends(auth_service.get_current_user)):
    return user


@router.put("/user/spotify")
async def connect_user_spotify(req: SpotifyConnectRequest, user: dict = Depends(auth_service.get_current_user)):
    # Validate credentials by trying to get a token
    try:
        creds = {"client_id": req.client_id, "client_secret": req.client_secret, "refresh_token": req.refresh_token}
        await spotify_service.get_user_token(creds)
    except Exception as e:
        raise HTTPException(400, "Invalid Spotify credentials")
    auth_service.update_user_spotify(user["username"], req.client_id, req.client_secret, req.refresh_token)
    return {"status": "connected"}


@router.get("/user/spotify")
async def get_user_spotify(user: dict = Depends(auth_service.get_current_user)):
    return auth_service.get_user_spotify(user["username"])


@router.delete("/user/spotify")
async def disconnect_user_spotify(user: dict = Depends(auth_service.get_current_user)):
    auth_service.clear_user_spotify(user["username"])
    return {"status": "disconnected"}


@router.put("/user/settings")
async def update_user_settings(req: UserSettingRequest, user: dict = Depends(auth_service.get_current_user)):
    data = req.model_dump(exclude_none=True)
    for key, value in data.items():
        auth_service.update_user_setting(user["username"], key, value)
    return {"status": "updated", **data}


@router.put("/users/{username}/password")
async def change_password(username: str, req: PasswordChangeRequest, request: Request,
                          user: dict = Depends(auth_service.get_current_user)):
    own = username == user["username"]
    if not own and not user.get("is_admin"):
        raise HTTPException(403, "Can only change your own password")
    if own:
        # Same brute-force budget as the login form, keyed by the account: a
        # wrong current password counts as a failed login attempt. Never 401 —
        # the client reads a 401 as an expired session and signs out.
        key = f"pw:{username}"
        now = time.time()
        attempts = [t for t in _login_attempts.get(key, []) if now - t < _WINDOW_SECONDS]
        if len(attempts) >= _MAX_ATTEMPTS:
            raise HTTPException(429, "Too many attempts. Try again later.")
        if not req.current_password or not auth_service.verify_user_password(username, req.current_password):
            attempts.append(now)
            _login_attempts[key] = attempts
            await asyncio.sleep(1)
            raise HTTPException(403, "Current password is incorrect")
        _login_attempts.pop(key, None)
    try:
        changed = auth_service.change_password(username, req.new_password)
    except ValueError as e:
        raise HTTPException(422, str(e))
    if not changed:
        raise HTTPException(404, "User not found")
    return {"status": "updated"}
