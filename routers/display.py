"""The display feed — extracted from app.py (Phase 3 of the app-split refactor).

The Canvas (capped display.jpg + /next-image selection), the e-ink/BYOS pull-on-wake endpoint
(/display/{id}/current.{ext}), telemetry ingestion, and the display-scoped preferred-playlist /
schedule-state resolvers all live here. Selection itself stays in core.playback (select_next_image)
so both the Canvas and e-ink paths advance the same bag-shuffle state.
"""

import hashlib
import logging
from datetime import datetime
from typing import Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

import config
from config import LIBRARY_DIR
from core.demo import normalize_display_id
from core.licensing import LICENSE_NAMES, normalize_license, requires_attribution
from core.media import lookup_artwork_filename, peek_canvas_image, render_canvas_image, run_image_work
from core.panel import (
    PanelInputs,
    build_panel_payload,
    lookup_panel_inputs,
    parse_screen,
    render_panel_image,
)
from core.playback import _playlist_name_if_playable, select_next_image_sync, touch_active_display
from core.settings_util import (
    _HHMM_RE,
    _load_schedule,
    _parse_hhmm,
    get_quiet_override,
    resolve_schedule_state,
)
from database import SessionLocal, get_db
from epaper import (
    DEVICE_PRESETS,
    PALETTES,
    ROTATIONS,
    VALID_FORMATS,
    media_type_for,
    pick_crop_for_aspect,
    render_for_epaper,
)
from models import ArtworkModel, PlaylistModel, SettingsModel

logger = logging.getLogger("artwork-display-api")

router = APIRouter()


@router.get("/artworks/{artwork_id}/display.jpg")
async def get_artwork_display(artwork_id: int):
    """Resolution-capped image the Canvas loads instead of the full-res original
    (see render_canvas_image). Ends in .jpg → inherits the immutable media cache tier;
    the ?v=<mtime> query the caller appends busts that cache when the source changes.

    M6 (INFRA-D075 incident): no Depends(get_db) — see routers/library.py's thumbnail endpoint for
    why a session must never be held across the Pillow render."""
    filename = await run_in_threadpool(lookup_artwork_filename, artwork_id)
    path = LIBRARY_DIR / filename
    if not path.exists(): raise HTTPException(404)
    data = await run_image_work(render_canvas_image, path, artwork_id,
                                 cache_check=lambda: peek_canvas_image(path, artwork_id))
    return Response(content=data, media_type="image/jpeg")


@router.get("/artworks/{artwork_id}/panel.jpg")
async def get_artwork_panel(artwork_id: int, screen: Optional[str] = Query(None)):
    """The window of the display derivative a `screen`=WxH element shows (Ken Burns zoom included),
    downscaled to ceil(screen*1.12) and never upscaled — see core/panel.py. NOT cached on disk: the
    immutable browser cache (.jpg + ?v=) is the cache. 404 in demo mode (arbitrary visitor screens must
    not trigger renders on a small public box) and for hand-cropped works (the client never asks).

    M6: no Depends(get_db); the session in lookup_panel_inputs is closed before the render."""
    if config.DEMO_MODE:
        raise HTTPException(404)
    dims = parse_screen(screen)
    if dims is None:
        raise HTTPException(400, detail="screen must be WxH, each side 64..7680")
    inputs = await run_in_threadpool(lookup_panel_inputs, artwork_id)
    path = LIBRARY_DIR / inputs.filename
    if not path.exists(): raise HTTPException(404)
    data = await run_image_work(render_panel_image, path, artwork_id, inputs, dims)
    if data is None: raise HTTPException(404, detail="no panel image for this work")
    return Response(content=data, media_type="image/jpeg")



def _resolve_display_playlist(db: Session, display_id: str) -> Optional[str]:
    """The playlist a display should show when it didn't ask for one, by name, or None.

    Same precedence the Canvas gets from /api/displays/{id}/preferred-playlist — last-played for THIS
    display, then the global default — but with a final fallback the pull path specifically needs: the
    first playlist that actually HAS artwork. Ordering by id alone picks empty starter galleries on a
    fresh install and strands the device (see get_display_image).
    """
    last = db.query(SettingsModel).filter(SettingsModel.setting_key == f"last_playlist:{display_id}").first()
    default = db.query(SettingsModel).filter(SettingsModel.setting_key == "default_playlist").first()
    name = (_playlist_name_if_playable(db, last.setting_value if last else None)
            or _playlist_name_if_playable(db, default.setting_value if default else None))
    if name:
        return name
    for p in db.query(PlaylistModel).order_by(PlaylistModel.id).all():
        if _playlist_name_if_playable(db, p.name):
            return p.name
    return None


@router.get("/api/displays/{display_id}/preferred-playlist")
def get_preferred_playlist(display_id: str, db: Session = Depends(get_db)):
    """Which playlist a freshly-loaded display (no ?playlist= given) should show. Precedence:
    last-played for THIS display → the global `default_playlist` fallback → null (Canvas then picks the
    first non-empty). Only ever returns a playlist that still exists and has art."""
    display_id = normalize_display_id(display_id)
    # In demo mode, skip the "last played" lookup entirely — every display shares the "demo" id, so
    # this would otherwise let one visitor's gallery switch win for everyone (core/playback.py never
    # writes it in demo mode either; this is the read-side half of that same guarantee).
    last = None if config.DEMO_MODE else db.query(SettingsModel).filter(
        SettingsModel.setting_key == f"last_playlist:{display_id}").first()
    default = db.query(SettingsModel).filter(SettingsModel.setting_key == "default_playlist").first()
    name = (_playlist_name_if_playable(db, last.setting_value if last else None)
            or _playlist_name_if_playable(db, default.setting_value if default else None))
    return {"playlist": name}

# --- R1-F2: Night & Quiet Hours (clock-driven brightness/warmth + quiet-hours panel power) ----------
# The settings routes (GET/POST /api/settings/display-schedule) now live in routers/settings.py; the
# resolver (resolve_schedule_state), its minute-math helpers (_parse_hhmm/_cyc_*), DEFAULT_SCHEDULE,
# SCHEDULE_SETTING_KEY, and _HHMM_RE all live in core/settings_util.py (imported above) — this
# schedule-state route is display-domain (not settings) and is the one caller left here.


@router.get("/api/displays/{display_id}/schedule-state")
def get_schedule_state(display_id: str, now: Optional[str] = Query(None), db: Session = Depends(get_db)):
    """The display's current brightness/warmth/quiet, resolved server-side from the wall clock. The Canvas
    polls this (~60s) and applies a CSS overlay; the appliance CEC timer polls it for panel power. `now`
    (HH:MM) overrides the clock for testing / filming the warm-shift time-lapse without waiting for night."""
    normalize_display_id(display_id)  # schedule state is global (unused below) — called anyway for
    # parity with the other display-scoped routes, see normalize_display_id's docstring.
    when = datetime.now()
    if now:
        m = _parse_hhmm(now, -1)
        if m < 0 or not _HHMM_RE.match(now):
            raise HTTPException(400, detail="now must be HH:MM")
        when = when.replace(hour=m // 60, minute=m % 60)
    return resolve_schedule_state(_load_schedule(db), when, get_quiet_override(db))


@router.get("/next-image")
def get_next_image(
    playlist_name: str,
    shuffle: Optional[bool] = Query(None),
    display_id: str = Query("default"),
    direction: int = Query(1),
    manual: bool = Query(False, description="A viewer/remote-initiated advance: advances even while the "
                                            "display is paused (the auto-advance timer never sets this)."),
    artwork_id: Optional[int] = Query(None, ge=1, le=2**63 - 1, description="Show this approved artwork now (the Canvas's "
                                                         "`show_artwork` command), then carry on from it."),
    screen: Optional[str] = Query(None, description="WxH device pixels of the Canvas artwork layer (each side "
                                  "64..7680; malformed = ignored). Adds `panel_image` to the payload (core/panel.py); "
                                  "absent in demo mode."),
    db: Session = Depends(get_db)
):
    """Stateful next-image selection — thin route over core.playback.select_next_image."""
    display_id = normalize_display_id(display_id)
    info = select_next_image_sync(playlist_name, shuffle, display_id, direction, db,
                                  manual=manual, show_artwork_id=artwork_id)
    # Canvas-only addition, layered on here so the e-ink pull / API v1 (which call the selection brain
    # directly) never see it. Without a usable `screen` the payload is exactly what it always was.
    dims = None if config.DEMO_MODE else parse_screen(screen)
    if dims is not None:
        art = db.query(ArtworkModel).filter(ArtworkModel.id == info["metadata"]["id"]).first()
        panel = None
        if art is not None:
            path = LIBRARY_DIR / art.filename
            try:
                version = int(path.stat().st_mtime)
            except OSError:
                version = 0
            panel = build_panel_payload(PanelInputs.from_art(art), art.id, path, dims, version)
        info["panel_image"] = panel
    return info


def _select_for_pull(display_id: str, playlist: Optional[str], shuffle: Optional[bool]) -> tuple:
    """All the DB work of the e-ink pull (playlist resolve, selection, artwork lookup) on ONE short-lived
    session, run via run_in_threadpool and closed before the render starts (M6 / ADR-148)."""
    with SessionLocal() as db:
        # Playlist binding is stateless (v1): explicit ?playlist=, else resolve one that can actually be
        # PLAYED. This used to take `ORDER BY id LIMIT 1`, which is wrong the moment any empty playlist
        # sorts first — and on a fresh out-of-box install it always does: seeding creates several empty
        # starter galleries (ids 1-3) before the downloaded pack lands (id 4). The e-ink pull therefore
        # 404'd forever on a brand-new device while /playlists and /artworks both looked perfectly healthy,
        # and the panel just held its last frame. Found on the first real .img flash, 2026-07-21.
        if not playlist:
            playlist = _resolve_display_playlist(db, display_id)
            if not playlist:
                raise HTTPException(404, detail="No playlist with any artwork yet")

        # Reuse the canonical selection brain (advances state once per fetch).
        info = select_next_image_sync(
            playlist_name=playlist, shuffle=shuffle, display_id=display_id, direction=1, db=db
        )

        art = db.query(ArtworkModel).filter(ArtworkModel.id == info["metadata"]["id"]).first()
        if not art:
            raise HTTPException(404, detail="Selected artwork not found")
        path = LIBRARY_DIR / art.filename
        if not path.exists():
            raise HTTPException(404, detail="Artwork file missing")
        aspect_crops, focal_x, focal_y = art.aspect_crops, art.focal_x, art.focal_y
        license_id = normalize_license(art.license)
        # Headers only for a work that actually requires attribution (CC BY) — a PD/CC0 row may still
        # carry a courtesy `attribution` value (the v1 seed sets it from credit_line unconditionally),
        # and that must NOT show up here (README's e-ink section documents CC BY only).
        if requires_attribution(license_id):
            credit, license_name, cc_source = art.attribution, LICENSE_NAMES.get(license_id), (
                art.origin_url or art.attribution_url)
        else:
            credit = license_name = cc_source = None

        return (info, path, aspect_crops, focal_x, focal_y, credit, license_name, cc_source)


@router.get("/api/settings/eink-devices")
def list_eink_devices():
    """Read-only device presets for the admin TRMNL card — epaper.DEVICE_PRESETS is the one source."""
    return [{"id": k, **v} for k, v in DEVICE_PRESETS.items()]


@router.get("/display/{display_id}/current.{ext}")
async def get_display_image(
    display_id: str,
    ext: str,
    playlist: Optional[str] = Query(None),
    w: Optional[int] = Query(None, ge=16, le=4096),
    h: Optional[int] = Query(None, ge=16, le=4096),
    palette: Optional[str] = Query(None),
    device: Optional[str] = Query(None, description="Device preset (epaper.DEVICE_PRESETS), e.g. "
                                  "trmnl-og. Fills w/h/palette and the firmware's byte cap; explicit "
                                  "w/h/palette win over it."),
    fit: str = Query("cover"),
    rotate: int = Query(0, description="0, 90 or 270: degrees clockwise to turn the picture, for a frame "
                        "mounted on its side. w/h stay the panel's own size; the work is composed for "
                        "the turned shape."),
    shuffle: Optional[bool] = Query(None),
    interval: Optional[int] = Query(
        None, ge=15, le=86400,
        description="The client's own actual pull cadence in seconds (ADR-121), e.g. "
                     "max(display_time, EINK_MIN_INTERVAL) for the e-ink client. Widens how long "
                     "known_displays() keeps this display listed, so a client whose real sleep floor "
                     "is longer than 2x the playlist's display_time doesn't drop off /api/remote/displays "
                     "between its own pulls."),
):
    """
    Track B: stateless pull-on-wake image for e-ink / BYOS frames.

    Reuses /next-image's selection (advancing the same bag-shuffle), then renders
    the chosen artwork cropped to w x h and Floyd–Steinberg-dithered to the device
    palette. `device=` (e.g. `trmnl-og`, `trmnl-og-2bit`, `trmnl-x`) is a preset that fills w/h/palette
    and caps the response size to the firmware's limit (falling back to fewer greys if needed); explicit
    w/h/palette override it. Defaults without either: 1600x1200 spectra6. Returns the bytes plus an `X-Refresh-After` header (the playlist's
    display_time) so the frame knows how long to deep-sleep. No WebSocket, no JS.

    ADR-142 (no burned-in credit on the panel): when the selected work carries attribution, the
    response also carries `X-Artwork-Credit` (the credit line), `X-Artwork-License` (the licence display
    name, e.g. "CC BY 4.0") and `X-Artwork-Source` (the source/attribution URL) — each header value is
    percent-encoded UTF-8 (`urllib.parse.quote(..., safe="")`) so it stays HTTP-header-safe (Latin-1)
    even when the credit text has non-ASCII characters; a BYOS/TRMNL client decodes with
    `urllib.parse.unquote()` (Python) or `decodeURIComponent()` (JS). Headers are simply absent for
    PD/CC0 works (no attribution obligation) or when a field has no value.

    M6 (INFRA-D075 incident): no Depends(get_db) — the selection/lookup work below needs a session,
    but the render (run_image_work → render_for_epaper) does not, so it runs with the session already
    closed. touch_active_display gets its own short session afterward. See routers/library.py's
    thumbnail endpoint for the incident this pattern guards against.
    """
    ext = ext.lower()
    if ext not in VALID_FORMATS:
        raise HTTPException(404, detail="Use .png or .bmp")
    preset = {}
    if device is not None:
        preset = DEVICE_PRESETS.get(device)
        if preset is None:
            raise HTTPException(400, detail=f"Unknown device. Options: {', '.join(DEVICE_PRESETS)}")
    w = w if w is not None else preset.get("w", 1600)
    h = h if h is not None else preset.get("h", 1200)
    palette = palette if palette is not None else preset.get("palette", "spectra6")
    max_bytes = preset.get("max_bytes")
    if palette not in PALETTES:
        raise HTTPException(400, detail=f"Unknown palette. Options: {', '.join(PALETTES)}")
    if rotate not in ROTATIONS:
        raise HTTPException(400, detail=f"Unknown rotate. Options: {', '.join(map(str, ROTATIONS))}")

    (info, path, aspect_crops, focal_x, focal_y,
     credit, license_name, cc_source) = await run_in_threadpool(_select_for_pull, display_id, playlist, shuffle)

    try:
        # A1: crop + enhance + Floyd–Steinberg dither + encode is heavy and blocking — thread it so an
        # e-ink cache miss doesn't stall the worker loop (frame_push threads its sibling render likewise).
        # Prefer an authored per-shape crop over the focal cover. Picked against the REQUESTED w/h,
        # so a portrait-hung panel asking for 1200x1600 gets the portrait composition, not a
        # landscape one. None (no crop data) => unchanged focal-cover behaviour.
        # A frame on its side (rotate) is composed for the swapped shape.
        crop_box = pick_crop_for_aspect(aspect_crops, *((h, w) if rotate else (w, h)))
        data = await run_image_work(render_for_epaper, path, w, h, palette=palette, fit=fit,
                                     focal=(focal_x, focal_y), fmt=ext,
                                     crop_box=crop_box, max_bytes=max_bytes, rotate=rotate)
    except Exception as e:
        logger.error(f"[epaper] render failed for {path.name}: {e}", exc_info=True)
        raise HTTPException(500, detail="Render failed")

    def _touch():
        with SessionLocal() as db:
            touch_active_display(db, display_id, refresh_s=interval)
    await run_in_threadpool(_touch)

    headers = {
        "X-Refresh-After": str(info["display_time"]),
        # Content hash so the e-ink pull client can change-detect a repaint without a
        # ~30s panel refresh on an unchanged frame (eink_client dedupes on this; it falls
        # back to hashing the body if the header is ever absent).
        "ETag": '"' + hashlib.sha256(data).hexdigest()[:16] + '"',
        # M6 nit: no explicit Cache-Control here — app.py's CacheHeadersMiddleware already forces
        # "no-store, no-cache, must-revalidate" on every /display/* path; setting it here too gave
        # the response two (identical, harmless, but sloppy) Cache-Control headers.
    }
    # ADR-142 decision C: no burned-in credit on the panel (render_for_epaper bakes image only) — a
    # BYOS/TRMNL client that wants to show attribution reads it from these headers instead. HTTP header
    # values must be Latin-1; a credit line/artist name is free text and may contain non-ASCII (accents,
    # em dashes, CJK names), so each value is percent-encoded UTF-8 (RFC 3986 %XX, ASCII-safe by
    # construction) — a client decodes with e.g. Python's `urllib.parse.unquote(header)` or JS's
    # `decodeURIComponent(header)`. Documented in README's e-ink section too.
    if credit:
        headers["X-Artwork-Credit"] = quote(credit, safe="")
    if license_name:
        headers["X-Artwork-License"] = quote(license_name, safe="")
    if cc_source:
        headers["X-Artwork-Source"] = quote(cc_source, safe="")

    return Response(
        content=data,
        media_type=media_type_for(ext),
        headers=headers,
    )


class TelemetryHeartbeat(BaseModel):
    artwork_id: int
    display_time_sec: int
    skipped: bool

@router.post("/api/telemetry/heartbeat")
def record_telemetry(payload: TelemetryHeartbeat, db: Session = Depends(get_db)):
    """
    Phase 6: Ingests display metrics from Canvas clients.
    """
    if config.DEMO_MODE:
        # Allowed through the demo gate so the Canvas doesn't error, but a no-op — no DB write for an
        # anonymous visitor's telemetry (core/demo.py §1).
        return Response(status_code=204)
    artwork = db.query(ArtworkModel).filter(ArtworkModel.id == payload.artwork_id).first()
    if not artwork:
        raise HTTPException(status_code=404, detail="Artwork not found")

    # Update raw telemetry
    artwork.total_display_time += payload.display_time_sec
    if payload.skipped:
        artwork.skip_count += 1

    # Phase 6 Director Affinity Calculation (v1)
    # This is a naive calculation that will be evolved.
    # Base is 1.0.
    # Skipping heavily penalizes (-0.1).
    # Natural display slightly rewards (+0.05 per 30s).
    if payload.skipped:
        artwork.affinity_score = max(0.1, artwork.affinity_score - 0.1)
    else:
        intervals = payload.display_time_sec / 30.0
        artwork.affinity_score = min(5.0, artwork.affinity_score + (0.05 * intervals))

    db.commit()
    return {"status": "ok", "affinity": artwork.affinity_score}
