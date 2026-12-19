"""GET /playlists?summary=1 — light form for the Canvas/remote/MMM poll (no artworks)."""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import config
from app import app
from database import Base, get_db
from models import ArtworkModel, PlaylistModel

KEYS = {"id", "name", "artwork_count", "display_time", "shuffle", "default_mode", "is_personal"}


@pytest.fixture
def seeded(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine, autocommit=False, autoflush=False)()

    def _override_db():
        yield db
    app.dependency_overrides[get_db] = _override_db
    ok = ArtworkModel(filename="a.jpg", status="approved", title="A")
    pend = ArtworkModel(filename="b.jpg", status="pending_review", title="B")
    full = PlaylistModel(name="Full", is_personal=True, shuffle=True, display_time=7)
    empty = PlaylistModel(name="Empty")
    hidden = PlaylistModel(name="_derivatives")
    full.artworks = [ok, pend]
    hidden.artworks = [ok]
    db.add_all([ok, pend, full, empty, hidden])
    db.commit()
    yield db
    app.dependency_overrides.clear()
    db.close()


def test_summary_parity_with_full(seeded, monkeypatch):
    monkeypatch.setattr(config, "DEMO_MODE", False)
    with TestClient(app) as c:
        full = c.get("/playlists").json()
        light = c.get("/playlists?summary=1").json()
    assert [p["name"] for p in light] == [p["name"] for p in full]
    assert "_derivatives" not in [p["name"] for p in light]
    assert [p["artwork_count"] for p in light] == [len(p["artworks"]) for p in full]
    assert {p["name"]: p["artwork_count"] for p in light} == {"Full": 2, "Empty": 0}
    for s, f in zip(light, full):
        assert set(s) == KEYS and "artworks" not in s
        for k in ("id", "name", "display_time", "shuffle", "default_mode"):
            assert s[k] == f[k]
    assert light[0]["is_personal"] is True


def test_default_response_unchanged_shape(seeded, monkeypatch):
    monkeypatch.setattr(config, "DEMO_MODE", False)
    with TestClient(app) as c:
        full = c.get("/playlists").json()
        assert c.get("/playlists?summary=false").json() == full
    assert all("artworks" in p and "artwork_count" not in p for p in full)


def test_summary_works_in_demo_mode(seeded, monkeypatch):
    monkeypatch.setattr(config, "DEMO_MODE", True)
    with TestClient(app) as c:
        r = c.get("/playlists?summary=1")
    assert r.status_code == 200
    assert all(set(p) == KEYS for p in r.json())


def test_openapi_lists_both_shapes():
    with TestClient(app) as c:
        spec = c.get("/openapi.json").json()
    assert "PlaylistSummarySchema" in spec["components"]["schemas"]
