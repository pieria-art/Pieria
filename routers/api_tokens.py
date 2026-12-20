"""Internal management of public-API tokens (ADR-147) — what Admin -> API & Integrations calls.

NOT part of the v1 contract (never in /api/v1/openapi.json). Gated like the other secret-handling
surfaces: `require_trusted_request` (a same-origin `Origin`, or the appliance token). One addition, for
the LIST route only: browsers omit `Origin` on a same-origin GET, so the admin page's own list call
would 403. Two same-origin signals are accepted there instead:
  * `Sec-Fetch-Site: same-origin` — but browsers send Sec-Fetch-* only to trustworthy origins (https or
    localhost), so on the usual plain-http LAN address (http://192.168.x.x:8000) it never arrives;
  * `Referer` whose origin matches the Host (or SD_ALLOWED_ORIGINS) — app.py sets
    `Referrer-Policy: same-origin`, so a same-origin GET carries it and a cross-origin one does not.
    Used only when Sec-Fetch-Site is absent: an explicit value other than same-origin (e.g. cross-site)
    is never rescued by it, and neither is a present-but-untrusted `Origin`.
POST/DELETE (mint/revoke) NEVER accept either — browsers always send `Origin` on those, so they go
through `require_trusted_request` alone.

Be honest about what this is: like ADR-139, `Origin`, `Sec-Fetch-Site` and `Referer` are forgeable by a
determined LAN client (any non-browser can set them). The gate stops browser CSRF and naive no-header
clients (curl); it is NOT authentication. A plain docker-compose install has no SD_APPLIANCE_UPDATE_TOKEN —
the gate then admits same-origin browsers only, which is the admin GUI.
"""

from datetime import UTC, datetime
from typing import Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from core import api_tokens
from core.security import HOST_HINT, _origin_allowed, host_trusted
from database import get_db
from routers.health import require_trusted_request

router = APIRouter()

_DETAIL = "managing API tokens requires a same-origin request or a valid token"


def _browser_same_origin_get(request: Request) -> bool:
    """Origin-less same-origin browser GET: Sec-Fetch-Site, else (plain http) a same-origin Referer."""
    if request.headers.get("origin"):
        return False                      # an Origin is judged by require_trusted_request, never rescued
    sfs = request.headers.get("sec-fetch-site", "").strip().lower()
    if sfs:                               # script can't set it and browsers omit it on plain http: final
        return sfs == "same-origin"
    host = request.headers.get("host", "")
    referer = request.headers.get("referer", "")
    origin = ""
    try:
        parts = urlsplit(referer)
        if parts.scheme in ("http", "https") and parts.netloc:
            origin = f"{parts.scheme}://{parts.netloc}"
    except ValueError:                    # malformed (e.g. "http://[bad") -> refuse, never raise
        return False
    return bool(origin) and _origin_allowed(origin, host)


def _gate(request: Request, x_appliance_token: Optional[str], browser_get_ok: bool = False) -> None:
    if browser_get_ok and _browser_same_origin_get(request):
        return
    detail = _DETAIL
    if browser_get_ok and not host_trusted(request.headers.get("host", "")):
        detail = f"{_DETAIL}. {HOST_HINT}"     # no Origin on this GET, so host_refusal can't add it
    require_trusted_request(request, x_appliance_token, detail=detail)


class TokenMintRequest(BaseModel):
    name: str
    scopes: list[str] = ["read"]


def _utc(dt: Optional[datetime]) -> Optional[datetime]:
    return None if dt is None else (dt if dt.tzinfo else dt.replace(tzinfo=UTC))


def _view(row) -> dict:
    return {"id": row.id, "name": row.name, "scopes": api_tokens.token_scopes(row),
            "created_at": _utc(row.created_at), "last_used_at": _utc(row.last_used_at),
            "revoked_at": _utc(row.revoked_at)}


@router.get("/api/settings/api-tokens")
def list_api_tokens(request: Request, x_appliance_token: Optional[str] = Header(None),
                    db: Session = Depends(get_db)):
    """Every token (including revoked) — metadata only. The secret is never retrievable."""
    _gate(request, x_appliance_token, browser_get_ok=True)
    return [_view(r) for r in api_tokens.list_tokens(db)]


@router.post("/api/settings/api-tokens", status_code=201)
def mint_api_token(payload: TokenMintRequest, request: Request,
                   x_appliance_token: Optional[str] = Header(None),
                   db: Session = Depends(get_db)):
    """Mint a token. The plaintext `token` is in THIS response only — show it once, then it is gone."""
    _gate(request, x_appliance_token)
    try:
        row, plaintext = api_tokens.mint_token(db, payload.name, payload.scopes)
    except api_tokens.TokenError as e:
        raise HTTPException(400, detail=str(e))
    return {**_view(row), "token": plaintext}


@router.delete("/api/settings/api-tokens/{token_id}")
def revoke_api_token(token_id: int, request: Request,
                     x_appliance_token: Optional[str] = Header(None),
                     db: Session = Depends(get_db)):
    """Revoke a token (it 401s immediately). Idempotent; the row stays so the list shows history."""
    _gate(request, x_appliance_token)
    row = api_tokens.revoke_token(db, token_id)
    if row is None:
        raise HTTPException(404, detail="no such token")
    return _view(row)
