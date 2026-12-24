"""The Track B e-ink pull endpoint (/display/{display_id}/current.{ext}).

This is the whole low-power surface: an e-ink frame wakes, GETs one URL, paints, and deep-sleeps for
`X-Refresh-After` seconds. It had no test coverage at all, despite being the only render path a dumb
client can reach — so a regression here is invisible until it shows up on glass at the bench.
"""

import io
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as app_module
import core.media as core_media
import routers.display as routers_display
from app import app
from database import Base, get_db
from models import ActiveDisplayModel, ArtworkModel, PlaylistModel


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Same dual-patch isolation as test_display_image.py: the route reads its own LIBRARY_DIR binding.
    monkeypatch.setattr(app_module, "LIBRARY_DIR", tmp_path / "_Library")
    monkeypatch.setattr(routers_display, "LIBRARY_DIR", tmp_path / "_Library")

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    db = session_factory()

    # M6 (INFRA-D075): the pull endpoint no longer takes Depends(get_db) for its selection/lookup or
    # render steps — it opens its own short sessions via routers.display.SessionLocal, and
    # /artworks/{id}/display.jpg (also exercised here) via core.media.lookup_artwork_filename's
    # core.media.SessionLocal. Redirect both (established dual-patch pattern).
    monkeypatch.setattr(routers_display, "SessionLocal", session_factory)
    monkeypatch.setattr(core_media, "SessionLocal", session_factory)

    def _override_db():
        yield db
    app.dependency_overrides[get_db] = _override_db
    with TestClient(app) as c:
        yield c, db
    app.dependency_overrides.clear()
    db.close()


@pytest.fixture
def seeded(client):
    """One approved artwork in one playlist — the minimum a pull needs to resolve."""
    c, db = client
    routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    # a non-square source so any aspect handling is actually exercised
    Image.new("RGB", (900, 1200), (150, 90, 40)).save(
        routers_display.LIBRARY_DIR / "_pull.jpg", format="JPEG", quality=85
    )
    art = ArtworkModel(filename="_pull.jpg", title="t", status="approved",
                       focal_x=0.42, focal_y=0.25)
    db.add(art); db.commit(); db.refresh(art)
    pl = PlaylistModel(name="default")
    pl.artworks.append(art)
    db.add(pl); db.commit()
    return c, db, art


def test_pull_returns_exact_requested_size(seeded):
    c, _, _ = seeded
    r = c.get("/display/eink1/current.png?w=1600&h=1200")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(r.content)).size == (1600, 1200)


def test_pull_honours_portrait_dimensions(seeded):
    """A portrait panel must get a portrait composition, not a rotated landscape one."""
    c, _, _ = seeded
    r = c.get("/display/eink1/current.png?w=1200&h=1600")
    assert r.status_code == 200
    assert Image.open(io.BytesIO(r.content)).size == (1200, 1600)


def test_pull_sends_sleep_and_change_detection_headers(seeded):
    """The client deep-sleeps on X-Refresh-After and skips a ~9s repaint when the ETag is unchanged."""
    c, _, _ = seeded
    r = c.get("/display/eink1/current.png")
    assert r.status_code == 200
    assert int(r.headers["X-Refresh-After"]) > 0
    assert r.headers["ETag"]
    assert "no-store" in r.headers["Cache-Control"]
    # same artwork, same params -> same bytes -> same ETag, so the panel doesn't needlessly refresh
    assert c.get("/display/eink1/current.png").headers["ETag"] == r.headers["ETag"]


def test_pull_sends_attribution_headers_for_cc_by_percent_encoded(client):
    """ADR-142 decision C: no burned-in credit, but the pull response carries it in headers — percent-
    encoded UTF-8 so a non-ASCII credit line stays a valid (Latin-1) header value."""
    c, db = client
    routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (900, 1200), (150, 90, 40)).save(
        routers_display.LIBRARY_DIR / "_credit.jpg", format="JPEG", quality=85)
    art = ArtworkModel(filename="_credit.jpg", title="Cosmic Cliffs", status="approved",
                        license="CC-BY-4.0", attribution="ESA/Webb, NASA & CSA, A. Martél",
                        origin_url="https://esawebb.org/images/cliffs")
    db.add(art); db.commit(); db.refresh(art)
    pl = PlaylistModel(name="default")
    pl.artworks.append(art)
    db.add(pl); db.commit()

    r = c.get("/display/eink1/current.png")
    assert r.status_code == 200
    from urllib.parse import unquote
    assert unquote(r.headers["X-Artwork-Credit"]) == "ESA/Webb, NASA & CSA, A. Martél"
    assert unquote(r.headers["X-Artwork-License"]) == "CC BY 4.0"
    assert unquote(r.headers["X-Artwork-Source"]) == "https://esawebb.org/images/cliffs"
    # header values themselves must be pure ASCII (Latin-1-safe)
    r.headers["X-Artwork-Credit"].encode("ascii")


def test_pull_omits_attribution_headers_for_pd_work(seeded):
    c, _, _ = seeded
    r = c.get("/display/eink1/current.png")
    assert "X-Artwork-Credit" not in r.headers
    assert "X-Artwork-License" not in r.headers
    assert "X-Artwork-Source" not in r.headers


def test_pull_omits_attribution_headers_for_pd_work_with_a_courtesy_credit(client):
    """A PD/CC0 row may still carry a non-empty `attribution` (the v1 seed path sets it from
    credit_line unconditionally, license-agnostic) — that must NOT leak into the pull headers, which
    are attribution-obligation-only (CC BY), per README's e-ink section and the endpoint's docstring."""
    c, db = client
    routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (900, 1200), (150, 90, 40)).save(
        routers_display.LIBRARY_DIR / "_pd_credit.jpg", format="JPEG", quality=85)
    art = ArtworkModel(filename="_pd_credit.jpg", title="Public Domain Work", status="approved",
                        license="PDM-1.0", attribution="Collection of Some Museum",
                        origin_url="https://museum.test/work")
    db.add(art); db.commit(); db.refresh(art)
    pl = PlaylistModel(name="default")
    pl.artworks.append(art)
    db.add(pl); db.commit()

    r = c.get("/display/eink1/current.png")
    assert r.status_code == 200
    assert "X-Artwork-Credit" not in r.headers
    assert "X-Artwork-License" not in r.headers
    assert "X-Artwork-Source" not in r.headers


def test_pull_rejects_unknown_extension_and_palette(seeded):
    c, _, _ = seeded
    assert c.get("/display/eink1/current.gif").status_code == 404
    assert c.get("/display/eink1/current.png?palette=nope").status_code == 400


def test_pull_404s_when_no_playlist_exists(client):
    c, _ = client
    assert c.get("/display/eink1/current.png").status_code == 404


def test_pull_404s_when_the_file_is_missing(seeded):
    """A DB row whose file vanished must 404, not 500 — the client backs off instead of hard-failing."""
    c, _, _ = seeded
    (routers_display.LIBRARY_DIR / "_pull.jpg").unlink()
    assert c.get("/display/eink1/current.png").status_code == 404


def test_pull_bmp_format(seeded):
    c, _, _ = seeded
    r = c.get("/display/eink1/current.bmp?w=200&h=150")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/bmp"
    assert Image.open(io.BytesIO(r.content)).size == (200, 150)


def test_pull_skips_empty_playlists_that_sort_first(client):
    """THE out-of-box bug (found on the first real .img flash, 2026-07-21).

    Seeding creates several empty starter galleries BEFORE a downloaded pack lands, so the pack's
    playlist is not the lowest id. The pull used `ORDER BY id LIMIT 1`, resolved to an EMPTY playlist,
    and 404'd forever on a brand-new device — while /playlists and /artworks both looked perfectly
    healthy and the panel simply held its last frame. Resolve to something PLAYABLE instead.

    Built in creation order (empties first, pack last) because that is exactly how a real first boot
    produces it — and because re-assigning primary keys after commit would orphan the m2m rows and
    fake the failure for the wrong reason.
    """
    c, db = client
    for name in ("The Masterpieces", "Landscapes & Horizons", "Faces of Antiquity"):
        db.add(PlaylistModel(name=name))
    db.commit()

    routers_display.LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (900, 1200), (150, 90, 40)).save(
        routers_display.LIBRARY_DIR / "_oob.jpg", format="JPEG", quality=85)
    art = ArtworkModel(filename="_oob.jpg", title="Mona Lisa", status="approved")
    db.add(art); db.commit(); db.refresh(art)
    pack = PlaylistModel(name="Masterpieces")
    pack.artworks.append(art)
    db.add(pack); db.commit()

    # Precondition: the lowest-id playlist is empty — i.e. the shape that used to strand the device.
    first = db.query(PlaylistModel).order_by(PlaylistModel.id).first()
    assert first.name == "The Masterpieces" and len(first.artworks) == 0

    r = c.get("/display/eink1/current.png?w=800&h=600")
    assert r.status_code == 200, "an empty playlist sorting first must not strand the display"
    assert Image.open(io.BytesIO(r.content)).size == (800, 600)


def test_pull_404s_only_when_nothing_is_playable(client):
    """With no art anywhere the 404 is correct — and should say so, rather than claiming no playlists."""
    c, db = client
    p = PlaylistModel(name="empty")
    db.add(p); db.commit()
    r = c.get("/display/eink1/current.png")
    assert r.status_code == 404
    assert "artwork" in r.json()["detail"].lower()


# --- ADR-121: the pull's own reported cadence widens the KNOWN window --------------------------
# The bench incident: a 30s playlist behind a fixed EINK_MIN_INTERVAL (900s) made the old rule's
# 2*display_time=60s window hide the panel for 14 of every 15 minutes even though it never missed a
# pull. `seeded`'s playlist ("default") is left at PlaylistModel's default display_time=30, so the
# OLD rule's window is exactly 60s here — the boundary this fix must move.

def _age(db, display_id, seconds):
    row = db.query(ActiveDisplayModel).filter(ActiveDisplayModel.display_id == display_id).first()
    row.last_seen_at = datetime.now(UTC) - timedelta(seconds=seconds)
    db.commit()


def test_pull_with_interval_keeps_the_display_known_past_the_old_window(seeded):
    c, db, _ = seeded
    r = c.get("/display/eink1/current.png", params={"interval": 900})
    assert r.status_code == 200
    _age(db, "eink1", 1700)   # past the old 60s window, inside 2*interval=1800s

    displays = c.get("/api/remote/displays").json()
    assert len(displays) == 1
    assert displays[0]["display_id"] == "eink1"
    assert displays[0]["live"] is False


def test_pull_without_interval_keeps_the_old_rule(seeded):
    c, db, _ = seeded
    r = c.get("/display/eink1/current.png")
    assert r.status_code == 200
    _age(db, "eink1", 90)     # past the old 60s window

    assert c.get("/api/remote/displays").json() == []


def test_pull_interval_below_15_is_rejected(seeded):
    c, _, _ = seeded
    assert c.get("/display/eink1/current.png", params={"interval": 5}).status_code == 422


def test_paused_display_pull_holds_the_current_frame_and_unpausing_advances(seeded):
    """ADR-147: pause is one server-side flag, so the e-ink pull holds its frame too."""
    from core.playback import set_display_paused
    c, db, art = seeded
    Image.new("RGB", (900, 1200), (10, 200, 90)).save(routers_display.LIBRARY_DIR / "_pull2.jpg", format="JPEG")
    art2 = ArtworkModel(filename="_pull2.jpg", title="t2", status="approved")
    db.add(art2)
    db.commit()
    db.refresh(art2)
    pl = db.query(PlaylistModel).filter_by(name="default").one()
    pl.artworks.append(art2)
    db.commit()

    first = c.get("/display/eink1/current.png?w=64&h=64")
    set_display_paused(db, "eink1", True)
    held = [c.get("/display/eink1/current.png?w=64&h=64") for _ in range(3)]
    assert all(h.headers["ETag"] == first.headers["ETag"] for h in held)
    set_display_paused(db, "eink1", False)
    assert c.get("/display/eink1/current.png?w=64&h=64").headers["ETag"] != first.headers["ETag"]


# --- TRMNL device presets ------------------------------------------------------------------------------

def _ihdr_of(data: bytes):
    return data[24], data[25]


def test_device_preset_trmnl_og(seeded):
    c, _, _ = seeded
    r = c.get("/display/trmnl/current.png?device=trmnl-og")
    assert r.status_code == 200
    assert Image.open(io.BytesIO(r.content)).size == (800, 480)
    assert _ihdr_of(r.content) == (1, 0)
    assert int(r.headers["content-length"]) == len(r.content) <= 90000


def test_device_preset_trmnl_x_is_16_grey(seeded):
    c, _, _ = seeded
    r = c.get("/display/trmnl/current.png?device=trmnl-x")
    assert Image.open(io.BytesIO(r.content)).size == (1872, 1404)
    assert _ihdr_of(r.content)[1] == 0 and len(r.content) <= 750000


def test_explicit_params_override_preset(seeded):
    c, _, _ = seeded
    r = c.get("/display/trmnl/current.png?device=trmnl-og&w=400&h=300&palette=gray4")
    assert Image.open(io.BytesIO(r.content)).size == (400, 300)
    assert _ihdr_of(r.content) == (2, 0)


def test_unknown_device_is_400(seeded):
    c, _, _ = seeded
    r = c.get("/display/trmnl/current.png?device=nope")
    assert r.status_code == 400 and "trmnl-og" in r.json()["detail"]


def test_no_device_keeps_old_defaults(seeded):
    c, _, _ = seeded
    r = c.get("/display/eink1/current.png")
    assert Image.open(io.BytesIO(r.content)).size == (1600, 1200)
    assert _ihdr_of(r.content)[1] == 3  # spectra6 palette PNG
    assert "content-length" in r.headers


def test_eink_devices_listing(client):
    c, _ = client
    rows = c.get("/api/settings/eink-devices").json()
    assert {r["id"] for r in rows} == {"trmnl-og", "trmnl-og-2bit", "trmnl-x"}
    assert all({"w", "h", "palette", "max_bytes", "label"} <= set(r) for r in rows)


def test_rotate_keeps_panel_size_and_picks_the_turned_crop(seeded, monkeypatch):
    c, db, art = seeded
    art.aspect_crops_json = '{"16:9": [0, 0, 1, 0.4], "9:16": [0.2, 0, 0.8, 1]}'
    db.commit()
    seen = {}
    real = routers_display.render_for_epaper

    def spy(*a, **k):
        seen.update(k)
        return real(*a, **k)
    monkeypatch.setattr(routers_display, "render_for_epaper", spy)
    r = c.get("/display/trmnl/current.png?device=trmnl-og&rotate=270")
    assert Image.open(io.BytesIO(r.content)).size == (800, 480)
    assert seen["crop_box"] == (0.2, 0.0, 0.8, 1.0) and seen["rotate"] == 270
    c.get("/display/trmnl/current.png?device=trmnl-og")
    assert seen["crop_box"] == (0.0, 0.0, 1.0, 0.4) and seen["rotate"] == 0


def test_bad_rotate_is_400(seeded):
    c, _, _ = seeded
    assert c.get("/display/trmnl/current.png?device=trmnl-og&rotate=45").status_code == 400
