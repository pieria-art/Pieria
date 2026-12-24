"""Unit tests for the e-paper render pipeline (Track B)."""

import io
from pathlib import Path

import pytest
from PIL import Image, ImageOps

from epaper import (
    PALETTES,
    SPECTRA6_DITHER_PALETTE,
    SPECTRA6_GAMMA,
    SPECTRA6_OUTPUT_PALETTE,
    SPECTRA6_TOE_GAMMA,
    SPECTRA6_TOE_KNEE,
    SPECTRA6_TOE_LO,
    SPECTRA6_WHITE_POINT,
    _cached_palette_image,
    _chromatic_ink_hues,
    _fit_rgb,
    _flat_palette,
    _hue_error,
    _hue_error_fraction,
    _spectra6_toe,
    _tone_lut,
    apply_chroma_curve,
    normalize_crop_box,
    pick_crop_for_aspect,
    render_for_epaper,
)


def _make_image(tmp_path: Path, name="src.jpg", mode="RGB", size=(240, 160)) -> Path:
    """Write a small multi-colour gradient so dithering has work to do."""
    img = Image.new(mode, size)
    px = img.load()
    w, h = size
    for y in range(h):
        for x in range(w):
            if mode == "RGBA":
                px[x, y] = (x % 256, y % 256, (x + y) % 256, 255)
            elif mode == "CMYK":
                px[x, y] = (x % 256, y % 256, (x + y) % 256, 0)
            elif mode == "L":
                px[x, y] = (x + y) % 256
            else:
                px[x, y] = (x % 256, y % 256, (x + y) % 256)
    path = tmp_path / name
    img.save(path, format="JPEG" if name.endswith((".jpg", ".jpeg")) else "PNG")
    return path


def _colors(data: bytes):
    im = Image.open(io.BytesIO(data)).convert("RGB")
    return {c for _, c in im.getcolors(maxcolors=1 << 24)}


def test_focal_changes_cover_crop(tmp_path):
    # Tall source: top half red, bottom half blue. A wide cover-crop keeps a horizontal band,
    # so the focal Y selects which half survives.
    img = Image.new("RGB", (200, 400))
    px = img.load()
    for y in range(400):
        for x in range(200):
            px[x, y] = (220, 20, 20) if y < 200 else (20, 20, 220)
    src = tmp_path / "split.png"
    img.save(src)

    top = render_for_epaper(src, 400, 100, palette="spectra6", fit="cover", focal=(0.5, 0.0), fmt="png")
    bot = render_for_epaper(src, 400, 100, palette="spectra6", fit="cover", focal=(0.5, 1.0), fmt="png")
    assert top != bot  # focal moved which band was kept

    def dominant(data):
        im = Image.open(io.BytesIO(data)).convert("RGB")
        return max(im.getcolors(maxcolors=1 << 24))[1]
    rt, _, bt = dominant(top)
    rb, _, bb = dominant(bot)
    assert rt > bt   # top focal kept the red band
    assert bb > rb   # bottom focal kept the blue band


def test_focal_default_is_centered(tmp_path):
    src = _make_image(tmp_path)
    a = render_for_epaper(src, 300, 300, palette="gray4", fit="cover", fmt="png")
    b = render_for_epaper(src, 300, 300, palette="gray4", fit="cover", focal=(0.5, 0.5), fmt="png")
    assert a == b   # omitting focal == explicit center


def test_cover_exact_size_png(tmp_path):
    data = render_for_epaper(_make_image(tmp_path), 600, 400, palette="spectra6", fit="cover", fmt="png")
    im = Image.open(io.BytesIO(data))
    assert im.size == (600, 400)
    assert im.format == "PNG"


def test_output_colors_are_subset_of_palette(tmp_path):
    # spectra6 dithers toward the panel's real primaries but RE-ENCODES to pure primaries on output
    # (so any client — incl. an inky re-quantize — maps each colour unambiguously). See epaper.SPECTRA6_*.
    data = render_for_epaper(_make_image(tmp_path, "a.png"), 300, 200, palette="spectra6", fmt="png")
    assert _colors(data).issubset(set(SPECTRA6_OUTPUT_PALETTE))


def test_spectra6_tone_recipe_is_the_declared_constant(tmp_path):
    """The shipped recipe is a DECLARED pair of constants, and this pins them (ADR-098).

    0.75 is interim and label-derived; the physics-derived media-relative value is ~0.64. Pinning it
    here means changing it is a deliberate act that trips a test and needs an ADR, rather than a
    silent edit. It replaced `_adaptive_gamma`, which now lives in tools/eink/eink_calibrate.py as
    `legacy_adaptive_gamma` and is not importable from epaper at all.
    """
    import epaper

    assert SPECTRA6_WHITE_POINT == 0.75
    assert SPECTRA6_GAMMA == 1.0
    assert not hasattr(epaper, "_adaptive_gamma"), "the retired heuristic must not be back in epaper"

    # And the production path is exactly that LUT, then the dither, then the re-encode.
    src = _make_image(tmp_path, "recipe.png")
    got = render_for_epaper(src, 120, 120, palette="spectra6", fmt="png")

    fitted = _fit_rgb(src, 120, 120, "cover", (0.5, 0.5), None)
    fitted = fitted.point(list(_tone_lut(SPECTRA6_WHITE_POINT, SPECTRA6_GAMMA)) * 3)
    q = fitted.quantize(palette=_cached_palette_image("_spectra6_dither", SPECTRA6_DITHER_PALETTE),
                        dither=Image.Dither.FLOYDSTEINBERG)
    q.putpalette(_flat_palette(SPECTRA6_OUTPUT_PALETTE))
    buf = io.BytesIO()
    q.save(buf, format="PNG")
    assert got == buf.getvalue()


def test_tone_lut_white_point_matches_the_hand_built_lut():
    # _tone_lut replaced seven hand-built copies of the white-point LUT across the tools. This is the
    # equivalence that made that safe; it must keep holding or the bench renders drift from production.
    for wp in (0.64, 0.75, 0.88, 1.0):
        assert list(_tone_lut(wp, 1.0)) == [min(255, int(round(i * wp))) for i in range(256)]
    # gamma=1.0 is a true no-op, and the order is white-point FIRST, then gamma.
    assert list(_tone_lut(0.75, 2.0)) == [
        round(255 * (min(255, int(round(i * 0.75))) / 255) ** 2.0) for i in range(256)
    ]


def test_spectra6_enhance_false_skips_tone_correction(tmp_path):
    # enhance gates the constant tone recipe on the spectra6 path. Still true with a white-point of
    # 0.75, which is not the identity — and enhance=False must be exactly the identity-LUT render.
    src = _make_image(tmp_path, "e.png")
    corrected = render_for_epaper(src, 120, 120, palette="spectra6", fmt="png", enhance=True)
    raw = render_for_epaper(src, 120, 120, palette="spectra6", fmt="png", enhance=False)
    assert corrected != raw

    fitted = _fit_rgb(src, 120, 120, "cover", (0.5, 0.5), None)
    q = fitted.quantize(palette=_cached_palette_image("_spectra6_dither", SPECTRA6_DITHER_PALETTE),
                        dither=Image.Dither.FLOYDSTEINBERG)
    q.putpalette(_flat_palette(SPECTRA6_OUTPUT_PALETTE))
    buf = io.BytesIO()
    q.save(buf, format="PNG")
    assert raw == buf.getvalue()


def test_spectra6_toe_flag_off_is_byte_identical(monkeypatch, tmp_path):
    # SPECTRA6_TOE_ENABLED must ship False, and flipping it off (the default) must be pixel-for-pixel
    # what production has always done -- the toe curve is inert until an ADR turns it on.
    import epaper

    assert epaper.SPECTRA6_TOE_ENABLED is False  # the shipped default

    src = _make_image(tmp_path, "toe_off.png")
    before = render_for_epaper(src, 120, 120, palette="spectra6", fmt="png")

    monkeypatch.setattr(epaper, "SPECTRA6_TOE_ENABLED", False)
    render_for_epaper.cache_clear()
    after = render_for_epaper(src, 120, 120, palette="spectra6", fmt="png")
    assert before == after


def test_spectra6_toe_preserves_channel_ratios(tmp_path):
    # The whole point of the single-scalar form: R:G:B ratios must survive exactly (mod integer
    # rounding), for a non-black pixel below AND above the knee. A per-channel .point() would not.
    for rgb in [(200, 100, 50), (30, 30, 30), (10, 60, 5), (240, 60, 200)]:
        img = Image.new("RGB", (1, 1), rgb)
        out = _spectra6_toe(img).getpixel((0, 0))
        r, g, b = rgb
        y = 0.2126 * r + 0.7152 * g + 0.0722 * b
        if y >= SPECTRA6_TOE_KNEE:
            scale = min(255.0, y * SPECTRA6_WHITE_POINT) / y
        else:
            scale = (SPECTRA6_TOE_LO * (y / SPECTRA6_TOE_KNEE) ** SPECTRA6_TOE_GAMMA) / y
        expected = tuple(min(255, int(c * scale + 0.5)) for c in rgb)
        assert out == expected


def test_spectra6_toe_above_knee_matches_shipping_linear_scale(tmp_path):
    # Above KNEE the toe curve is DEFINED to be shipping's existing linear white-point scale, applied
    # (here) as one scalar rather than per-channel -- for a pixel whose channels already share the
    # scale (i.e. below the 255 clamp), the two must agree exactly.
    rgb = (200, 100, 50)  # y ~= 117.65, well above KNEE=54, and 200*0.75=150 stays under 255
    img = Image.new("RGB", (1, 1), rgb)
    out = _spectra6_toe(img).getpixel((0, 0))
    expected = tuple(min(255, int(round(c * SPECTRA6_WHITE_POINT))) for c in rgb)
    assert out == expected


def test_spectra6_toe_below_knee_hits_the_toe(tmp_path):
    rgb = (30, 30, 30)  # y = 30, below KNEE=54
    img = Image.new("RGB", (1, 1), rgb)
    out = _spectra6_toe(img).getpixel((0, 0))
    y = 30.0
    target = SPECTRA6_TOE_LO * (y / SPECTRA6_TOE_KNEE) ** SPECTRA6_TOE_GAMMA
    expected_channel = min(255, int(30 * (target / y) + 0.5))
    assert out == (expected_channel, expected_channel, expected_channel)
    # It must actually be the TOE branch, not the linear branch, below the knee:
    linear_branch = min(255, int(round(30 * SPECTRA6_WHITE_POINT)))
    assert expected_channel != linear_branch


def test_spectra6_toe_near_black_does_not_divide_by_zero(tmp_path):
    img = Image.new("RGB", (1, 1), (0, 0, 0))
    out = _spectra6_toe(img).getpixel((0, 0))
    assert out == (0, 0, 0)


def test_grayscale_palette_is_only_gray(tmp_path):
    data = render_for_epaper(_make_image(tmp_path, "g.png"), 200, 200, palette="gray4", fmt="png")
    for (r, g, b) in _colors(data):
        assert r == g == b


def test_contain_letterboxes_with_white(tmp_path):
    src = _make_image(tmp_path, "c.png", size=(400, 100))  # wide -> top/bottom padding
    data = render_for_epaper(src, 200, 200, palette="spectra6", fit="contain", fmt="png")
    im = Image.open(io.BytesIO(data))
    assert im.size == (200, 200)
    assert (255, 255, 255) in _colors(data)


def test_bmp_format(tmp_path):
    data = render_for_epaper(_make_image(tmp_path, "b.png"), 120, 120, palette="spectra6", fmt="bmp")
    im = Image.open(io.BytesIO(data))
    assert im.format == "BMP"
    assert im.size == (120, 120)


def test_acep7_subset_holds(tmp_path):
    data = render_for_epaper(_make_image(tmp_path, "o.png"), 100, 100, palette="acep7", fmt="png")
    assert _colors(data).issubset(set(PALETTES["acep7"]))


@pytest.mark.parametrize("mode,name", [("RGBA", "x.png"), ("CMYK", "x.jpg"), ("L", "x.png")])
def test_input_modes_are_normalized(tmp_path, mode, name):
    data = render_for_epaper(_make_image(tmp_path, name, mode=mode), 100, 100, palette="spectra6", fmt="png")
    assert Image.open(io.BytesIO(data)).size == (100, 100)


def test_invalid_palette_raises(tmp_path):
    with pytest.raises(ValueError):
        render_for_epaper(_make_image(tmp_path, "p.png"), 100, 100, palette="nope", fmt="png")


def test_invalid_format_raises(tmp_path):
    with pytest.raises(ValueError):
        render_for_epaper(_make_image(tmp_path, "f.png"), 100, 100, palette="spectra6", fmt="gif")


# --- per-aspect crop presets -------------------------------------------------
# Tier 2 framing: an authored box per screen shape, because a focal point can only SLIDE a
# fixed-size window, never CHOOSE one. Not to be confused with build_pack's Tier-1 crop_box
# (de-bordering "what IS the artwork"), which is baked into the master well before we render.


def _quadrant_src(tmp_path) -> Path:
    """400x400, four solid quadrants — a crop box selects an identifiable one."""
    img = Image.new("RGB", (400, 400))
    px = img.load()
    for y in range(400):
        for x in range(400):
            px[x, y] = ((220, 20, 20) if x < 200 else (20, 220, 20)) if y < 200 else \
                       ((20, 20, 220) if x < 200 else (230, 230, 20))
    src = tmp_path / "quad.png"
    img.save(src)
    return src


def test_crop_box_selects_region(tmp_path):
    src = _quadrant_src(tmp_path)
    tl = render_for_epaper(src, 100, 100, palette="spectra6", fmt="png", crop_box=(0.0, 0.0, 0.5, 0.5))
    br = render_for_epaper(src, 100, 100, palette="spectra6", fmt="png", crop_box=(0.5, 0.5, 1.0, 1.0))
    assert tl != br
    # DOMINANCE, not exact equality. This is a crop test; pinning the exact ink set made it a hostage
    # to the tone recipe. Under ADR-098's white-point the source yellow (230,230,20) compresses to
    # (173,173,15), which is near the yellow ink but not on it, so error diffusion tips a few pixels
    # to green — correct behaviour for a compressing recipe, and not something a crop test should fail on.
    def _dominant(png):
        im = Image.open(io.BytesIO(png)).convert("RGB")
        counts = im.getcolors(maxcolors=256 * 256)
        return max(counts)[1], max(counts)[0] / (im.width * im.height)

    # Measured under ADR-098: top-left is 100% red; bottom-right is 76.7% yellow / 23.3% green
    # (100% yellow with no correction). The 0.6 bar is well clear of that and of a coin flip.
    for png, expected in ((tl, (255, 0, 0)), (br, (255, 255, 0))):
        ink, share = _dominant(png)
        assert ink == expected and share > 0.6, f"expected {expected} dominant, got {ink} at {share:.2%}"


def test_no_crop_box_is_byte_identical(tmp_path):
    """The whole feature must be inert until crop data exists — no silent reframing on upgrade."""
    src = _quadrant_src(tmp_path)
    base = render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3))
    assert render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3),
                             crop_box=None) == base


def test_full_frame_crop_box_is_noop(tmp_path):
    """[0,0,1,1] means 'the whole frame already is the crop' — must not perturb the render."""
    src = _quadrant_src(tmp_path)
    base = render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3))
    assert render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3),
                             crop_box=(0.0, 0.0, 1.0, 1.0)) == base


@pytest.mark.parametrize("bad", [
    (0.5, 0.0, 0.2, 1.0),    # x1 <= x0
    (0.0, 0.9, 1.0, 0.4),    # y1 <= y0
    (-0.1, 0.0, 1.0, 1.0),   # out of range
    (0.0, 0.0, 1.5, 1.0),    # out of range
    (0.0, 0.0, 1.0),         # wrong arity
    ("a", "b", "c", "d"),    # non-numeric
])
def test_invalid_crop_box_falls_back_to_focal(tmp_path, bad):
    """A bad box must degrade to today's behaviour, never raise — device art keeps painting."""
    src = _quadrant_src(tmp_path)
    base = render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3))
    assert render_for_epaper(src, 120, 90, palette="spectra6", fmt="png", focal=(0.4, 0.3),
                             crop_box=bad) == base


def test_focal_is_remapped_into_crop_space(tmp_path):
    """Box crops first, then the fit must anchor on the focal point IN CROP SPACE: a subject near the
    top of the box stays in frame on a much wider panel (centring on the raw focal cut it)."""
    img = Image.new("RGB", (1600, 900), (255, 255, 255))
    for x in range(780, 820):          # black marker near the top of the box, full-image y 100..140
        for y in range(100, 140):
            img.putpixel((x, y), (0, 0, 0))
    src = tmp_path / "marker.png"
    img.save(src)
    box = (0.0, 0.05, 1.0, 0.95)       # 16:9-ish box; marker at crop y ~ 0.06..0.16
    focal = (0.5, 0.13)
    wide = _fit_rgb(src, 400, 100, "cover", focal, box)
    assert min(wide.convert("L").get_flattened_data()) < 60, "marker was cut out of the wide render"
    # control: the old behaviour (focal used raw as crop-space centring) clips it
    cropped = img.crop((0, 45, 1600, 855))
    old = ImageOps.fit(cropped, (400, 100), method=Image.Resampling.LANCZOS, centering=(0.5, 0.0))
    assert min(old.convert("L").get_flattened_data()) < 60  # sanity: top-anchored would see it
    centred = ImageOps.fit(cropped, (400, 100), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
    assert min(centred.convert("L").get_flattened_data()) > 200, "control: centring should cut the marker"


def test_normalize_crop_box_accepts_and_rejects():
    assert normalize_crop_box([0.1, 0.2, 0.9, 0.8]) == (0.1, 0.2, 0.9, 0.8)
    assert normalize_crop_box((0.0, 0.0, 1.0, 1.0)) is None      # near-full == no-op
    assert normalize_crop_box([0.0, 0.0, 0.999, 0.999]) is None  # within the 0.002 tolerance
    assert normalize_crop_box(None) is None
    assert normalize_crop_box([0.5, 0.5, 0.5, 0.9]) is None      # zero width


def test_pick_crop_for_aspect_picks_nearest_ratio():
    crops = {"16:9": [0, 0, 1, 0.5], "9:16": [0.2, 0, 0.6, 1],
             "4:3": [0, 0, 1, 0.75], "3:4": [0.1, 0, 0.8, 1]}
    assert pick_crop_for_aspect(crops, 3840, 2160) == (0.0, 0.0, 1.0, 0.5)     # exact 16:9
    assert pick_crop_for_aspect(crops, 1080, 1920) == (0.2, 0.0, 0.6, 1.0)     # exact 9:16
    assert pick_crop_for_aspect(crops, 1600, 1200) == (0.0, 0.0, 1.0, 0.75)    # exact 4:3
    # an odd panel still gets the closest preset rather than falling back to a focal cover
    assert pick_crop_for_aspect(crops, 1872, 1404) == (0.0, 0.0, 1.0, 0.75)


def test_pick_crop_for_aspect_degrades_quietly():
    assert pick_crop_for_aspect({}, 1600, 1200) is None
    assert pick_crop_for_aspect(None, 1600, 1200) is None
    assert pick_crop_for_aspect({"bogus": [0, 0, 1, 1]}, 1600, 1200) is None
    assert pick_crop_for_aspect({"4:3": "nonsense"}, 1600, 1200) is None
    assert pick_crop_for_aspect({"4:3": [0, 0, 1, 0.75]}, 1600, 0) is None     # no divide-by-zero


# --- Hue-conditioned chroma curve (ADR-088 correction) ------------------------------------------

def _solid(rgb, size=(64, 64)):
    return Image.new("RGB", size, rgb)


def _mean_chroma(img):
    px = list(img.convert("RGB").get_flattened_data())
    return sum(max(p) - min(p) for p in px) / len(px)


def test_chromatic_ink_hues_excludes_black_and_white():
    """The floor is keyed on hue, and black/white carry none — including them would put a spurious
    'well-served' hue peak wherever their nominal hue happens to land."""
    hues = _chromatic_ink_hues()
    assert len(hues) == 4, f"expected the 4 chromatic inks, got {hues}"


def test_hue_error_peaks_between_inks_and_vanishes_on_them():
    for ink_hue in _chromatic_ink_hues():
        assert _hue_error(ink_hue) == 0.0
    # midway between the two closest inks nothing serves the hue well
    a, b = sorted(_chromatic_ink_hues())[:2]
    assert _hue_error((a + b) / 2.0) > 0.0


def test_chroma_curve_crushes_an_unservable_hue_and_spares_a_servable_one():
    """The whole point: same lever, opposite outcomes, decided by hue alone.

    Guards the ADR-088 correction — June's skin (a hue no ink serves) must lose its faint colour
    while Sunflowers' pale wall (essentially the yellow ink's own hue) must keep it.
    """
    inks = _chromatic_ink_hues()
    served = int(min(inks))                                   # sits exactly on an ink
    # the WORST-served hue, found rather than assumed: a fixed offset can silently land on another
    # ink (yellow+64 is green, which is how the first version of this test fooled itself).
    unserved = max(range(256), key=_hue_error)
    assert _hue_error(unserved) > _hue_error(served)

    on_ink = Image.new("HSV", (64, 64), (served, 90, 220)).convert("RGB")
    off_ink = Image.new("HSV", (64, 64), (unserved, 90, 220)).convert("RGB")

    kept = apply_chroma_curve(on_ink, chroma_gamma=2.0, floor_max=0.7, hue_e0=20.0)
    crushed = apply_chroma_curve(off_ink, chroma_gamma=2.0, floor_max=0.7, hue_e0=20.0)

    kept_ratio = _mean_chroma(kept) / max(_mean_chroma(on_ink), 1e-6)
    crushed_ratio = _mean_chroma(crushed) / max(_mean_chroma(off_ink), 1e-6)
    assert kept_ratio > crushed_ratio, (
        f"a hue an ink can serve must keep more chroma than one none can "
        f"(kept {kept_ratio:.3f} vs crushed {crushed_ratio:.3f})")


def test_chroma_curve_is_a_noop_when_disabled():
    src = _solid((200, 120, 60))
    assert apply_chroma_curve(src, chroma_gamma=1.0, floor_max=0.0, hue_e0=20.0) is src


def test_chroma_curve_preserves_size_and_mode():
    src = _solid((200, 120, 60), size=(80, 40))
    out = apply_chroma_curve(src, chroma_gamma=2.0, floor_max=0.7, hue_e0=20.0)
    assert out.size == (80, 40) and out.mode == "RGB"


def test_chroma_curve_never_raises_saturation():
    """s' = max(s**k, s*floor) with k>=1 and floor<=1 can only attenuate — a curve that BOOSTS
    chroma would push more colour at a palette that is already over-saturating."""
    src = Image.new("HSV", (64, 64), (30, 200, 200)).convert("RGB")
    out = apply_chroma_curve(src, chroma_gamma=2.0, floor_max=1.0, hue_e0=20.0)
    assert _mean_chroma(out) <= _mean_chroma(src) + 1.0


def test_gap_normalised_floor_has_no_dead_zones():
    """The absolute-cutoff floor annihilated 38% of the hue circle, and only in the WIDE ink gaps.

    Guards the 2026-08-28 panel finding: the chromatic inks are unevenly spaced (yellow 36, green
    100, blue 172, red 253), so a fixed cutoff spares the narrow warm arc and wipes out cool faint
    colour — a woodblock's pale blue vanished. Gap normalisation must reach zero only AT a midpoint.
    """
    dead_abs = [h for h in range(256) if 0.7 * max(0.0, 1 - _hue_error(h) / 20.0) == 0.0]
    dead_gap = [h for h in range(256) if 0.7 * (1 - _hue_error_fraction(h)) <= 0.0]
    assert len(dead_abs) > 80, "expected the absolute cutoff to have wide dead zones"
    assert len(dead_gap) <= 6, f"gap normalisation should kill only midpoints, got {dead_gap}"


def test_gap_normalised_floor_peaks_on_every_ink():
    for ink in _chromatic_ink_hues():
        assert _hue_error_fraction(ink) == 0.0, f"floor must be full on ink hue {ink}"


def test_floor_min_keeps_colour_everywhere():
    """floor_min is the guarantee that no hue is ever stripped completely."""
    worst = max(range(256), key=_hue_error_fraction)
    # FAINT colour specifically: floor_min only bites where s*floor_min exceeds s**k, i.e. below
    # s = floor_min**(1/(k-1)). At k=2, floor_min=0.35 that is s < 0.35 -- saturated content is
    # governed by the curve, not the floor, which is exactly the intended division of labour.
    src = Image.new("HSV", (32, 32), (worst, 40, 200)).convert("RGB")
    stripped = apply_chroma_curve(src, 2.0, 0.7, 20.0, gap_normalised=True, floor_min=0.0)
    kept = apply_chroma_curve(src, 2.0, 0.7, 20.0, gap_normalised=True, floor_min=0.35)
    assert _mean_chroma(kept) > _mean_chroma(stripped)


def test_spectra6_toe_is_bit_identical_to_shipping_above_the_knee():
    # 🔑 The invariant that makes the toe a strict SUPERSET of shipping: every pixel at or above the
    # knee must come out EXACTLY as `_tone_lut` would render it -- not within one count, exactly.
    #
    # This is not pedantry. `_tone_lut` rounds with Python's `round()` (banker's rounding); the toe's
    # arithmetic rounds half UP, and the two disagree on 32 of the 256 byte values. A single count of
    # difference is enough for Floyd-Steinberg to relocate dots across the whole frame: before this
    # was fixed, works with below_knee < 0.001 -- which the curve provably cannot touch -- still
    # differed from shipping in 24-50% of pixels. That made every toe render a tone change AND an
    # unrelated dither-noise change, on every work in the library.
    lut = _tone_lut(SPECTRA6_WHITE_POINT, SPECTRA6_GAMMA)
    greys = [v for v in range(256) if v >= SPECTRA6_TOE_KNEE]
    img = Image.new("RGB", (len(greys), 1))
    for x, v in enumerate(greys):
        img.putpixel((x, 0), (v, v, v))
    out = _spectra6_toe(img)
    for x, v in enumerate(greys):
        assert out.getpixel((x, 0)) == (lut[v], lut[v], lut[v]), f"grey {v} diverged from shipping"


# --- ADR-085 closed by ADR-148: orientation mismatch always crops to fill (no side margins) ----------

def _solid_file(tmp_path, name, size, color=(20, 40, 160)):
    p = tmp_path / name
    Image.new("RGB", size, color).save(p)
    return p


def _split_portrait(tmp_path, name):
    """Portrait work: top half red, bottom half green."""
    p = tmp_path / name
    img = Image.new("RGB", (300, 600), (200, 0, 0))
    img.paste((0, 200, 0), (0, 300, 300, 600))
    img.save(p)
    return p


def _colours(img):
    return {c for _, c in img.getcolors(maxcolors=1 << 20)}


def test_portrait_work_on_landscape_panel_fills_even_when_contain_requested(tmp_path):
    src = _solid_file(tmp_path, "p.png", (300, 600))
    for fit in ("cover", "contain"):
        out = _fit_rgb(src, 400, 300, fit, (0.5, 0.5), None)
        assert out.size == (400, 300)
        assert (255, 255, 255) not in _colours(out)


def test_landscape_work_on_portrait_panel_fills_symmetric(tmp_path):
    src = _solid_file(tmp_path, "l.png", (600, 300))
    out = _fit_rgb(src, 300, 400, "contain", (0.5, 0.5), None)
    assert out.size == (300, 400)
    assert (255, 255, 255) not in _colours(out)


def test_mismatch_uses_aspect_crops_box_for_panel_shape(tmp_path):
    p = _split_portrait(tmp_path, "split.png")
    crops = {"4:3": [0.0, 0.5, 1.0, 1.0], "3:4": [0.0, 0.0, 1.0, 1.0]}
    box = pick_crop_for_aspect(crops, 400, 300)
    assert box == (0.0, 0.5, 1.0, 1.0)
    out = _fit_rgb(p, 400, 300, "cover", (0.5, 0.0), box)
    assert out.size == (400, 300)
    assert _colours(out) == {(0, 200, 0)}   # the reviewed box wins over the top-anchored focal


def test_mismatch_without_box_is_focal_anchored_cover(tmp_path):
    p = _split_portrait(tmp_path, "split2.png")
    top = _fit_rgb(p, 400, 300, "contain", (0.5, 0.0), None)
    bot = _fit_rgb(p, 400, 300, "contain", (0.5, 1.0), None)
    assert top.getpixel((200, 150)) == (200, 0, 0)
    assert bot.getpixel((200, 150)) == (0, 200, 0)


def test_same_orientation_contain_unchanged(tmp_path):
    src = _solid_file(tmp_path, "w.png", (400, 100))
    out = _fit_rgb(src, 400, 300, "contain", (0.5, 0.5), None)
    assert out.getpixel((200, 2)) == (255, 255, 255)   # still letterboxed: orientations agree


def test_png_without_optimize_roundtrips_like_optimized(tmp_path):
    """Dropping optimize=True (slow, ~6% bytes) must not change mode/palette/pixels."""
    src = _make_image(tmp_path)
    data = render_for_epaper(src, 200, 120, palette="spectra6", fit="cover", fmt="png")
    got = Image.open(io.BytesIO(data))
    got.load()
    ref_buf = io.BytesIO()
    got.save(ref_buf, format="PNG", optimize=True)
    ref = Image.open(io.BytesIO(ref_buf.getvalue()))
    ref.load()
    assert got.mode == ref.mode
    assert got.getpalette() == ref.getpalette()
    assert got.tobytes() == ref.tobytes()


# --- TRMNL / greyscale PNG + device byte caps ----------------------------------------------------------

import logging  # noqa: E402
import struct  # noqa: E402


def _ihdr(data: bytes) -> tuple[int, int]:
    """(bit depth, colour type) from a PNG's IHDR."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR"
    return data[24], data[25]


def _noisy_src(tmp_path, size=(400, 300)):
    import random
    rnd = random.Random(1)
    img = Image.new("RGB", size)
    img.putdata([(rnd.randrange(256),) * 3 for _ in range(size[0] * size[1])])
    p = tmp_path / "noise.png"
    img.save(p)
    return p


@pytest.mark.parametrize("palette,depth", [("bw", 1), ("gray4", 2), ("gray16", 4)])
def test_greyscale_png_is_true_greyscale(tmp_path, palette, depth):
    src = _noisy_src(tmp_path)
    data = render_for_epaper(src, 200, 120, palette=palette)
    assert _ihdr(data) == (depth, 0)
    assert Image.open(io.BytesIO(data)).size == (200, 120)


def test_colour_palette_png_is_still_palette_type(tmp_path):
    src = _noisy_src(tmp_path)
    assert _ihdr(render_for_epaper(src, 200, 120, palette="spectra6"))[1] == 3


def test_bw_bmp_is_one_bit_and_other_bmp_is_24bit(tmp_path):
    src = _noisy_src(tmp_path)
    bw = render_for_epaper(src, 200, 120, palette="bw", fmt="bmp")
    assert Image.open(io.BytesIO(bw)).mode == "1"
    assert struct.unpack("<H", bw[28:30])[0] == 1
    g = render_for_epaper(src, 200, 120, palette="gray4", fmt="bmp")
    assert struct.unpack("<H", g[28:30])[0] == 24


def test_max_bytes_steps_down_greys(tmp_path):
    src = _noisy_src(tmp_path)
    full = render_for_epaper(src, 200, 120, palette="gray16")
    assert _ihdr(full)[0] == 4
    # Just under the gray16 size -> something smaller must come back, within the cap.
    g4 = render_for_epaper(src, 200, 120, palette="gray4", max_bytes=10**9)
    cap = len(g4) + 1
    fit = render_for_epaper(src, 200, 120, palette="gray16", max_bytes=cap)
    assert len(fit) <= cap
    assert _ihdr(fit)[0] in (1, 2)
    # Tighter again -> bw
    bw = render_for_epaper(src, 200, 120, palette="bw")
    cap2 = len(bw) + 1
    fit2 = render_for_epaper(src, 200, 120, palette="gray16", max_bytes=cap2)
    assert _ihdr(fit2)[0] == 1 and len(fit2) <= cap2


def test_max_bytes_unreachable_returns_bytes_and_warns(tmp_path, caplog):
    src = _noisy_src(tmp_path)
    with caplog.at_level(logging.WARNING, logger="artwork-display-api"):
        data = render_for_epaper(src, 200, 120, palette="gray16", max_bytes=10)
    assert _ihdr(data) == (1, 0)
    assert any("max_bytes" in r.message for r in caplog.records)


def test_max_bytes_colour_palette_only_recompresses(tmp_path, caplog):
    src = _noisy_src(tmp_path)
    with caplog.at_level(logging.WARNING, logger="artwork-display-api"):
        data = render_for_epaper(src, 200, 120, palette="spectra6", max_bytes=10)
    assert _ihdr(data)[1] == 3
    assert caplog.records


def test_device_presets_shape():
    from epaper import DEVICE_PRESETS
    assert set(DEVICE_PRESETS) == {"trmnl-og", "trmnl-og-2bit", "trmnl-x"}
    for p in DEVICE_PRESETS.values():
        assert p["palette"] in PALETTES and p["max_bytes"] > 0 and p["label"]


# --- Greyscale tone (ADR-160) + rotate ------------------------------------------------------------------

def _mean(data: bytes) -> float:
    from PIL import ImageStat
    return ImageStat.Stat(Image.open(io.BytesIO(data)).convert("L")).mean[0]


def _ramp_src(tmp_path, name, top):
    """Horizontal luma ramp 0..top."""
    img = Image.new("L", (256, 160))
    img.putdata([round(x * top / 255) for _ in range(160) for x in range(256)])
    p = tmp_path / name
    img.convert("RGB").save(p)
    return p


@pytest.mark.parametrize("palette", ["bw", "gray4"])
def test_dark_work_is_lifted_on_small_grey_palettes(tmp_path, palette):
    src = _ramp_src(tmp_path, "dark.png", 80)      # mean luma ~40
    plain = _mean(render_for_epaper(src, 256, 160, palette=palette, enhance=False))
    lifted = _mean(render_for_epaper(src, 256, 160, palette=palette))
    assert lifted > plain * 1.5
    assert lifted < 100                            # still a dark picture


def test_gray16_and_light_works_are_not_lifted(tmp_path):
    dark = _ramp_src(tmp_path, "dark.png", 80)
    assert _mean(render_for_epaper(dark, 256, 160, palette="gray16")) == pytest.approx(40, abs=3)
    light = _ramp_src(tmp_path, "light.png", 255)
    assert _mean(render_for_epaper(light, 256, 160, palette="gray4")) == pytest.approx(127, abs=4)


def test_all_black_source_survives_the_lift(tmp_path):
    p = tmp_path / "black.png"
    Image.new("RGB", (64, 64), (0, 0, 0)).save(p)
    assert _mean(render_for_epaper(p, 64, 64, palette="gray4")) == 0


def test_coloured_flat_area_dithers_to_its_luma(tmp_path):
    """Dithering RGB straight onto greys turned coloured areas into one flat, wrong grey."""
    p = tmp_path / "skin.png"
    Image.new("RGB", (200, 200), (190, 120, 40)).save(p)     # luma ~132
    assert _mean(render_for_epaper(p, 200, 200, palette="gray4")) == pytest.approx(132, abs=4)


@pytest.mark.parametrize("rotate,corner", [(90, (199, 0)), (270, (0, 119))])
def test_rotate_composes_for_the_turned_shape(tmp_path, rotate, corner):
    img = Image.new("RGB", (120, 200), (255, 255, 255))      # portrait, exactly h x w
    img.paste((0, 0, 0), (0, 0, 40, 40))                     # black top-left corner
    p = tmp_path / "portrait.png"
    img.save(p)
    out = Image.open(io.BytesIO(render_for_epaper(p, 200, 120, palette="bw", rotate=rotate))).convert("L")
    assert out.size == (200, 120)
    corners = [(0, 0), (199, 0), (0, 119), (199, 119)]
    assert [c for c in corners if out.getpixel(c) == 0] == [corner]


def test_bad_rotate_raises(tmp_path):
    with pytest.raises(ValueError):
        render_for_epaper(_noisy_src(tmp_path), 200, 120, rotate=45)
