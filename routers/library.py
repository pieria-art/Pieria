"""Library, playlists, artwork lifecycle, and admin image serving — extracted from app.py
(Phase 2 of the app-split refactor). Upload triggers the AI pipeline via `run_ai_pipeline`
(background task); `_wipe_artwork` is shared by the single and bulk delete routes.
"""

import html
import io
import json
import logging
import math
from pathlib import Path
from typing import List, Optional

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
)
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, Response
from PIL import Image, ImageOps
from pydantic import BaseModel
from sqlalchemy import delete, func, update
from sqlalchemy.orm import Session, lazyload

import core.licensing as core_licensing
import federation
from agents import process_artwork
from config import LIBRARY_DIR, strip_markdown
from core.artwork_edits import assign_tracked, edited_fields, mark_edited
from core.media import (
    check_user_upload_pixel_ceiling,
    get_optimized_image,
    lookup_artwork_filename,
    peek_optimized_image,
    read_capped_upload,
    run_image_work,
)
from core.playback import placard_metadata
from core.playlists import _link_artwork_to_playlist
from core.schemas import ArtworkSchema
from database import SessionLocal, get_db
from models import ArtworkModel, PlaylistModel, SubscriptionModel, playlist_artwork

logger = logging.getLogger("artwork-display-api")

router = APIRouter()


class PlaylistSchema(BaseModel):
    id: int
    name: str
    display_time: int
    default_mode: str
    shuffle: bool
    placard_initial_wait_sec: int
    placard_initial_show_sec: int
    placard_interaction_show_sec: int
    artworks: List[ArtworkSchema] = []
    # The Collection (pack/sub) this Gallery was minted from, resolved to its title by list_playlists;
    # None for a user-built gallery. Drives the "from your <name> Collection" source line + cross-link.
    source_collection: Optional[str] = None
    # True once this Gallery diverges from its Collection (a Collection work removed, or an outside work
    # added) — the UI shows a "· edited" tag. `collection_missing` is how many of the Collection's works
    # were removed (still in the library) — the UI offers Restore only when this is > 0.
    collection_modified: bool = False
    collection_missing: int = 0
    @property
    def image_count(self) -> int:
        return len(self.artworks)
    model_config = {"from_attributes": True}


class ArtworkApproval(BaseModel):
    title: str; agent_name: str; agent_role: str; creation_date: str; cultural_context: str; medium: str; date_display: str; description_narrative: str; tags: str


class PlaylistUpdate(BaseModel):
    name: Optional[str] = None
    display_time: Optional[int] = None
    default_mode: Optional[str] = None
    shuffle: Optional[bool] = None
    placard_initial_wait_sec: Optional[int] = None
    placard_initial_show_sec: Optional[int] = None
    placard_interaction_show_sec: Optional[int] = None


class ReorderRequest(BaseModel):
    artwork_ids: List[int]


class ArtworkIds(BaseModel):
    """A list of artwork ids, for the bulk multi-select actions (add/remove/delete)."""
    artwork_ids: List[int]


async def run_ai_pipeline(artwork_id: int):
    db = SessionLocal()
    try:
        await process_artwork(artwork_id, db)
    finally:
        db.close()


@router.get("/artworks", response_model=List[ArtworkSchema])
def get_full_library(db: Session = Depends(get_db)):
    return db.query(ArtworkModel).all()

class PlaylistSummarySchema(BaseModel):
    """The light /playlists?summary=1 shape: what the Canvas/remote poll needs, no artworks."""
    id: int
    name: str
    artwork_count: int
    display_time: int
    shuffle: bool
    default_mode: str
    is_personal: bool = False
    model_config = {"from_attributes": True}


@router.get("/playlists", response_model=List[PlaylistSchema] | List[PlaylistSummarySchema])
def list_playlists(summary: bool = False, db: Session = Depends(get_db)):
    # Underscore-prefixed names are internal pseudo-collections (e.g. "_derivatives", the optimized-image
    # display cache) — never real collections. Keep their rows + cached images, but never surface them in
    # the UI. Mirrors the sync-time skip of "_"-prefixed dirs; this is the matching display-layer guard,
    # so even a stale "_" playlist (created before that skip existed) stays hidden everywhere /playlists
    # feeds: the admin sidebar, the "Add to" picker, and the Canvas first-non-empty fallback.
    if summary:
        # Light form: grouped COUNT (same join the relationship loads through), no artworks, no manifest parsing.
        counts = dict(db.query(playlist_artwork.c.playlist_id, func.count())
                      .join(ArtworkModel, ArtworkModel.id == playlist_artwork.c.artwork_id)
                      .group_by(playlist_artwork.c.playlist_id).all())
        return [PlaylistSummarySchema(
                    id=p.id, name=p.name, artwork_count=counts.get(p.id, 0),
                    display_time=p.display_time, shuffle=p.shuffle, default_mode=p.default_mode,
                    is_personal=bool(p.is_personal))
                for p in db.query(PlaylistModel).options(lazyload(PlaylistModel.artworks)).all()
                if not p.name.startswith("_")]
    playlists = [p for p in db.query(PlaylistModel).all() if not p.name.startswith("_")]
    # For each auto-minted Gallery: resolve its Collection title (source line) + whether it has diverged
    # from that Collection (the "· edited" tag). Parse each linked Collection's manifest once.
    linked_ids = {p.source_subscription_id for p in playlists if p.source_subscription_id}
    subs, manifests = {}, {}  # sub_id -> SubscriptionModel ; sub_id -> set(source_urls)
    if linked_ids:
        for s in db.query(SubscriptionModel).filter(SubscriptionModel.id.in_(linked_ids)).all():
            subs[s.id] = s
            urls = set()
            if s.cached_manifest:
                try:
                    m = json.loads(s.cached_manifest)
                    urls = {(federation.manifest_item_to_catalog(it) or {}).get("source_url")
                            for it in m.get("items", [])}
                    urls.discard(None)
                except (ValueError, TypeError):
                    urls = set()
            manifests[s.id] = urls
    # Which of those Collection works actually exist in the library (installed) — one query.
    all_urls = set().union(*manifests.values()) if manifests else set()
    installed_urls = ({u for (u,) in db.query(ArtworkModel.source_url).filter(
        ArtworkModel.source_url.in_(all_urls)).all() if u} if all_urls else set())
    for p in playlists:
        s = subs.get(p.source_subscription_id)
        p.source_collection = (s.title or s.collection_id or "") if s else None
        p.collection_modified = False
        p.collection_missing = 0
        if s is not None:
            coll = manifests.get(s.id, set())
            gallery_urls = {a.source_url for a in p.artworks if a.source_url}
            missing = (coll & installed_urls) - gallery_urls  # Collection works removed (still restorable)
            added = bool(gallery_urls - coll)                 # a work not from the Collection
            p.collection_missing = len(missing)
            p.collection_modified = bool(missing) or added
    return playlists

@router.post("/playlists", response_model=PlaylistSchema)
def create_playlist(name: str = Form(...), db: Session = Depends(get_db)):
    existing = db.query(PlaylistModel).filter(PlaylistModel.name == name).first()
    if existing: raise HTTPException(status_code=400, detail="Exists")
    new_p = PlaylistModel(name=name); db.add(new_p); db.commit(); db.refresh(new_p)
    return new_p

@router.patch("/playlists/{playlist_id}", response_model=PlaylistSchema)
def update_playlist(playlist_id: int, data: PlaylistUpdate, db: Session = Depends(get_db)):
    p = db.query(PlaylistModel).filter(PlaylistModel.id == playlist_id).first()
    if not p: raise HTTPException(404)
    if data.name is not None:   # A4: rename (collision-guarded, no empty/internal "_" names)
        new_name = data.name.strip()
        if not new_name or new_name.startswith("_"):
            raise HTTPException(400, detail="Invalid collection name")
        if new_name != p.name:
            clash = db.query(PlaylistModel).filter(PlaylistModel.name == new_name,
                                                   PlaylistModel.id != playlist_id).first()
            if clash: raise HTTPException(400, detail="A collection with that name already exists")
            p.name = new_name
    if data.display_time is not None: p.display_time = data.display_time
    if data.default_mode is not None: p.default_mode = data.default_mode
    if data.shuffle is not None: p.shuffle = data.shuffle
    if data.placard_initial_wait_sec is not None: p.placard_initial_wait_sec = data.placard_initial_wait_sec
    if data.placard_initial_show_sec is not None: p.placard_initial_show_sec = data.placard_initial_show_sec
    if data.placard_interaction_show_sec is not None: p.placard_interaction_show_sec = data.placard_interaction_show_sec
    db.commit(); db.refresh(p); return p

@router.delete("/playlists/{playlist_id}")
def delete_playlist(playlist_id: int, db: Session = Depends(get_db)):
    p = db.query(PlaylistModel).filter(PlaylistModel.id == playlist_id).first()
    if not p: raise HTTPException(404)
    db.delete(p); db.commit(); return {"status": "ok"}

@router.post("/playlists/{playlist_id}/restore-from-collection")
def restore_gallery(playlist_id: int, db: Session = Depends(get_db)):
    """Re-add the source Collection's works that were removed from this Gallery (non-destructive). 400 if
    the gallery isn't Collection-linked. Works deleted from the library need a Collection re-download."""
    from core import lifespan as lifespan_module  # lazy import — avoids import-time coupling
    res = lifespan_module.restore_gallery_from_collection(db, playlist_id)
    if res is None:
        raise HTTPException(400, detail="This gallery isn't linked to a Collection.")
    return res

@router.post("/playlists/{playlist_id}/artworks/{artwork_id}")
def link_artwork_to_playlist(playlist_id: int, artwork_id: int, db: Session = Depends(get_db)):
    db.execute(playlist_artwork.insert().values(playlist_id=playlist_id, artwork_id=artwork_id))
    db.commit(); return {"status": "linked"}

@router.delete("/playlists/{playlist_id}/artworks/{artwork_id}")
def unlink_artwork_from_playlist(playlist_id: int, artwork_id: int, db: Session = Depends(get_db)):
    db.execute(delete(playlist_artwork).where(
        playlist_artwork.c.playlist_id == playlist_id,
        playlist_artwork.c.artwork_id == artwork_id
    ))
    db.commit(); return {"status": "unlinked"}

@router.post("/playlists/{playlist_id}/artworks")
def link_artworks_to_playlist(playlist_id: int, payload: ArtworkIds, db: Session = Depends(get_db)):
    """Bulk add: link many library artworks to a playlist in one call (the multi-select 'Add from
    Library'). Idempotent per artwork — reuses _link_artwork_to_playlist, which skips existing links
    and appends in order. A distinct path from the single /{artwork_id} POST, so no route collision."""
    for aid in payload.artwork_ids:
        _link_artwork_to_playlist(db, playlist_id, aid)
    return {"status": "linked", "count": len(payload.artwork_ids)}

@router.delete("/playlists/{playlist_id}/artworks")
def unlink_artworks_from_playlist(playlist_id: int, payload: ArtworkIds, db: Session = Depends(get_db)):
    """Bulk remove: unlink many artworks from a playlist (multi-select Remove). Removes only the
    association — the artworks stay in the library."""
    n = db.execute(delete(playlist_artwork).where(
        playlist_artwork.c.playlist_id == playlist_id,
        playlist_artwork.c.artwork_id.in_(payload.artwork_ids or [-1]))).rowcount
    db.commit(); return {"status": "unlinked", "count": n}

@router.post("/playlists/{playlist_id}/reorder")
def reorder_playlist(playlist_id: int, request: ReorderRequest, db: Session = Depends(get_db)):
    for index, art_id in enumerate(request.artwork_ids):
        db.execute(update(playlist_artwork).where(
            playlist_artwork.c.playlist_id == playlist_id,
            playlist_artwork.c.artwork_id == art_id
        ).values(display_order=index))
    db.commit(); return {"status": "success"}

@router.post("/upload", response_model=ArtworkSchema)
async def upload_artwork(background_tasks: BackgroundTasks, request: Request, file: UploadFile = File(...), playlist_id: Optional[int] = Form(None)):
    if not LIBRARY_DIR.exists(): LIBRARY_DIR.mkdir(parents=True)
    # M4: this is an untrusted LAN-uploaded body — cap it (Content-Length pre-check + streamed read
    # limit, since the header alone isn't trustworthy) before it ever reaches Pillow.
    raw = await read_capped_upload(file, request)

    def _decode_and_store():
        # NEVER build the on-disk path from the client-supplied filename (C1: it was written verbatim,
        # giving any LAN client an unauth path-traversal / arbitrary-write primitive). Derive a safe base
        # from the filename *stem only* (Path().stem strips directories) and pick the extension from
        # Pillow's own detected format. HEIC/HEIF is transcoded to JPEG; every other format keeps its
        # exact bytes. All of this (decode/transpose/encode + disk write) is blocking → run in a thread.
        with Image.open(io.BytesIO(raw)) as src:
            fmt = (src.format or "").upper()
            # M4: a lower pixel ceiling than the global 200 MP decompression-bomb guard, for THIS
            # untrusted-upload path only — server-side museum ingestion keeps its existing ceiling.
            check_user_upload_pixel_ceiling(*src.size)
            ext = {"JPEG": ".jpg", "HEIF": ".jpg", "HEIC": ".jpg", "PNG": ".png", "WEBP": ".webp",
                   "GIF": ".gif", "BMP": ".bmp", "TIFF": ".tiff"}.get(fmt, f".{fmt.lower()}" if fmt else ".jpg")
            stem = Path(file.filename or "").stem
            base = "".join(c for c in stem if c.isalnum() or c in " _-").strip()
            base = (base.replace(" ", "_")[:24] or "artwork").lower()
            fname = f"upload_{base}{ext}"
            dest = LIBRARY_DIR / fname
            n = 1
            while dest.exists():
                fname = f"upload_{base}_{n}{ext}"; dest = LIBRARY_DIR / fname; n += 1

            if fmt in ("HEIF", "HEIC"):
                img = ImageOps.exif_transpose(src)
                if img.mode not in ("RGB", "L"): img = img.convert("RGB")
                img.save(dest, format="JPEG", quality=92)
                return fname, *img.size
            dest.write_bytes(raw)
            return fname, *src.size

    try:
        fname, w, h = await run_in_threadpool(_decode_and_store)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(400, detail="That file isn't a readable image.")
    def _insert_row():
        # ADR-148: the DB half runs in a worker thread on its OWN short-lived session (the M6 pattern),
        # never the request-scoped one — a session must not hop threads, and a pool slot must not stay
        # checked out across the awaits above.
        with SessionLocal() as sdb:
            new_a = ArtworkModel(filename=fname, original_width=w, original_height=h, status='pending_review')
            sdb.add(new_a); sdb.commit(); sdb.refresh(new_a)
            if playlist_id:
                sdb.execute(playlist_artwork.insert().values(playlist_id=playlist_id, artwork_id=new_a.id))
                sdb.commit()
            sdb.refresh(new_a)
            sdb.expunge(new_a)
            return new_a

    new_a = await run_in_threadpool(_insert_row)
    background_tasks.add_task(run_ai_pipeline, new_a.id)
    return new_a

@router.get("/artworks/pending", response_model=List[ArtworkSchema])
def get_pending_artworks(db: Session = Depends(get_db)):
    return db.query(ArtworkModel).filter(ArtworkModel.status == 'pending_review').all()

def _placard_values(data) -> dict:
    return {"title": data.title, "agent_name": data.agent_name, "agent_role": data.agent_role,
            "creation_date": data.creation_date, "cultural_context": data.cultural_context,
            "medium": data.medium, "date_display": data.date_display,
            "description_narrative": data.description_narrative, "tags": data.tags}

@router.patch("/artworks/{artwork_id}/approve", response_model=ArtworkSchema)
def approve_artwork(artwork_id: int, data: ArtworkApproval, db: Session = Depends(get_db)):
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art: raise HTTPException(404)
    assign_tracked(art, _placard_values(data))
    art.status = 'approved'
    db.commit(); db.refresh(art); return art

@router.post("/artworks/approve-bulk")
def bulk_approve_artworks(payload: ArtworkIds, db: Session = Depends(get_db)):
    """Bulk-publish Review-Queue items using their already-enriched stored values (multi-select
    Approve). Only flips pending_review → approved, so it can't accidentally re-touch published or
    in-flight items; ids that aren't pending are skipped. Per-item edits happen via the Edit landing."""
    arts = db.query(ArtworkModel).filter(
        ArtworkModel.id.in_(payload.artwork_ids or [-1]),
        ArtworkModel.status == 'pending_review',
    ).all()
    for art in arts:
        art.status = 'approved'
    db.commit(); return {"status": "approved", "count": len(arts)}

@router.patch("/artworks/{artwork_id}/metadata", response_model=ArtworkSchema)
def update_artwork_metadata(artwork_id: int, data: ArtworkApproval, db: Session = Depends(get_db)):
    """Edit an already-approved artwork's placard metadata in place — the Edit landing's Save for
    museum/catalog works. Unlike /approve (the Review-Queue publish step), this does NOT touch status,
    so an approved piece stays approved. Personal photos edit via /api/studio/photo instead."""
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art: raise HTTPException(404)
    assign_tracked(art, _placard_values(data))   # ADR-148 F8: changed fields are user-edited -> pack refresh skips them
    db.commit(); db.refresh(art); return art

@router.get("/artworks/{artwork_id}/thumbnail")
async def get_artwork_thumbnail(artwork_id: int):
    # M6 (INFRA-D075 incident): no Depends(get_db) here — a FastAPI-injected session stays
    # checked out from the pool for the whole request, and a cold admin grid firing ~100 of these
    # concurrently exhausted the pool while every one sat in Pillow work. lookup_artwork_filename
    # resolves the filename in a short session that's closed before any image work starts, and
    # run_image_work bounds the concurrent decode/encode itself (SD_IMAGE_WORKERS).
    filename = await run_in_threadpool(lookup_artwork_filename, artwork_id)
    path = LIBRARY_DIR / filename
    data = await run_image_work(get_optimized_image, path, (400, 400), quality=70,
                                 cache_check=lambda: peek_optimized_image(path, (400, 400), 70))
    return Response(content=data, media_type="image/jpeg")

@router.get("/artworks/{artwork_id}/preview")
async def get_artwork_preview(artwork_id: int):
    filename = await run_in_threadpool(lookup_artwork_filename, artwork_id)
    path = LIBRARY_DIR / filename
    data = await run_image_work(get_optimized_image, path, (1920, 1080), quality=85,
                                 cache_check=lambda: peek_optimized_image(path, (1920, 1080), 85))
    return Response(content=data, media_type="image/jpeg")

@router.get("/art/{artwork_id}", response_class=HTMLResponse)
def artwork_detail_page(artwork_id: int, db: Session = Depends(get_db)):
    """Server-hosted 'Learn More' page the placard QR points at — works offline (no Google hand-off)."""
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art:
        return HTMLResponse("<body style='font-family:sans-serif;background:#0b1020;color:#e2e8f0;padding:40px'>"
                            "<h1>Artwork not found</h1></body>", status_code=404)
    e = html.escape
    if art.is_personal:
        # Personal photo: caption + optional date only — no artist/medium/culture/tags/source jargon.
        title = e(art.title or "My Photo")
        artist_line = e(art.date_display or art.creation_date or "")
        meta_bits = desc = tag_html = source = credit_html = ""
    else:
        title = e(strip_markdown(art.title or "Untitled"))
        role = e(art.agent_role) if art.agent_role and art.agent_role != "Artist" else ""
        date = e(art.date_display or art.creation_date or "")
        artist_line = e(art.agent_name or "Unknown artist") + (f" · {role}" if role else "") + (f" · {date}" if date else "")
        meta_bits = " · ".join(b for b in [e(art.cultural_context or ""), e(art.medium or "")] if b)
        desc = e(strip_markdown(art.description_narrative or ""))
        tag_html = "".join(f"<span class=tag>{e(t.strip())}</span>" for t in (art.tags or "").split(",") if t.strip())

        # ADR-142: every work shows its credit (if any) + licence name linked to the licence deed, on
        # this page — decision B (PD/CC0 works get no credit anywhere else, but do get one here).
        # Every URL here is manifest/catalog-supplied and untrusted — gated through safe_http_url()
        # before it can become an href (review finding: a javascript:/data: value was a stored-XSS
        # vector when linked directly).
        license_id = core_licensing.normalize_license(art.license)
        license_name = core_licensing.LICENSE_NAMES.get(license_id) if license_id else None
        license_url = core_licensing.safe_http_url(
            art.license_url or (core_licensing.LICENSE_URLS.get(license_id) if license_id else None))
        credit_bits = []
        credit_text = core_licensing.display_credit(art.attribution)
        if credit_text:
            credit_bits.append(e(credit_text))
        if license_name:
            if license_url:
                credit_bits.append(f"<a href='{e(license_url)}' target=_blank rel=noopener>{e(license_name)}</a>")
            else:
                credit_bits.append(e(license_name))
        credit_html = (f"<p class=credit>{' · '.join(credit_bits)}</p>" if credit_bits else "")

        # "View original source" — origin_url is the real web source (ADR-142 Stage B fixes the
        # pre-existing pack-install bug: source_url is a `pack:…` sentinel for pack-installed works,
        # never a browsable link). Fall back to source_url only when it's actually http(s).
        source_href = core_licensing.safe_http_url(art.origin_url) or core_licensing.safe_http_url(art.source_url)
        source = (f"<a class=source href='{e(source_href)}' target=_blank rel=noopener>View original source ↗</a>"
                  if source_href else "")
    return HTMLResponse(f"""<!DOCTYPE html><html lang=en><head>
<meta charset=UTF-8><meta name=viewport content="width=device-width, initial-scale=1">
<title>{title} — Pieria</title><style>
 /* Canonical palette inlined (kept self-contained so this public landing works offline). */
 :root {{ color-scheme: dark; --bg:#0f172a; --surface:#1e293b; --inset:#0f172a; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; --accent:#3b82f6; }}
 body {{ margin:0; background:var(--bg); color:var(--text); font-family:'Inter',system-ui,-apple-system,sans-serif; line-height:1.6; }}
 .wrap {{ max-width:760px; margin:0 auto; padding:24px 20px 60px; }}
 img.hero {{ width:100%; border-radius:14px; background:var(--inset); display:block; margin-bottom:24px; box-shadow:0 10px 40px rgba(0,0,0,.5); }}
 h1 {{ font-size:1.8rem; margin:0 0 6px; }}
 .artist {{ font-size:1.1rem; color:#cbd5e1; margin:0 0 4px; }}
 .meta {{ color:var(--muted); font-size:.92rem; margin:0 0 20px; }}
 .desc {{ font-size:1.02rem; }}
 .tags {{ margin-top:22px; display:flex; flex-wrap:wrap; gap:8px; }}
 .tag {{ background:var(--surface); border:1px solid var(--border); color:#cbd5e1; padding:4px 12px; border-radius:20px; font-size:.8rem; }}
 .credit {{ color:var(--muted); font-size:.85rem; font-style:italic; margin:16px 0 0; }}
 .credit a {{ color:var(--muted); }}
 .source {{ display:inline-block; margin-top:24px; color:var(--accent); text-decoration:none; }}
 .brand {{ margin-top:40px; color:#475569; font-size:.78rem; display:flex; align-items:center; gap:8px; }}
 .brand img {{ height:20px; opacity:.7; }}
</style></head><body><div class=wrap>
 <img class=hero src="/artworks/{art.id}/preview" alt="{title}">
 <h1>{title}</h1>
 <p class=artist>{artist_line}</p>
 {f'<p class=meta>{meta_bits}</p>' if meta_bits else ''}
 {f'<p class=desc>{desc}</p>' if desc else ''}
 {f'<div class=tags>{tag_html}</div>' if tag_html else ''}
 {credit_html}
 {source}
 <div class=brand><img src="/logo.svg" alt=""> Presented by Pieria</div>
</div></body></html>""")

@router.get("/api/credits")
def get_credits(db: Session = Depends(get_db)):
    """ADR-142: every installed work that requires attribution (CC BY), for Admin -> About -> Credits.

    Read-only, demo-mode allowed (core/demo.py). Returns one entry per artwork, plus a `note` line —
    everything else installed is public domain or CC0, and all works are adapted (cropped/resized) for
    display, per the CC BY "indicate changes" requirement.
    """
    rows = (db.query(ArtworkModel)
            .filter(ArtworkModel.license.isnot(None), ArtworkModel.is_personal.is_(False))
            .order_by(ArtworkModel.title).all())
    items = []
    for art in rows:
        license_id = core_licensing.normalize_license(art.license)
        if not core_licensing.requires_attribution(license_id):
            continue
        items.append({
            "id": art.id,
            "title": art.title,
            "agent_name": art.agent_name,
            "attribution": art.attribution,
            "license": license_id,
            "license_name": core_licensing.LICENSE_NAMES.get(license_id),
            "license_url": art.license_url or core_licensing.LICENSE_URLS.get(license_id),
            "source_page_url": art.origin_url or art.attribution_url,
        })
    return {
        "items": items,
        "note": ("Pack-installed works are public domain or CC0 unless credited above — this page "
                 "doesn't cover your own uploads or subscriptions, whose licensing is up to you. Every "
                 "work is adapted (cropped and/or resized) for display."),
    }


@router.get("/artworks/{artwork_id}/placard")
def get_artwork_placard(artwork_id: int, db: Session = Depends(get_db)):
    """The placard text for one artwork, as JSON — what the phone Remote's 'Read placard' tile renders.

    Exists because an e-ink panel shows art ONLY (render_for_epaper bakes no text), so the phone is the
    placard surface for it. Same key set as /next-image's `metadata` block — both come from
    core.playback.placard_metadata, and tests/test_placard_api.py asserts the two can't drift.

    Markdown is stripped HERE, on exactly the three fields the Canvas runs through stripMd()
    (static/app.js updatePlacard: title, series, description), so remote.html needs no fourth copy of
    that helper. Everything else is passed through raw.

    Reads only — it never triggers enrichment. Placards are generated on upload (agents.process_artwork),
    on admin re-enrich (routers/curation.py), or offline at pack-build time; a null description here just
    means one was never made. Also deliberately NOT gated on status=='approved': /art/{id} and
    /artworks/{id}/preview already serve unapproved rows, so a gate here would be a novel inconsistency
    that exposes nothing new.
    """
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art: raise HTTPException(404)
    data = placard_metadata(art)
    for field in ("title", "series", "description"):
        if data[field]:
            data[field] = strip_markdown(data[field])
    # is_personal is passed through, NOT blanked server-side: /next-image doesn't blank either, and the
    # client branches on the flag (app.js and remote.html both). Identical key sets is the whole point.
    return data

class CropPayload(BaseModel):
    crop_x: float = 0.0
    crop_y: float = 0.0
    crop_width: float = 0.0
    crop_height: float = 0.0
    focal_x: Optional[float] = None
    focal_y: Optional[float] = None
    # Tier 2 "framing per screen shape": {"9:16": [x0,y0,x1,y1], ...} normalized 0..1. Only the shapes
    # sent are replaced (merged into the stored dict). reset_aspect_crops drops the user-edit mark so a
    # pack refresh may update the framing again.
    aspect_crops: Optional[dict] = None
    reset_aspect_crops: bool = False

ASPECT_CROP_MIN_SPAN = 0.1      # a box thinner than 10% of either axis is a mis-drag, not a framing
ASPECT_CROP_RATIO_TOL = 0.03    # Cropper rounds to whole pixels; 3% is generous, a wrong shape is far off

def _validate_aspect_crops(raw: dict, art: ArtworkModel) -> dict:
    """Return {shape: [x0,y0,x1,y1]} or raise 422. Ratio is checked in PIXELS (box span x image size),
    since a normalized box is only the shape's aspect on a square image."""
    from epaper import ASPECT_CROP_KEYS
    w, h = art.original_width, art.original_height
    if not (w and h and w > 0 and h > 0):
        raise HTTPException(422, "artwork has no known dimensions")
    out = {}
    for key, box in raw.items():
        if key not in ASPECT_CROP_KEYS:
            raise HTTPException(422, f"unknown shape {key!r}; expected one of {list(ASPECT_CROP_KEYS)}")
        if not (isinstance(box, (list, tuple)) and len(box) == 4):
            raise HTTPException(422, f"{key}: box must be [x0,y0,x1,y1]")
        try:
            x0, y0, x1, y1 = (float(v) for v in box)
        except (TypeError, ValueError):
            raise HTTPException(422, f"{key}: box values must be numbers")
        if not all(math.isfinite(v) for v in (x0, y0, x1, y1)):
            raise HTTPException(422, f"{key}: box values must be finite")
        if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0):
            raise HTTPException(422, f"{key}: box must lie inside the image (0..1, x0<x1, y0<y1)")
        if x1 - x0 < ASPECT_CROP_MIN_SPAN or y1 - y0 < ASPECT_CROP_MIN_SPAN:
            raise HTTPException(422, f"{key}: box is too small")
        kw, kh = (float(v) for v in key.split(":"))
        want = kw / kh
        got = ((x1 - x0) * w) / ((y1 - y0) * h)
        if abs(got / want - 1.0) > ASPECT_CROP_RATIO_TOL:
            raise HTTPException(422, f"{key}: box ratio {got:.3f} is not {want:.3f}")
        out[key] = [round(x0, 5), round(y0, 5), round(x1, 5), round(y1, 5)]
    return out

@router.patch("/artworks/{artwork_id}/crop", response_model=ArtworkSchema)
def update_artwork_crop(artwork_id: int, payload: CropPayload, db: Session = Depends(get_db)):
    """Persist a manual crop rectangle (original pixels) from the admin Cropper, plus optionally the
    normalized focal point (the Ken Burns / e-ink framing anchor). The admin crop modal calls this;
    it was previously missing, so manual crop-saves silently failed."""
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art:
        raise HTTPException(404)
    vals = {"crop_x": payload.crop_x, "crop_y": payload.crop_y,
            "crop_width": payload.crop_width, "crop_height": payload.crop_height}
    if payload.focal_x is not None:
        vals["focal_x"] = min(1.0, max(0.0, payload.focal_x))
    if payload.focal_y is not None:
        vals["focal_y"] = min(1.0, max(0.0, payload.focal_y))
    new_boxes = _validate_aspect_crops(payload.aspect_crops, art) if payload.aspect_crops else None
    focal_before = edited_fields(art) & {"focal_x", "focal_y"}
    assign_tracked(art, vals)   # ADR-148 F8: a manual crop/focal survives pack refresh
    if (edited_fields(art) & {"focal_x", "focal_y"}) - focal_before:
        mark_edited(art, ["aspect_crops_json"])   # per-aspect boxes override focal framing; keep the user's look
    if new_boxes:
        merged = dict(art.aspect_crops or {})
        merged.update(new_boxes)
        assign_tracked(art, {"aspect_crops_json": json.dumps(merged)})
        mark_edited(art, ["aspect_crops_json"])
    if payload.reset_aspect_crops:
        cur = edited_fields(art) - {"aspect_crops_json"}
        art.user_edited_fields = json.dumps(sorted(cur))
    db.commit(); db.refresh(art)
    return art

def _wipe_artwork(db: Session, art: ArtworkModel) -> None:
    """Delete an artwork's library file + DB row (playlist associations cascade). Shared by the single
    and bulk delete paths so they can't drift."""
    f_path = LIBRARY_DIR / art.filename
    if f_path.is_symlink() or f_path.exists():
        try: f_path.unlink()
        except Exception as e: logger.warning(f"[Delete] could not unlink {f_path}: {e}")
    db.delete(art)

@router.delete("/artworks/{artwork_id}")
def permanent_delete_artwork(artwork_id: int, db: Session = Depends(get_db)):
    art = db.query(ArtworkModel).filter(ArtworkModel.id == artwork_id).first()
    if not art: raise HTTPException(404)
    _wipe_artwork(db, art); db.commit(); return {"status": "wiped"}

@router.post("/artworks/delete")
def bulk_delete_artworks(payload: ArtworkIds, db: Session = Depends(get_db)):
    """Bulk permanent delete (multi-select Delete in the Library). POST (not DELETE) so the id list
    rides in the body without colliding with DELETE /artworks/{id}. Skips ids that no longer exist."""
    arts = db.query(ArtworkModel).filter(ArtworkModel.id.in_(payload.artwork_ids or [-1])).all()
    for art in arts:
        _wipe_artwork(db, art)
    db.commit(); return {"status": "wiped", "count": len(arts)}
