"""
Catalog endpoint tests — split manifest (index + per-collection) + lazy add.

A temp catalog dir with controlled fixtures is wired in via routers.catalog.CATALOG_DIR; the remote image
download is mocked; library/playlist writes go to a tmp dir. No network is touched.
"""

import io
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as app_module
import core.downloads as core_downloads
import federation
import routers.catalog as routers_catalog
import routers.settings as routers_settings
from app import app
from database import Base, get_db
from models import ArtworkModel, PlaylistModel, SubscriptionModel, playlist_artwork
from tests.http_fakes import stream_via_get

ITEM_A = {
    "title": "Test Sunrise", "agent_name": "A. Painter", "agent_role": "Painter",
    "creation_date": "1872", "date_display": "1872", "medium": "Oil on canvas",
    "cultural_context": "Impressionism", "description_narrative": "A test placard.", "tags": "sea, dawn",
    "source": "Test Museum", "license": "Public Domain",
    "source_url": "https://example.test/a/full.jpg", "thumbnail_url": "https://example.test/a/thumb.jpg",
}
ITEM_B = dict(ITEM_A, title="Test Dusk", source_url="https://example.test/b/full.jpg",
              thumbnail_url="https://example.test/b/thumb.jpg", focal_point=[0.25, 0.75])


@pytest.fixture(autouse=True)
def _no_dns(monkeypatch):
    monkeypatch.setattr(federation, "_assert_public_url", lambda url: None)   # fake hosts; DNS is not under test here


@pytest.fixture
def client(monkeypatch, tmp_path):
    # In-memory DB
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine, autocommit=False, autoflush=False)()

    def _override_db():
        yield db
    app.dependency_overrides[get_db] = _override_db

    # Temp split catalog fixtures
    cat = tmp_path / "catalog"
    cat.mkdir()
    (cat / "index.json").write_text(json.dumps({"version": 1, "collections": [
        {"id": "demo", "title": "Demo", "description": "d", "source": "Test Museum",
         "license": "Public Domain", "count": 2, "cover_thumbnail": ITEM_A["thumbnail_url"]},
        {"id": "ranked", "title": "Ranked", "description": "r", "source": "Test Museum",
         "license": "Public Domain", "count": 3, "cover_thumbnail": ITEM_A["thumbnail_url"]},
    ]}))
    (cat / "demo.json").write_text(json.dumps({
        "id": "demo", "title": "Demo", "description": "d", "source": "Test Museum",
        "license": "Public Domain", "items": [ITEM_A, ITEM_B],
    }))
    # A dedicated collection with distinct featured_rank values (unlike ITEM_A/ITEM_B, which tie at
    # the default) so fame-sort ordering + item_index re-mapping can be tested independently of the
    # other "demo" tests, which all assume original-order-preserved (tied rank) semantics.
    RANKED_LOW = dict(ITEM_A, title="Ranked Low", source_url="https://example.test/low/full.jpg",
                       thumbnail_url="https://example.test/low/thumb.jpg", featured_rank=5)
    RANKED_MID = dict(ITEM_A, title="Ranked Mid", source_url="https://example.test/mid/full.jpg",
                       thumbnail_url="https://example.test/mid/thumb.jpg", featured_rank=50)
    RANKED_HIGH = dict(ITEM_A, title="Ranked High", source_url="https://example.test/high/full.jpg",
                        thumbnail_url="https://example.test/high/thumb.jpg", featured_rank=95)
    (cat / "ranked.json").write_text(json.dumps({
        "id": "ranked", "title": "Ranked", "description": "r", "source": "Test Museum",
        "license": "Public Domain", "items": [RANKED_LOW, RANKED_MID, RANKED_HIGH],
    }))
    # /api/catalog* now lives in routers/catalog.py — it reads its own CATALOG_DIR/ARTWORK_ROOT
    # bindings, so that's the module to patch (no app_module copies exist anymore).
    monkeypatch.setattr(routers_catalog, "CATALOG_DIR", cat)

    # Redirect library/playlist writes
    monkeypatch.setattr(app_module, "LIBRARY_DIR", tmp_path)
    monkeypatch.setattr(core_downloads, "LIBRARY_DIR", tmp_path)
    monkeypatch.setattr(routers_catalog, "LIBRARY_DIR", tmp_path)   # local-pack asset reference (ADR-044)
    monkeypatch.setattr(app_module, "ARTWORK_ROOT", tmp_path)
    monkeypatch.setattr(routers_catalog, "ARTWORK_ROOT", tmp_path)

    # Mock the high-res download with a real tiny PNG
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), (10, 20, 30)).save(buf, format="PNG")
    png = buf.getvalue()

    class _Resp:
        status_code = 200
        content = png

    class _Client:
        def __init__(self, *a, **k): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, url, **k): return _Resp()
        stream = stream_via_get

    monkeypatch.setattr(app_module.httpx, "AsyncClient", _Client)

    with TestClient(app) as c:
        yield c, db
    app.dependency_overrides.clear()
    db.close()


def test_index_returns_collection_summaries(client):
    c, _ = client
    r = c.get("/api/catalog")
    assert r.status_code == 200
    data = r.json()
    assert [col["id"] for col in data["collections"]] == ["demo", "ranked"]
    assert data["collections"][0]["count"] == 2
    assert "cover_thumbnail" in data["collections"][0]
    # Index must NOT inline items (that's the per-collection endpoint).
    assert "items" not in data["collections"][0]


def test_collection_returns_items_with_added_flag(client):
    c, _ = client
    r = c.get("/api/catalog/demo")
    assert r.status_code == 200
    items = r.json()["items"]
    assert len(items) == 2
    assert all(it["added"] is False for it in items)


def test_unknown_collection_404(client):
    c, _ = client
    assert c.get("/api/catalog/nope").status_code == 404


def test_add_creates_artwork_and_flips_added(client):
    c, db = client
    r = c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    assert r.status_code == 200, r.text
    art = db.query(ArtworkModel).filter(ArtworkModel.source_url == ITEM_A["source_url"]).first()
    assert art is not None and art.status == "approved" and art.title == "Test Sunrise"
    assert art.original_width == 40 and art.original_height == 30
    # added flag now true for item 0
    items = c.get("/api/catalog/demo").json()["items"]
    assert items[0]["added"] is True and items[1]["added"] is False


def _record_downloads(monkeypatch):
    seen = []
    real = routers_catalog._download_image_to_library

    async def _spy(url, **k):
        seen.append(url)
        return await real(url, **k)
    monkeypatch.setattr(routers_catalog, "_download_image_to_library", _spy)
    return seen


def test_add_download_url_fetched_but_source_url_stored(client, monkeypatch, tmp_path):
    c, db = client
    seen = _record_downloads(monkeypatch)
    item = dict(ITEM_A, title="Big Original", source_url="https://example.test/big/full.jpg",
                thumbnail_url="https://example.test/big/t.jpg",
                download_url="https://example.test/big/archive-3840.jpg")
    (tmp_path / "catalog" / "demo.json").write_text(json.dumps(
        {"id": "demo", "title": "Demo", "items": [item]}))
    r = c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    assert r.status_code == 200, r.text
    assert seen == ["https://example.test/big/archive-3840.jpg"]
    art = db.query(ArtworkModel).one()
    assert art.source_url == item["source_url"]
    assert art.origin_url == item["source_url"]
    # dedup is on source_url: the "added" flag flips and a re-add is a no-op
    assert c.get("/api/catalog/demo").json()["items"][0]["added"] is True
    c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    assert db.query(ArtworkModel).count() == 1 and len(seen) == 1


def test_add_without_download_url_fetches_source_url(client, monkeypatch):
    c, db = client
    seen = _record_downloads(monkeypatch)
    assert c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0}).status_code == 200
    assert seen == [ITEM_A["source_url"]]


def test_add_collection_honours_download_url(client, monkeypatch, tmp_path):
    c, db = client
    seen = _record_downloads(monkeypatch)
    item = dict(ITEM_A, download_url="https://example.test/a/alt.jpg")
    (tmp_path / "catalog" / "demo.json").write_text(json.dumps(
        {"id": "demo", "title": "Demo", "items": [item]}))
    r = c.post("/api/catalog/add-collection", json={"collection_id": "demo"})
    assert r.status_code == 200, r.text
    assert seen == ["https://example.test/a/alt.jpg"]
    assert db.query(ArtworkModel).one().source_url == ITEM_A["source_url"]


def test_add_refuses_non_public_download_url(client, monkeypatch):
    """The SSRF guard must vet the URL that will actually be fetched (download_url), not source_url."""
    c, db = client
    item = dict(ITEM_A, download_url="http://10.0.0.5/internal.jpg")

    async def _col(cid, index=None):
        return {"id": cid, "items": [item]}
    monkeypatch.setattr(routers_catalog, "_catalog_collection", _col)

    def _guard(url):
        if "10.0.0.5" in url:
            raise federation.FederationError("non-public address")
    monkeypatch.setattr(federation, "_assert_public_url", _guard)
    seen = _record_downloads(monkeypatch)
    r = c.post("/api/catalog/add", json={"collection_id": routers_catalog.SUB_PREFIX + "1", "item_index": 0})
    assert r.status_code == 400 and "Refused" in r.text
    assert seen == [] and db.query(ArtworkModel).count() == 0


def test_add_is_idempotent(client):
    c, db = client
    c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    assert db.query(ArtworkModel).count() == 1


def test_add_local_subscription_item_references_master_no_network(client, monkeypatch, tmp_path):
    """ADR-044: adding a first-party pack item from a local subscription references the on-disk master
    with NO download and NO SSRF check (the `pack:` source_url is non-http and would fail the guard)."""
    c, db = client
    # a verified LOCAL subscription with one local_file item (master already on disk)
    Image.new("RGB", (50, 40), (5, 6, 7)).save(tmp_path / "core_masterwork.jpg", "JPEG")
    manifest = {"manifest_version": 2, "id": "core", "title": "Core",
                "publisher": {"id": "pieria", "name": "Pieria"},
                "items": [{"id": "mw", "title": "Master Work", "artist": "A. Painter",
                           "image": {"local_file": "core_masterwork.jpg", "license": "Public Domain",
                                     "focal_point": [0.4, 0.6]}}]}
    sub = SubscriptionModel(url="pack:core", collection_id="core", title="Core",
                            publisher_id="pieria", publisher_name="Pieria", trust="verified",
                            enabled=True, cached_manifest=json.dumps(manifest), item_count=1, last_status="ok")
    db.add(sub); db.commit(); db.refresh(sub)

    # any fetch attempt is a hard failure — proves the local branch never touches the network
    def _boom(*a, **k):
        raise AssertionError("local pack item must not be downloaded")
    monkeypatch.setattr(routers_catalog, "_download_image_to_library", _boom)

    r = c.post("/api/catalog/add", json={"collection_id": f"sub_{sub.id}", "item_index": 0})
    assert r.status_code == 200, r.text
    art = db.query(ArtworkModel).filter(ArtworkModel.source_url == "pack:core_masterwork.jpg").first()
    assert art is not None and art.status == "approved"
    assert art.filename == "core_masterwork.jpg"            # referenced in place, not a downloaded copy
    assert art.original_width == 50 and art.original_height == 40   # dims read from the local master
    assert art.focal_x == 0.4 and art.focal_y == 0.6


def test_add_with_playlist_links_it(client):
    c, db = client
    pl = PlaylistModel(name="Wall")
    db.add(pl); db.commit(); db.refresh(pl)
    r = c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 1, "playlist_id": pl.id})
    assert r.status_code == 200, r.text
    links = db.execute(playlist_artwork.select().where(playlist_artwork.c.playlist_id == pl.id)).all()
    assert len(links) == 1


def test_add_unknown_index_404(client):
    c, _ = client
    assert c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 99}).status_code == 404


# --- Bulk catalog add (multi-select Add from the curated grid) ---

def test_bulk_add_creates_many_and_flips_added(client):
    c, db = client
    r = c.post("/api/catalog/add-bulk", json={"items": [
        {"collection_id": "demo", "item_index": 0},
        {"collection_id": "demo", "item_index": 1},
    ]})
    assert r.status_code == 200, r.text
    assert r.json()["added"] == 2 and r.json()["failed"] == 0
    assert db.query(ArtworkModel).count() == 2
    items = c.get("/api/catalog/demo").json()["items"]
    assert items[0]["added"] is True and items[1]["added"] is True


def test_bulk_add_links_all_to_playlist(client):
    c, db = client
    pl = PlaylistModel(name="Wall"); db.add(pl); db.commit(); db.refresh(pl)
    r = c.post("/api/catalog/add-bulk", json={"playlist_id": pl.id, "items": [
        {"collection_id": "demo", "item_index": 0},
        {"collection_id": "demo", "item_index": 1},
    ]})
    assert r.json()["added"] == 2
    links = db.execute(playlist_artwork.select().where(playlist_artwork.c.playlist_id == pl.id)).all()
    assert len(links) == 2


def test_bulk_add_is_best_effort_past_bad_items(client):
    c, db = client
    r = c.post("/api/catalog/add-bulk", json={"items": [
        {"collection_id": "demo", "item_index": 0},    # ok
        {"collection_id": "demo", "item_index": 99},   # bad index
        {"collection_id": "nope", "item_index": 0},    # unknown collection
    ]})
    assert r.json()["added"] == 1 and r.json()["failed"] == 2
    assert db.query(ArtworkModel).count() == 1


def test_bulk_add_empty_items(client):
    c, db = client
    assert c.post("/api/catalog/add-bulk", json={"items": []}).json() == {"status": "done", "added": 0, "failed": 0}
    assert db.query(ArtworkModel).count() == 0


def test_bulk_add_idempotent_no_duplicate_rows(client):
    c, db = client
    payload = {"items": [{"collection_id": "demo", "item_index": 0}]}
    c.post("/api/catalog/add-bulk", json=payload)
    c.post("/api/catalog/add-bulk", json=payload)
    assert db.query(ArtworkModel).count() == 1   # dedup on source_url


# --- Search autocomplete (suggest) ---

def test_suggest_returns_titles(client):
    c, _ = client
    sugg = c.get("/api/catalog/suggest", params={"q": "test"}).json()["suggestions"]
    assert "Test Sunrise" in sugg and "Test Dusk" in sugg


def test_suggest_matches_artist_and_dedupes(client):
    c, _ = client
    # Both items share artist "A. Painter" → suggested once, matched on substring "paint".
    sugg = c.get("/api/catalog/suggest", params={"q": "paint"}).json()["suggestions"]
    assert sugg.count("A. Painter") == 1


def test_suggest_short_query_is_empty(client):
    c, _ = client
    assert c.get("/api/catalog/suggest", params={"q": "t"}).json()["suggestions"] == []


def test_suggest_route_not_shadowed_by_collection_id(client):
    # Declared before /api/catalog/{collection_id}, so "suggest" isn't treated as a collection (404).
    c, _ = client
    assert c.get("/api/catalog/suggest", params={"q": "sun"}).status_code == 200


# --- Flat curated search (Museum Art unified search box) ---

def test_search_finds_by_title_and_tags_collection_and_index(client):
    c, _ = client
    r = c.get("/api/catalog/search", params={"q": "sunrise"})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["count"] == 1
    hit = data["results"][0]
    # Each hit must carry the coordinates the add-path needs, unchanged.
    assert hit["title"] == "Test Sunrise"
    assert hit["collection_id"] == "demo" and hit["item_index"] == 0
    assert hit["collection_title"] == "Demo" and hit["added"] is False


def test_search_matches_artist_and_is_and_across_tokens(client):
    c, _ = client
    # "painter" (artist) AND "sunrise" (title) both live in ITEM_A's haystack → 1 hit.
    assert c.get("/api/catalog/search", params={"q": "painter sunrise"}).json()["count"] == 1
    # No single item contains both "sunrise" and "dusk" → AND semantics yield nothing.
    assert c.get("/api/catalog/search", params={"q": "sunrise dusk"}).json()["count"] == 0
    # A shared token ("test" is in both titles) returns both.
    assert c.get("/api/catalog/search", params={"q": "test"}).json()["count"] == 2


def test_search_empty_query_returns_empty(client):
    c, _ = client
    assert c.get("/api/catalog/search", params={"q": "   "}).json()["results"] == []


def test_search_route_not_shadowed_by_collection_id(client):
    # Defined before /api/catalog/{collection_id}, so "search" isn't treated as a collection (404).
    c, _ = client
    assert c.get("/api/catalog/search", params={"q": "sunrise"}).status_code == 200


def test_search_reflects_added_flag(client):
    c, _ = client
    c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})
    hits = {h["title"]: h["added"] for h in c.get("/api/catalog/search", params={"q": "test"}).json()["results"]}
    assert hits == {"Test Sunrise": True, "Test Dusk": False}


# --- Remote catalog source (Settings → Catalog Source) ---

def test_catalog_source_defaults_to_bundled(client):
    c, _ = client
    r = c.get("/api/settings/catalog")
    assert r.status_code == 200
    assert r.json() == {"catalog_url": "", "using_remote": False}


def test_catalog_source_rejects_non_http(client):
    c, _ = client
    r = c.post("/api/settings/catalog", json={"catalog_url": "ftp://example.test/catalog"})
    assert r.status_code == 400


def test_catalog_source_saves_and_reports_count(client, monkeypatch):
    c, _ = client

    async def _fake_fetch(base, name):
        assert name == "index.json"
        return {"version": 1, "collections": [{"id": "x"}, {"id": "y"}]}
    monkeypatch.setattr(routers_catalog, "_fetch_remote_json", _fake_fetch)
    # save_catalog_source's own validation fetch now runs in routers/settings.py — patch there too.
    monkeypatch.setattr(routers_settings, "_fetch_remote_json", _fake_fetch)

    r = c.post("/api/settings/catalog", json={"catalog_url": "https://cdn.test/catalog/"})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["using_remote"] is True
    assert data["catalog_url"] == "https://cdn.test/catalog"  # trailing slash trimmed
    assert "2 collection" in data["message"]
    # persisted + reflected by GET
    g = c.get("/api/settings/catalog").json()
    assert g == {"catalog_url": "https://cdn.test/catalog", "using_remote": True}


def test_catalog_source_saves_with_warning_when_unreachable(client, monkeypatch):
    c, _ = client

    async def _boom(base, name):
        raise RuntimeError("HTTP 503")
    monkeypatch.setattr(routers_catalog, "_fetch_remote_json", _boom)
    # save_catalog_source's own validation fetch now runs in routers/settings.py — patch there too.
    monkeypatch.setattr(routers_settings, "_fetch_remote_json", _boom)

    r = c.post("/api/settings/catalog", json={"catalog_url": "https://down.test/cat"})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["using_remote"] is True and "warning" in data
    # still persisted despite being unreachable now (runtime falls back to bundled)
    assert c.get("/api/settings/catalog").json()["catalog_url"] == "https://down.test/cat"


def test_catalog_source_clear_reverts_to_bundled(client, monkeypatch):
    c, _ = client

    async def _fake_fetch(base, name):
        return {"version": 1, "collections": [{"id": "x"}]}
    monkeypatch.setattr(routers_catalog, "_fetch_remote_json", _fake_fetch)
    # save_catalog_source's own validation fetch now runs in routers/settings.py — patch there too.
    monkeypatch.setattr(routers_settings, "_fetch_remote_json", _fake_fetch)

    c.post("/api/settings/catalog", json={"catalog_url": "https://cdn.test/catalog"})
    r = c.post("/api/settings/catalog", json={"catalog_url": ""})
    assert r.status_code == 200 and r.json()["using_remote"] is False
    assert c.get("/api/settings/catalog").json() == {"catalog_url": "", "using_remote": False}


def test_remote_index_serves_over_bundled(client, monkeypatch):
    """With a catalog_url set, /api/catalog fetches the remote index instead of the bundled one."""
    c, _ = client

    async def _fake_fetch(base, name):
        if name == "index.json":
            return {"version": 1, "collections": [{"id": "remote-col", "title": "Remote", "count": 1}]}
        raise RuntimeError("only index fetched in this test")
    monkeypatch.setattr(routers_catalog, "_fetch_remote_json", _fake_fetch)
    # save_catalog_source's own validation fetch now runs in routers/settings.py — patch there too.
    monkeypatch.setattr(routers_settings, "_fetch_remote_json", _fake_fetch)

    c.post("/api/settings/catalog", json={"catalog_url": "https://cdn.test/catalog"})
    ids = [col["id"] for col in c.get("/api/catalog").json()["collections"]]
    assert "remote-col" in ids and "demo" not in ids  # remote replaced bundled


# --- Focal point (increment ①) ---

def test_add_copies_focal_point(client):
    c, db = client
    r = c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 1})  # ITEM_B
    assert r.status_code == 200, r.text
    art = db.query(ArtworkModel).filter(ArtworkModel.source_url == ITEM_B["source_url"]).first()
    assert art is not None and art.focal_x == 0.25 and art.focal_y == 0.75


def test_add_without_focal_defaults_centered(client):
    c, db = client
    c.post("/api/catalog/add", json={"collection_id": "demo", "item_index": 0})  # ITEM_A, no focal
    art = db.query(ArtworkModel).filter(ArtworkModel.source_url == ITEM_A["source_url"]).first()
    assert art is not None and art.focal_x == 0.5 and art.focal_y == 0.5


def test_crop_patch_persists_crop_and_focal(client):
    c, db = client
    art = ArtworkModel(filename="x.jpg", original_width=100, original_height=100, status="approved")
    db.add(art); db.commit(); db.refresh(art)
    r = c.patch(f"/artworks/{art.id}/crop", json={
        "crop_x": 10, "crop_y": 20, "crop_width": 50, "crop_height": 60,
        "focal_x": 0.3, "focal_y": 0.8})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["crop_width"] == 50 and data["focal_x"] == 0.3 and data["focal_y"] == 0.8
    db.refresh(art)
    assert art.crop_width == 50 and art.focal_x == 0.3 and art.focal_y == 0.8


def test_crop_patch_clamps_focal_and_leaves_omitted_untouched(client):
    c, db = client
    art = ArtworkModel(filename="y.jpg", original_width=100, original_height=100, status="approved")
    db.add(art); db.commit(); db.refresh(art)
    # focal_x out of range → clamped to 1.0; focal_y omitted → stays at the 0.5 default.
    r = c.patch(f"/artworks/{art.id}/crop",
                json={"crop_x": 0, "crop_y": 0, "crop_width": 10, "crop_height": 10, "focal_x": 1.7})
    assert r.status_code == 200, r.text
    db.refresh(art)
    assert art.focal_x == 1.0 and art.focal_y == 0.5


# --- Fame-sorted collection items (featured_rank) ---

def test_collection_items_sorted_by_featured_rank_desc(client):
    c, _ = client
    items = c.get("/api/catalog/ranked").json()["items"]
    # Original file order is Low(5), Mid(50), High(95) — response must be fame-sorted, High first.
    assert [it["title"] for it in items] == ["Ranked High", "Ranked Mid", "Ranked Low"]


def test_collection_items_stamp_original_item_index(client):
    c, _ = client
    items = c.get("/api/catalog/ranked").json()["items"]
    # High/Mid/Low sit at raw indices 2/1/0 respectively — /api/catalog/add expects those, not the
    # fame-sorted display position.
    by_title = {it["title"]: it["item_index"] for it in items}
    assert by_title == {"Ranked High": 2, "Ranked Mid": 1, "Ranked Low": 0}


def test_add_using_stamped_item_index_adds_the_right_item(client):
    c, db = client
    items = c.get("/api/catalog/ranked").json()["items"]
    low = next(it for it in items if it["title"] == "Ranked Low")
    r = c.post("/api/catalog/add", json={"collection_id": "ranked", "item_index": low["item_index"]})
    assert r.status_code == 200, r.text
    art = db.query(ArtworkModel).filter(ArtworkModel.source_url == "https://example.test/low/full.jpg").first()
    assert art is not None and art.title == "Ranked Low"


def test_tied_rank_items_keep_original_order(client):
    # ITEM_A/ITEM_B (the "demo" collection) have no featured_rank — both default to 0 and tie, so the
    # sort must be stable and leave them in their original order (already covered implicitly by the
    # add-flow tests above, asserted directly here for the fame-sort change).
    c, _ = client
    items = c.get("/api/catalog/demo").json()["items"]
    assert [it["title"] for it in items] == ["Test Sunrise", "Test Dusk"]
    assert [it["item_index"] for it in items] == [0, 1]


# --- add-collection: get-or-create a playlist named after the collection (Museum "Start Here") ---

def test_add_collection_with_no_playlist_creates_named_playlist(client):
    c, db = client
    r = c.post("/api/catalog/add-collection", json={"collection_id": "demo"})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["added"] == 2 and data["failed"] == 0
    pl = db.query(PlaylistModel).filter(PlaylistModel.name == "Demo").first()
    assert pl is not None
    links = db.execute(playlist_artwork.select().where(playlist_artwork.c.playlist_id == pl.id)).all()
    assert len(links) == 2


def test_add_collection_with_no_playlist_reuses_existing_named_playlist(client):
    c, db = client
    c.post("/api/catalog/add-collection", json={"collection_id": "demo"})
    c.post("/api/catalog/add-collection", json={"collection_id": "demo"})  # idempotent items, same playlist
    assert db.query(PlaylistModel).filter(PlaylistModel.name == "Demo").count() == 1


def test_add_collection_with_explicit_playlist_id_is_unchanged(client):
    c, db = client
    pl = PlaylistModel(name="Wall"); db.add(pl); db.commit(); db.refresh(pl)
    r = c.post("/api/catalog/add-collection", json={"collection_id": "demo", "playlist_id": pl.id})
    assert r.status_code == 200, r.text
    assert r.json()["added"] == 2
    # No auto-named "Demo" playlist should have been created alongside the explicit target.
    assert db.query(PlaylistModel).filter(PlaylistModel.name == "Demo").first() is None
    links = db.execute(playlist_artwork.select().where(playlist_artwork.c.playlist_id == pl.id)).all()
    assert len(links) == 2


def test_crop_patch_unknown_artwork_404(client):
    c, _ = client
    r = c.patch("/artworks/9999/crop", json={"crop_x": 0, "crop_y": 0, "crop_width": 1, "crop_height": 1})
    assert r.status_code == 404


# --- Curated Art UAT fixes: pack subs stay out of the federated catalog/subscription surfaces ---

def test_search_excludes_pack_subscriptions(client):
    """A `pack:` install must NOT appear as a separate search hit — its `pack:_catalog_thumbs/…`
    thumbnail doesn't resolve in a browser and would duplicate the bundled catalog's copy."""
    c, db = client
    manifest = {"title": "Core", "items": [{"title": "Test Sunrise", "artist": "A. Painter",
                "image": {"local_file": "sun.jpg", "thumbnail_url": "pack:_catalog_thumbs/x.jpg"}}]}
    db.add(SubscriptionModel(url="pack:core", collection_id="core", title="Core", enabled=True,
                             cached_manifest=json.dumps(manifest), item_count=1, last_status="ok"))
    db.commit()
    hits = c.get("/api/catalog/search", params={"q": "sunrise"}).json()["results"]
    assert len(hits) == 1  # only the bundled Test Sunrise, no broken-thumb pack duplicate
    assert all(not (h.get("thumbnail_url") or "").startswith("pack:") for h in hits)


def test_search_added_flag_bridges_pack_owned_by_title_artist(client):
    """A bundled catalog work owned via a pack (ArtworkModel.source_url is a `pack:` sentinel, not the
    museum URL) still shows `added` — matched by (title, artist) — so it's not offered as a re-add."""
    c, db = client
    db.add(ArtworkModel(filename="sun.jpg", status="approved", is_seed=True,
                        title="Test Sunrise", agent_name="A. Painter", source_url="pack:sun.jpg"))
    db.commit()
    hits = c.get("/api/catalog/search", params={"q": "sunrise"}).json()["results"]
    assert len(hits) == 1 and hits[0]["added"] is True


def test_list_subscriptions_excludes_pack_installs(client):
    """/api/subscriptions returns external feeds only — `pack:` installs are managed under Curated Art,
    and syncing one would try to HTTP-fetch a `pack:<id>` URL (the reported UAT bug)."""
    c, db = client
    db.add(SubscriptionModel(url="pack:core", title="Core", enabled=True))
    db.add(SubscriptionModel(url="https://ext.test/m.json", title="External", enabled=True))
    db.commit()
    urls = [s["url"] for s in c.get("/api/subscriptions").json()]
    assert "https://ext.test/m.json" in urls and "pack:core" not in urls


def test_search_dedupes_same_work_across_collections(client):
    """The same work in two collections (e.g. Mona Lisa in Masterpieces AND Renaissance) collapses to a
    single search card — the reported UAT double-image."""
    import routers.catalog as rc
    c, _ = client
    cat = rc.CATALOG_DIR
    (cat / "overlay.json").write_text(json.dumps({"id": "overlay", "title": "Overlay",
        "description": "o", "source": "Test Museum", "license": "Public Domain", "items": [dict(ITEM_A)]}))
    idx = json.loads((cat / "index.json").read_text())
    idx["collections"].append({"id": "overlay", "title": "Overlay", "count": 1,
                               "cover_thumbnail": ITEM_A["thumbnail_url"]})
    (cat / "index.json").write_text(json.dumps(idx))
    rc._local_json_cache.clear()  # bust the mtime-keyed cache so the new files are read
    hits = c.get("/api/catalog/search", params={"q": "sunrise"}).json()["results"]
    assert len(hits) == 1  # Test Sunrise is now in demo AND overlay, deduped to one


def test_playlists_expose_source_collection(client):
    """/playlists resolves an auto-minted Gallery's source Collection title; custom galleries have none."""
    c, db = client
    sub = SubscriptionModel(url="pack:masterpieces", title="Masterpieces", enabled=True)
    db.add(sub); db.commit(); db.refresh(sub)
    db.add(PlaylistModel(name="Masterpieces", source_subscription_id=sub.id))
    db.add(PlaylistModel(name="Josh's Favorites"))  # user-built -> no source
    db.commit()
    pls = {p["name"]: p for p in c.get("/playlists").json()}
    assert pls["Masterpieces"]["source_collection"] == "Masterpieces"
    assert pls["Josh's Favorites"]["source_collection"] is None


def test_playlist_collection_modified_flag(client):
    """A linked Gallery reports collection_modified once it diverges from its Collection (a work removed)."""
    c, db = client
    manifest = {"title": "Core", "items": [
        {"title": "A", "image": {"local_file": "a.jpg"}},
        {"title": "B", "image": {"local_file": "b.jpg"}}]}
    sub = SubscriptionModel(url="pack:core", title="Core", enabled=True, cached_manifest=json.dumps(manifest))
    db.add(sub); db.commit(); db.refresh(sub)
    a = ArtworkModel(filename="a.jpg", status="approved", source_url="pack:a.jpg", title="A")
    b = ArtworkModel(filename="b.jpg", status="approved", source_url="pack:b.jpg", title="B")
    db.add_all([a, b]); db.commit(); db.refresh(a); db.refresh(b)
    pl = PlaylistModel(name="Core", source_subscription_id=sub.id)
    db.add(pl); db.commit(); db.refresh(pl)
    for art in (a, b):
        db.execute(playlist_artwork.insert().values(playlist_id=pl.id, artwork_id=art.id))
    db.commit()

    by = {p["name"]: p for p in c.get("/playlists").json()}
    assert by["Core"]["collection_modified"] is False and by["Core"]["collection_missing"] == 0

    # Remove a Collection work -> modified + restorable.
    db.execute(playlist_artwork.delete().where(
        playlist_artwork.c.playlist_id == pl.id, playlist_artwork.c.artwork_id == b.id))
    db.commit()
    core = {p["name"]: p for p in c.get("/playlists").json()}["Core"]
    assert core["collection_modified"] is True and core["collection_missing"] == 1

    # Re-add B, then add an OUTSIDE work -> modified but nothing to restore (added-only).
    db.execute(playlist_artwork.insert().values(playlist_id=pl.id, artwork_id=b.id))
    outside = ArtworkModel(filename="z.jpg", status="approved", source_url="https://ext/z.jpg", title="Z")
    db.add(outside); db.commit(); db.refresh(outside)
    db.execute(playlist_artwork.insert().values(playlist_id=pl.id, artwork_id=outside.id))
    db.commit()
    core = {p["name"]: p for p in c.get("/playlists").json()}["Core"]
    assert core["collection_modified"] is True and core["collection_missing"] == 0
