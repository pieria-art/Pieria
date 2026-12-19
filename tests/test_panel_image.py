"""Panel-sized Canvas images (core/panel.py): the window maths mirroring static/app.js, the
/next-image `screen=` payload member, and GET /artworks/{id}/panel.jpg."""

import io
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool, StaticPool

import app as app_module
import config
import core.media as core_media
import core.panel as core_panel
import core.playback as core_playback
import routers.display as routers_display
from app import app
from core.panel import compute_window, output_size, parse_screen
from database import Base, get_db
from models import ArtworkModel, PlaylistModel

# --- pure window maths -------------------------------------------------------------------------------

def _close(a, b, tol=1e-6):
    return abs(a - b) <= tol


def _win_aspect(win, W, H):
    return ((win.x1 - win.x0) * W) / ((win.y1 - win.y0) * H)


@pytest.mark.parametrize("W,H", [(6000, 4000), (3000, 5000), (4000, 4000)])
@pytest.mark.parametrize("sw,sh", [(3840, 2160), (1080, 1920), (1000, 1000)])
@pytest.mark.parametrize("fx,fy", [(0.5, 0.5), (0.0, 0.0), (1.0, 1.0), (0.05, 0.9)])
def test_cover_window_matches_screen_aspect_and_focal(W, H, sw, sh, fx, fy):
    win = compute_window(W, H, sw, sh, None, fx, fy)
    assert 0 <= win.x0 < win.x1 <= 1 and 0 <= win.y0 < win.y1 <= 1
    assert _close(_win_aspect(win, W, H), sw / sh, 1e-6)
    assert (win.origin_x, win.origin_y) == (round(fx * 100, 3), round(fy * 100, 3))
    # CSS cover: window left = (W - viewW) * fx, so focal 0 pins the left/top edge, 1 the right/bottom.
    if fx == 0.0:
        assert win.x0 == 0
    if fx == 1.0:
        assert _close(win.x1, 1.0)
    if fy == 0.0:
        assert win.y0 == 0
    if fy == 1.0:
        assert _close(win.y1, 1.0)


def test_cover_window_center_focal_is_centered():
    win = compute_window(6000, 4000, 1080, 1920, None, 0.5, 0.5)
    assert _close(win.x0 + win.x1, 1.0) and _close(win.y0, 0) and _close(win.y1, 1)


def test_aspect_crop_window_inside_box_and_aspect_matches():
    crops = {"16:9": [0.1, 0.2, 0.9, 0.7], "9:16": [0.3, 0.0, 0.6, 1.0]}
    W, H = 6000, 4000
    # landscape screen picks the 16:9 box; the box is wider than the 4:3-ish screen needs? use 16:10
    win = compute_window(W, H, 1920, 1200, crops, 0.5, 0.5)
    assert 0.1 - 1e-9 <= win.x0 and win.x1 <= 0.9 + 1e-9 and 0.2 - 1e-9 <= win.y0 and win.y1 <= 0.7 + 1e-9
    assert _close(_win_aspect(win, W, H), 1920 / 1200, 1e-6)
    # portrait screen picks the 9:16 box
    win = compute_window(W, H, 1080, 1920, crops, 0.5, 0.5)
    assert 0.3 - 1e-9 <= win.x0 and win.x1 <= 0.6 + 1e-9
    assert _close(_win_aspect(win, W, H), 1080 / 1920, 1e-6)


def test_aspect_crop_exact_fit_equals_box_and_centres_origin_on_focal():
    # Box is exactly 16:9 in pixels (0.8*6000 : 0.45*... choose H so ratio holds) -> window == box.
    W, H = 6400, 3600
    crops = {"16:9": [0.25, 0.0, 0.75, 1.0]}   # 3200x3600?? not 16:9 -> overflow axis exercised below
    win = compute_window(W, H, 1920, 1080, crops, 0.5, 0.5)
    # box is 3200x3600 (taller than 16:9): scale from width, window height = 3200*9/16=1800 centred
    assert _close(win.x0, 0.25) and _close(win.x1, 0.75)
    assert _close(win.y1 - win.y0, 0.5) and _close(win.y0, 0.25)
    assert (win.origin_x, win.origin_y) == (50.0, 50.0)


def test_aspect_crop_focal_at_edges_is_clamped_inside_box():
    W, H = 6400, 3600
    crops = {"16:9": [0.25, 0.0, 0.75, 1.0]}
    top = compute_window(W, H, 1920, 1080, crops, 0.5, 0.0)       # focal at top edge
    bot = compute_window(W, H, 1920, 1080, crops, 0.5, 1.0)
    assert _close(top.y0, 0.0) and _close(top.y1, 0.5)
    assert _close(bot.y0, 0.5) and _close(bot.y1, 1.0)
    # origin = focal position in element space: top edge -> 0%, bottom -> 100%
    assert _close(top.origin_y, 0.0) and _close(bot.origin_y, 100.0)
    # a focal outside the box still keeps the window within it
    left = compute_window(W, H, 1080, 1920, {"9:16": [0.4, 0.0, 0.6, 1.0]}, 0.0, 0.5)
    assert left.x0 >= 0.4 - 1e-9 and left.x1 <= 0.6 + 1e-9


def test_full_frame_crop_box_is_ignored_like_the_client():
    a = compute_window(6000, 4000, 1920, 1080, {"16:9": [0, 0, 1, 1]}, 0.3, 0.6)
    b = compute_window(6000, 4000, 1920, 1080, None, 0.3, 0.6)
    assert a == b


def test_output_size_ceil_scale_and_never_upscales():
    win = compute_window(6000, 4000, 3840, 2160, None, 0.5, 0.5)
    assert output_size(win, 6000, 4000, 3840, 2160) == (4301, 2420)   # ceil(x * 1.12)
    # tiny source: native window is below screen*1.12 -> capped, aspect kept, never above native
    win = compute_window(1600, 1000, 3840, 2160, None, 0.5, 0.5)
    ow, oh = output_size(win, 1600, 1000, 3840, 2160)
    nw, nh = (win.x1 - win.x0) * 1600, (win.y1 - win.y0) * 1000
    assert ow <= nw + 1e-6 and oh <= nh + 1e-6
    assert abs(ow / oh - 3840 / 2160) < 0.01


@pytest.mark.parametrize("raw,expect", [
    ("1920x1080", (1920, 1080)), ("64x64", (64, 64)), ("7680x7680", (7680, 7680)),
    ("63x1080", None), ("1920x7681", None), ("0x0", None), ("axb", None), ("1920", None),
    ("1920x1080x2", None), ("-5x100", None), ("", None), (None, None), ("1920X1080", None),
])
def test_parse_screen(raw, expect):
    assert parse_screen(raw) == expect


# --- routes ------------------------------------------------------------------------------------------

@pytest.fixture
def client(tmp_path, monkeypatch):
    lib = tmp_path / "_Library"
    monkeypatch.setattr(app_module, "LIBRARY_DIR", lib)
    monkeypatch.setattr(routers_display, "LIBRARY_DIR", lib)
    monkeypatch.setattr(core_playback, "LIBRARY_DIR", lib)
    monkeypatch.setattr(core_media, "DERIVATIVES_DIR", tmp_path / "_derivatives")
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    sf = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    db = sf()
    for mod in (routers_display, core_media, core_panel):
        monkeypatch.setattr(mod, "SessionLocal", sf)

    def _override_db():
        yield db
    app.dependency_overrides[get_db] = _override_db
    with TestClient(app) as c:
        yield c, db
    app.dependency_overrides.clear()
    db.close()


@pytest.fixture
def make(client):
    c, db = client
    n = {"i": 0}

    def _make(size=(3000, 2000), **kw):
        n["i"] += 1
        name = f"_panel{n['i']}.jpg"
        routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
        img = Image.new("RGB", size, (30, 90, 160))
        img.save(routers_display.LIBRARY_DIR / name, format="JPEG", quality=85)
        art = ArtworkModel(filename=name, title="t", status="approved",
                           original_width=size[0], original_height=size[1],
                           crop_x=0.0, crop_y=0.0, crop_width=float(size[0]), crop_height=float(size[1]), **kw)
        db.add(art); db.commit(); db.refresh(art)
        pl = db.query(PlaylistModel).filter(PlaylistModel.name == "default").first()
        if pl is None:
            pl = PlaylistModel(name="default"); db.add(pl)
        pl.artworks.append(art); db.commit()
        return art

    return c, db, _make


def _next(c, **params):
    r = c.get("/next-image", params={"playlist_name": "default", **params})
    assert r.status_code == 200, r.text
    return r.json()


def test_payload_unchanged_without_screen(make):
    c, _, mk = make
    mk()
    assert "panel_image" not in _next(c)
    assert "panel_image" not in _next(c, screen="garbage")
    assert "panel_image" not in _next(c, screen="10x10")        # out of range -> ignored, not an error
    assert "panel_image" not in _next(c, screen="9999x9999")


def test_payload_has_panel_image_with_screen(make):
    c, _, mk = make
    art = mk(focal_x=0.2, focal_y=0.7)
    d = _next(c, screen="1920x1080")
    p = d["panel_image"]
    assert p["url"].startswith(f"/artworks/{art.id}/panel.jpg?screen=1920x1080&v=")
    assert p["origin"] == {"x": 20.0, "y": 70.0}
    assert p["url"].split("&v=")[1].startswith(d["image_url"].split("?v=")[1] + "-")


def test_panel_url_changes_when_the_framing_is_edited(make):
    """The URL is cached as immutable: a focal edit doesn't touch the file's mtime, so it must change the key."""
    c, db, mk = make
    art = mk(size=(3000, 1000), focal_x=0.2)
    before = _next(c, screen="1000x1000")["panel_image"]["url"]
    assert _next(c, screen="1000x1000")["panel_image"]["url"] == before
    art.focal_x = 0.8
    db.commit()
    assert _next(c, screen="1000x1000")["panel_image"]["url"] != before


def test_panel_image_null_for_hand_cropped_work(make):
    c, db, mk = make
    art = mk()
    art.crop_x, art.crop_y, art.crop_width, art.crop_height = 100.0, 100.0, 1500.0, 1000.0
    db.commit()
    assert _next(c, screen="1920x1080")["panel_image"] is None


def test_demo_mode_next_image_has_no_panel_member(make, monkeypatch):
    c, db, mk = make
    mk()
    monkeypatch.setattr(config, "DEMO_MODE", True)
    r = c.get("/next-image", params={"playlist_name": "default", "screen": "1920x1080"})
    assert r.status_code == 200 and "panel_image" not in r.json()


def test_panel_route_handler_404_in_demo_even_if_gate_open(make, monkeypatch):
    import asyncio
    c, _, mk = make
    art = mk()
    monkeypatch.setattr(config, "DEMO_MODE", True)
    with pytest.raises(Exception) as ei:
        asyncio.run(routers_display.get_artwork_panel(art.id, "1920x1080"))
    assert getattr(ei.value, "status_code", None) == 404


def test_panel_jpg_renders_window_baseline_and_never_upscales(make):
    c, _, mk = make
    art = mk(size=(3000, 2000), focal_x=0.5, focal_y=0.5)
    r = c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "1000x500"})
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    assert "immutable" in r.headers["cache-control"]
    im = Image.open(io.BytesIO(r.content))
    assert im.size == (1120, 560)                    # ceil(1000*1.12) x ceil(500*1.12)
    assert "progressive" not in im.info and "progression" not in im.info
    # 4K screen on a 3000x2000 source: window 3000x1688 native < 4301x2419 -> capped, same aspect
    r = c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "3840x2160"})
    w, h = Image.open(io.BytesIO(r.content)).size
    assert w <= 3000 and h <= 2000 and abs(w / h - 3840 / 2160) < 0.01


def test_panel_jpg_crops_the_focal_side(make):
    c, _, mk = make
    routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    art = mk(size=(2000, 1000), focal_x=0.0, focal_y=0.5)
    # replace the file with left half red / right half blue
    im = Image.new("RGB", (2000, 1000), (0, 0, 255))
    im.paste((255, 0, 0), (0, 0, 1000, 1000))
    im.save(routers_display.LIBRARY_DIR / art.filename, format="JPEG", quality=95)
    r = c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "500x1000"})   # tall window: 500x1000 of source
    out = Image.open(io.BytesIO(r.content)).convert("RGB")
    assert out.getpixel((out.width // 2, out.height // 2))[0] > 200            # left edge window -> red


def test_panel_jpg_errors(make):
    c, _, mk = make
    art = mk()
    assert c.get(f"/artworks/{art.id}/panel.jpg").status_code == 400
    assert c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "abc"}).status_code == 400
    assert c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "10x10"}).status_code == 400
    assert c.get("/artworks/99999/panel.jpg", params={"screen": "1920x1080"}).status_code == 404
    art2 = mk()
    (routers_display.LIBRARY_DIR / art2.filename).unlink()
    assert c.get(f"/artworks/{art2.id}/panel.jpg", params={"screen": "1920x1080"}).status_code == 404


def test_panel_jpg_404_for_hand_cropped(make):
    c, db, mk = make
    art = mk()
    art.crop_width, art.crop_height = 1000.0, 1000.0
    db.commit()
    assert c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "1920x1080"}).status_code == 404


def test_panel_is_not_disk_cached(make):
    c, _, mk = make
    art = mk()
    c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "800x600"})
    names = [p.name for p in core_media.DERIVATIVES_DIR.glob("*")]
    assert names and all("panel" not in n for n in names) and len(names) == 1   # only the display derivative


def test_aspect_crops_flow_through_payload_origin(make):
    c, _, mk = make
    mk(size=(6400, 3600), focal_x=0.5, focal_y=0.0,
       aspect_crops_json=json.dumps({"16:9": [0.25, 0.0, 0.75, 1.0]}))
    p = _next(c, screen="1920x1080")["panel_image"]
    assert p["origin"] == {"x": 50.0, "y": 0.0}


def test_exif_rotated_source_uses_transposed_dims(make):
    c, _, mk = make
    art = mk(size=(2000, 1000))
    # stored crop = whole file in PRE-transpose dims, which the client itself reads as "cropped" for a
    # rotated work (quirk, mirrored -> null); use no crop here to exercise the dims logic.
    art.crop_width = art.crop_height = 0.0
    _.commit()
    im = Image.new("RGB", (2000, 1000), (10, 10, 10))
    ex = im.getexif(); ex[0x0112] = 6        # needs a 90 degree turn -> browser sees 1000x2000
    im.save(routers_display.LIBRARY_DIR / art.filename, format="JPEG", exif=ex)
    r = c.get(f"/artworks/{art.id}/panel.jpg", params={"screen": "100x200"})
    assert r.status_code == 200, r.text
    w, h = Image.open(io.BytesIO(r.content)).size
    assert (w, h) == (112, 224), (r.status_code, r.content[:200])


def test_eink_pull_and_selection_unaffected(make):
    c, db, mk = make
    mk(size=(900, 1200))
    r = c.get("/display/eink1/current.png?w=400&h=300")
    assert r.status_code == 200 and Image.open(io.BytesIO(r.content)).size == (400, 300)
    from core.playback import select_next_image_sync
    info = select_next_image_sync("default", None, "x", 1, db)
    assert "panel_image" not in info


# --- no DB session held across the render ------------------------------------------------------------

def test_no_db_session_held_during_panel_render(tmp_path, monkeypatch):
    lib = tmp_path / "_Library"
    lib.mkdir()
    monkeypatch.setattr(app_module, "LIBRARY_DIR", lib)
    monkeypatch.setattr(routers_display, "LIBRARY_DIR", lib)
    monkeypatch.setattr(core_media, "DERIVATIVES_DIR", tmp_path / "_derivatives")
    engine = create_engine(f"sqlite:///{tmp_path / 'p.db'}", poolclass=QueuePool, pool_size=1,
                           max_overflow=0, pool_timeout=3, connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    sf = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    Image.new("RGB", (800, 600), (1, 2, 3)).save(lib / "a.jpg", format="JPEG")
    with sf() as s:
        a = ArtworkModel(filename="a.jpg", status="approved", original_width=800, original_height=600)
        s.add(a); s.commit(); aid = a.id
    for mod in (routers_display, core_media, core_panel):
        monkeypatch.setattr(mod, "SessionLocal", sf)
    seen = []
    real = core_panel.render_panel_image

    def spy(*a, **k):
        seen.append(engine.pool.checkedout())
        return real(*a, **k)

    monkeypatch.setattr(routers_display, "render_panel_image", spy)
    with TestClient(app) as c:
        r = c.get(f"/artworks/{aid}/panel.jpg", params={"screen": "400x300"})
    assert r.status_code == 200
    assert seen == [0]
    engine.dispose()
