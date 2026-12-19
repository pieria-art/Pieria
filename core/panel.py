"""Panel-sized Canvas images: /next-image?screen=WxH + GET /artworks/{id}/panel.jpg.

The Canvas used to decode the whole display derivative (up to 7680 px, 70-240 MB decoded, two at once
during a crossfade) to show a 4K window of it. Here the SERVER crops the window the screen will actually
show (Ken Burns' 1.12x zoom included) and ships just that.

`compute_window` is a pure re-statement of static/app.js (pickCropForAspect -> applyCropBox, else CSS
`background-size: cover` + `background-position: fx% fy%`). Keep the two in step: the client lays the
panel image out with `cover` at `origin` and runs the same Ken Burns maths from that origin, so the two
only look identical while this module reproduces the client's framing exactly.

When in doubt the answer is None and the client keeps its existing full-image path.
"""

import io
import logging
import math
import re
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from fastapi import HTTPException
from PIL import Image

from core.media import (
    DISPLAY_MAX_EDGE,
    DISPLAY_QUALITY,
    _canvas_derivative_path,
    peek_canvas_image,
    render_canvas_image,
)
from database import SessionLocal
from epaper import pick_crop_for_aspect
from models import ArtworkModel

logger = logging.getLogger("artwork-display-api")

SCREEN_MIN, SCREEN_MAX = 64, 7680
KEN_BURNS_SCALE_PCT = 112       # 1.12x; must equal SCALE in static/app.js startKenBurns (integer: no float ceil fuzz)
_SCREEN_RE = re.compile(r"^(\d{1,5})x(\d{1,5})$")


def parse_screen(raw: Optional[str]) -> Optional[tuple]:
    """'WxH' -> (w, h), or None if absent/malformed/out of range (each side SCREEN_MIN..SCREEN_MAX)."""
    if not raw:
        return None
    m = _SCREEN_RE.match(raw.strip())
    if not m:
        return None
    w, h = int(m.group(1)), int(m.group(2))
    if not (SCREEN_MIN <= w <= SCREEN_MAX and SCREEN_MIN <= h <= SCREEN_MAX):
        return None
    return w, h


@dataclass(frozen=True)
class PanelInputs:
    filename: str
    aspect_crops: Optional[dict]
    focal_x: float
    focal_y: float
    crop_width: float
    crop_height: float
    original_width: int
    original_height: int

    @classmethod
    def from_art(cls, art) -> "PanelInputs":
        return cls(
            filename=art.filename, aspect_crops=art.aspect_crops,
            focal_x=art.focal_x if isinstance(art.focal_x, (int, float)) else 0.5,
            focal_y=art.focal_y if isinstance(art.focal_y, (int, float)) else 0.5,
            crop_width=art.crop_width or 0.0, crop_height=art.crop_height or 0.0,
            original_width=art.original_width or 0, original_height=art.original_height or 0,
        )


def lookup_panel_inputs(artwork_id: int) -> PanelInputs:
    """Short-lived session, closed before any image work (M6). 404 if the artwork doesn't exist."""
    with SessionLocal() as db:
        art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
        if not art:
            raise HTTPException(404)
        return PanelInputs.from_art(art)


@dataclass(frozen=True)
class PanelWindow:
    x0: float
    y0: float
    x1: float
    y1: float
    origin_x: float   # focal point in ELEMENT space, percent 0..100
    origin_y: float


def _clamp(v: float, lo: float, hi: float) -> float:
    return min(max(v, lo), hi)


def compute_window(W: int, H: int, sw: int, sh: int, aspect_crops, fx: float, fy: float) -> PanelWindow:
    """The part of a W x H image (post-EXIF) a sw x sh element shows, plus the transform origin.
    Mirrors static/app.js for a work with no hand-set crop in ken-burns / static-crop mode."""
    box = pick_crop_for_aspect(aspect_crops, sw, sh)
    fx, fy = _clamp(fx, 0.0, 1.0), _clamp(fy, 0.0, 1.0)
    if box:
        x0, y0, x1, y1 = box
        cw, ch = (x1 - x0) * W, (y1 - y0) * H
        scale = max(sw / cw, sh / ch)

        def place(f, lo, hi, size, view):          # applyCropBox's place()
            if view >= (hi - lo) * size:
                return ((lo + hi) / 2) * size
            return min(max(f * size, lo * size + view / 2), hi * size - view / 2)

        vw, vh = sw / scale, sh / scale
        left = place(fx, x0, x1, W, vw) - vw / 2
        top = place(fy, y0, y1, H, vh) - vh / 2
        ox = _clamp((fx * W - left) * scale / sw * 100, 0, 100)
        oy = _clamp((fy * H - top) * scale / sh * 100, 0, 100)
    else:
        scale = max(sw / W, sh / H)                # CSS cover
        vw, vh = sw / scale, sh / scale
        left, top = (W - vw) * fx, (H - vh) * fy
        ox, oy = fx * 100, fy * 100
    return PanelWindow(_clamp(left / W, 0, 1), _clamp(top / H, 0, 1),
                       _clamp((left + vw) / W, 0, 1), _clamp((top + vh) / H, 0, 1),
                       round(ox, 3), round(oy, 3))


def is_hand_cropped(p: PanelInputs, W: int, H: int) -> bool:
    """app.js `userCropped`, made conservative. crop_* is stored in ORIGINAL-file pixels (what the admin
    Cropper writes, scaled by original_width), but the client compares it with the derivative's
    naturalWidth. We flag a work if EITHER comparison says cropped, so a disagreement between the two
    (capped >7680 px originals, EXIF-rotated files whose stored dims are pre-transpose) means null."""
    if not (p.crop_width > 1):
        return False
    refs = [(W, H)]
    if p.original_width > 0 and p.original_height > 0:
        refs.append((p.original_width, p.original_height))
    return any(p.crop_width < rw * 0.995 or p.crop_height < rh * 0.995 for rw, rh in refs)


def canvas_dims(src: Path, art_id: int) -> tuple:
    """(W, H) of the display derivative, i.e. what the browser sees as naturalWidth/Height — from the
    derivative's header if it exists, else computed from the source header (EXIF swap + the cap). Header
    reads only; nothing is decoded."""
    try:
        mtime = int(src.stat().st_mtime)
        dpath = _canvas_derivative_path(art_id, mtime)
        if dpath.exists():
            with Image.open(dpath) as im:
                return im.size
        with Image.open(src) as im:
            W, H = im.size
            if im.getexif().get(0x0112) in (5, 6, 7, 8):
                W, H = H, W
    except Exception:
        return (0, 0)
    if max(W, H) > DISPLAY_MAX_EDGE:
        k = DISPLAY_MAX_EDGE / max(W, H)
        W, H = max(1, round(W * k)), max(1, round(H * k))
    return W, H


def _window_for(p: PanelInputs, W: int, H: int, sw: int, sh: int) -> Optional[PanelWindow]:
    if not (W > 0 and H > 0) or is_hand_cropped(p, W, H):
        return None
    win = compute_window(W, H, sw, sh, p.aspect_crops, p.focal_x, p.focal_y)
    if win.x1 <= win.x0 or win.y1 <= win.y0:
        return None
    return win


def build_panel_payload(p: PanelInputs, art_id: int, src: Path, screen: tuple, version: int) -> Optional[dict]:
    """The `panel_image` member of /next-image, or None. Never raises."""
    try:
        sw, sh = screen
        W, H = canvas_dims(src, art_id)
        win = _window_for(p, W, H, sw, sh)
        if win is None:
            return None
        # The browser caches this URL as immutable, and the window also depends on the focal point and
        # aspect crops (editable without touching the file), so the key must cover the window too.
        tag = zlib.crc32(repr([round(v, 5) for v in (win.x0, win.y0, win.x1, win.y1)]).encode())
        return {"url": f"/artworks/{art_id}/panel.jpg?screen={sw}x{sh}&v={version}-{tag:08x}",
                "origin": {"x": win.origin_x, "y": win.origin_y}}
    except Exception as e:
        logger.warning(f"[Panel] payload for art {art_id} failed, falling back to full image: {e}")
        return None


def output_size(win: PanelWindow, W: int, H: int, sw: int, sh: int) -> tuple:
    """ceil(screen * 1.12), capped (never upscaled) to the window's native pixels, aspect kept."""
    ow, oh = math.ceil(sw * KEN_BURNS_SCALE_PCT / 100), math.ceil(sh * KEN_BURNS_SCALE_PCT / 100)
    nw, nh = (win.x1 - win.x0) * W, (win.y1 - win.y0) * H
    k = min(1.0, nw / ow, nh / oh)
    if k < 1.0:
        ow, oh = max(1, math.floor(ow * k)), max(1, math.floor(oh * k))
    return ow, oh


def render_panel_image(src: Path, art_id: int, p: PanelInputs, screen: tuple) -> Optional[bytes]:
    """Crop + LANCZOS-downscale the window out of the existing display derivative (the 150 MP original
    is only touched if the derivative doesn't exist yet). Blocking: call via run_image_work. None if the
    work has no panel image (hand-cropped / unusable). Deliberately NOT cached on disk."""
    sw, sh = screen
    data = peek_canvas_image(src, art_id) or render_canvas_image(src, art_id)
    with Image.open(io.BytesIO(data)) as img:
        W, H = img.size
        win = _window_for(p, W, H, sw, sh)
        if win is None:
            return None
        ow, oh = output_size(win, W, H, sw, sh)
        # JPEG draft: let libjpeg decode at 1/2, 1/4, 1/8 when even the reduced WHOLE image still has
        # at least ow x oh pixels in the window (draft never goes below the requested size).
        fw, fh = win.x1 - win.x0, win.y1 - win.y0
        img.draft("RGB", (math.ceil(ow / fw), math.ceil(oh / fh)))
        if img.mode != "RGB":
            img = img.convert("RGB")
        dw, dh = img.size
        box = (win.x0 * dw, win.y0 * dh, win.x1 * dw, win.y1 * dh)
        out = img.resize((ow, oh), Image.Resampling.LANCZOS, box=box)
    buf = io.BytesIO()
    out.save(buf, format="JPEG", quality=DISPLAY_QUALITY, progressive=False)
    return buf.getvalue()
