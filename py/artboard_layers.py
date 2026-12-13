"""Artboard layer helpers: align separately drawn element layers onto the approved image and stack
them into a layered PSD. Same CLI and JSON style as artboard_img.py, called through lib/py.js.

usage: python artboard_layers.py <command> [json-request]

Commands:
  align    {ref, layer, keyColor?, refKeyColor?, refKeyed?, keyed?, out?}
           -> {matrix, method, init, refined, error, visiblePixels, inliers, scale, dx, dy, ...}
  psd      {ref, out, layers:[{path, name, group?, keyColor?, keyed?}], align?, keyColor?,
            refKeyColor?, refKeyed?, referenceName?, composite?, alignedDir?}
           -> {out, width, height, layers:[{name, group, method, error, ...}]}
  inspect  {psd} -> {width, height, tree:[{name, kind, visible, bbox, children?}]}

Ported from reference/layers_align_psd.py (the hand-run Crosshaven logo session): each element is
drawn ALONE by the image model, keyed, then aligned with a similarity transform (SIFT + RANSAC),
refined with ECC, and placed by an outline fit when the shape is too flat for features. The
reference's fallback was specific to that logo (the widest plate); here it is a generic
multi-scale outline + colour match against the approved image. Cutting the flat approved image
into colour zones is deliberately NOT done (the user rejected it as sloppy).

Images that already have transparency are used as they are; opaque images are chroma-keyed first
(same key as artboard_img.py) with their keyColor, or, when it is missing or 'auto', with the
screen colour found on the image border. Layer order is always bottom to top. `method` is 'sift'
(features, ECC refinement rejected), 'ecc' (features + ECC refinement) or 'bbox' (outline fit,
`refined` tells whether ECC was kept). `error` is null when too few pixels are visible.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from artboard_img import (  # noqa: E402
    UserError,
    ensure_parent,
    key_array,
    need,
    open_image,
    run_cli,
    save_atomic,
)

KEY_COLORS = ("green", "magenta")
GREY = 110  # backdrop for transparent pixels when comparing images (reference: gray_on_grey)
SOLID = 128  # alpha above this counts as part of the shape
SIFT_FEATURES = 6000
RATIO_TEST = 0.75
RANSAC_THRESHOLD = 3.0
MIN_INLIERS = 15  # fewer than this and the outline fit is used instead
SCALE_RANGE = (0.4, 2.5)  # plausible element scale; outside it SIFT is not trusted
ECC_ITERATIONS = 200
ECC_EPS = 1e-6
ECC_MAX_SCALE_CHANGE = 0.05  # ECC refinement is kept only when it stays near its start
ECC_MAX_SHIFT = 40.0
ECC_CROP_MARGIN = 24  # px of context kept around the layer when ECC works on crops
ECC_MAX_COLOR_LOSS = 0.5  # visible colour error may grow this much and the refinement is kept
ECC_MAX_OUTLINE_LOSS = 0.15  # same for the outline distance (px)
ERROR_MIN_PIXELS = 50  # fewer visible pixels than this and the error is unknown (null)

# Outline fit (fallback for flat shapes): coarse search over the whole image at a small working
# size, then a fine search near the best hit at a larger working size.
FIT_COARSE_SIZE = 400
FIT_FINE_SIZE = 1200
FIT_COARSE_STEPS = 36
FIT_FINE_SPREAD = 0.06
FIT_FINE_STEPS = 13
FIT_PAD = 2  # transparent border (working px) around the template so its outline has edges
FIT_EDGE_CLIP = 10.0  # chamfer distance cap (working px) so hidden outline parts do not dominate
FIT_COLOR_WEIGHT = 1.0 / 20  # cost = mean chamfer px + RMS colour difference * weight


# ---------------------------------------------------------------------------------------------
# loading

def check_color(color, what="keyColor"):
    """A key colour, or None for 'detect it from the image border' (also for 'auto')."""
    if color in (None, "", "auto"):
        return None
    if color not in KEY_COLORS:
        raise UserError(f"bad {what} '{color}' (green, magenta or auto)")
    return color


def detect_key_color(rgb):
    """Green or magenta when most of the image border is that screen colour, else None."""
    import numpy as np

    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    r, g, b = border[:, 0], border[:, 1], border[:, 2]
    green = float(((g - np.maximum(r, b)) > 0.3).mean())
    magenta = float(((np.minimum(r, b) - g) > 0.3).mean())
    if max(green, magenta) < 0.5:
        return None
    return "green" if green >= magenta else "magenta"


def has_transparency(im):
    if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
        lo, _ = im.convert("RGBA").getchannel("A").getextrema()
        return lo < 255
    return False


def load_rgba(path, key_color=None, keyed=None, fallback="green"):
    """Loads an image as (uint8 RGBA array, key colour used or None when already keyed).

    Images with transparency are used as they are; opaque ones are keyed with key_color, or with
    the screen colour detected on the border when key_color is None (else `fallback`).
    keyed=True forces "use the alpha as is", keyed=False forces keying.
    """
    import numpy as np

    im = open_image(path)
    if keyed is None:
        keyed = has_transparency(im)
    if keyed:
        return np.ascontiguousarray(np.asarray(im.convert("RGBA"))), None
    rgb = np.asarray(im.convert("RGB")).astype(np.float32) / 255
    color = key_color or detect_key_color(rgb) or fallback
    return (key_array(rgb, color) * 255).round().astype(np.uint8), color


def on_grey(rgba):
    """RGB float32 composite over a mid grey, so transparent areas compare as neutral."""
    import numpy as np

    a = rgba[..., 3:4].astype(np.float32) / 255
    return rgba[..., :3].astype(np.float32) * a + GREY * (1 - a)


def gray_on_grey(rgba):
    import cv2
    import numpy as np

    return cv2.cvtColor(on_grey(rgba).round().astype(np.uint8), cv2.COLOR_RGB2GRAY)


def edge_map(rgba):
    """Colour edges plus the alpha outline, as a 0/255 uint8 image."""
    import cv2
    import numpy as np

    edges = cv2.Canny(gray_on_grey(rgba), 50, 150)
    solid = (rgba[..., 3] > SOLID).astype(np.uint8) * 255
    outline = cv2.morphologyEx(solid, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8))
    return np.maximum(edges, outline)


def bbox_of(mask, margin, shape):
    """(x0, y0, x1, y1) of the non-zero pixels grown by margin and clipped to shape, or None."""
    import numpy as np

    ys, xs = np.nonzero(mask)
    if xs.size == 0:
        return None
    h, w = shape[:2]
    return (max(0, int(xs.min()) - margin), max(0, int(ys.min()) - margin),
            min(w, int(xs.max()) + 1 + margin), min(h, int(ys.max()) + 1 + margin))


def scale_of(m):
    import numpy as np

    return float(np.hypot(m[0, 0], m[1, 0]))


# ---------------------------------------------------------------------------------------------
# error

def visible_error(layer, ref, above=None):
    """Mean colour error where this layer should be visible in the reference (reference script).

    Counts pixels opaque in both, not covered by layers stacked above. Returns (error|nan, pixels).
    """
    import numpy as np

    vis = (layer[..., 3] > 200) & (ref[..., 3] > 200)
    if above is not None:
        vis &= above < 20
    n = int(vis.sum())
    if n < ERROR_MIN_PIXELS:
        return float("nan"), n
    d = np.abs(layer[..., :3].astype(np.int32) - ref[..., :3].astype(np.int32)).mean(-1)
    return float(d[vis].mean()), n


# ---------------------------------------------------------------------------------------------
# aligner

class Aligner:
    """Aligns layers onto one reference image (uint8 RGBA). Reference features are cached."""

    def __init__(self, ref):
        import cv2

        self.ref = ref
        self.H, self.W = ref.shape[:2]
        self.ref_g = gray_on_grey(ref)
        self._sift = None
        self._ref_kd = None
        self._fit = {}
        self._cv2 = cv2

    # --- SIFT + RANSAC similarity ------------------------------------------------------------

    def sift(self):
        cv2 = self._cv2
        if self._sift is None:
            self._sift = cv2.SIFT_create(nfeatures=SIFT_FEATURES)
            mask = (self.ref[..., 3] > SOLID).astype("uint8") * 255
            self._ref_kd = self._sift.detectAndCompute(self.ref_g, mask)
        return self._sift

    def sift_estimate(self, g, mask):
        """Returns (matrix or None, inliers)."""
        import numpy as np

        cv2 = self._cv2
        sift = self.sift()
        kr, dr = self._ref_kd
        kl, dl = sift.detectAndCompute(g, mask)
        if dl is None or dr is None or len(kl) < 8 or len(kr) < 2:
            return None, 0
        matcher = cv2.BFMatcher(cv2.NORM_L2)
        good = [p[0] for p in matcher.knnMatch(dl, dr, k=2) if len(p) == 2 and p[0].distance < RATIO_TEST * p[1].distance]
        if len(good) < 6:
            return None, 0
        src = np.float32([kl[m.queryIdx].pt for m in good])
        dst = np.float32([kr[m.trainIdx].pt for m in good])
        est, inl = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=RANSAC_THRESHOLD)
        if est is None or inl is None:
            return None, 0
        return est.astype(np.float32), int(inl.sum())

    # --- outline fit (flat shapes) -----------------------------------------------------------

    def fit_features(self, f):
        """Reference image at working scale f: RGB on grey and the clipped edge distance map."""
        import numpy as np

        cv2 = self._cv2
        key = round(f, 6)
        if key not in self._fit:
            size = (max(1, round(self.W * f)), max(1, round(self.H * f)))
            small = cv2.resize(self.ref, size, interpolation=cv2.INTER_AREA) if f < 1 else self.ref
            edges = edge_map(small)
            dist = cv2.distanceTransform((edges == 0).astype(np.uint8), cv2.DIST_L2, 3)
            self._fit[key] = (np.ascontiguousarray(on_grey(small)), np.minimum(dist, FIT_EDGE_CLIP).astype(np.float32))
        return self._fit[key]

    def fit_search(self, crop, f, scales, window=None):
        """Best (cost, scale, x, y) of `crop` over the reference at working scale f.

        x, y are where the crop's top-left lands, in full-size reference pixels. `window` is an
        optional (x0, y0, x1, y1) search area in full-size pixels.
        """
        import numpy as np

        cv2 = self._cv2
        rgb, dist = self.fit_features(f)
        ox = oy = 0
        if window is not None:
            x0, y0, x1, y1 = [int(round(v * f)) for v in window]
            x0, y0 = max(0, x0), max(0, y0)
            x1, y1 = min(rgb.shape[1], x1), min(rgb.shape[0], y1)
            rgb, dist = rgb[y0:y1, x0:x1], dist[y0:y1, x0:x1]
            ox, oy = x0, y0
        ih, iw = dist.shape[:2]
        ch, cw = crop.shape[:2]
        best = None
        for s in scales:
            k = s * f
            tw, th = int(round(cw * k)), int(round(ch * k))
            if tw < 4 or th < 4 or tw + 2 * FIT_PAD > iw or th + 2 * FIT_PAD > ih:
                continue
            t = cv2.resize(crop, (tw, th), interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_LINEAR)
            # a clear border so the outline of a shape that fills its crop shows up as edges
            t = cv2.copyMakeBorder(t, FIT_PAD, FIT_PAD, FIT_PAD, FIT_PAD, cv2.BORDER_CONSTANT, value=(0, 0, 0, 0))
            solid = (t[..., 3] > SOLID).astype(np.float32)
            n_solid = float(solid.sum())
            edges = (edge_map(t) > 0).astype(np.float32)
            n_edges = float(edges.sum())
            if n_solid < 4 or n_edges < 4:
                continue
            mask3 = np.ascontiguousarray(np.dstack([solid] * 3))
            sq = cv2.matchTemplate(rgb, np.ascontiguousarray(on_grey(t)), cv2.TM_SQDIFF, mask=mask3)
            rms = np.sqrt(np.maximum(sq, 0) / (3 * n_solid))
            chamfer = cv2.matchTemplate(dist, edges, cv2.TM_CCORR) / n_edges
            cost = chamfer + rms * FIT_COLOR_WEIGHT
            _, _, loc, _ = cv2.minMaxLoc(np.where(np.isfinite(cost), cost, np.inf).astype(np.float32))
            c = float(cost[loc[1], loc[0]])
            if best is None or c < best[0]:
                # the actual scale after rounding the template size
                sx = tw / (cw * f)
                best = (c, sx, (loc[0] + FIT_PAD + ox) / f, (loc[1] + FIT_PAD + oy) / f)
        return best

    def outline_fit(self, rgba):
        """Similarity transform placing a (flat) layer where its outline and colour match best."""
        import numpy as np

        ys, xs = np.where(rgba[..., 3] > SOLID)
        if xs.size == 0:
            raise UserError("layer is empty after keying")
        x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
        crop = np.ascontiguousarray(rgba[y0:y1, x0:x1])
        big = max(self.W, self.H)
        f1 = min(1.0, FIT_COARSE_SIZE / big)
        scales = np.geomspace(SCALE_RANGE[0], SCALE_RANGE[1], FIT_COARSE_STEPS)
        best = self.fit_search(crop, f1, scales)
        if best is None:
            raise UserError("layer does not fit inside the reference at any plausible scale")
        f2 = min(1.0, FIT_FINE_SIZE / big)
        if f2 > f1 * 1.01:
            _, s, x, y = best
            bw, bh = (x1 - x0) * s, (y1 - y0) * s
            margin = max(16.0, 0.15 * max(bw, bh), 3.0 / f1)
            window = (x - margin, y - margin, x + bw + margin, y + bh + margin)
            fine = self.fit_search(crop, f2, s * np.linspace(1 - FIT_FINE_SPREAD, 1 + FIT_FINE_SPREAD, FIT_FINE_STEPS), window)
            if fine is not None:
                best = fine
        _, s, x, y = best
        return np.float32([[s, 0, x - s * x0], [0, s, y - s * y0]])

    # --- ECC refine ---------------------------------------------------------------------------

    def ecc_refine(self, g, mask, m):
        """Affine ECC refinement of m (layer -> reference) inside the layer's own footprint.

        The warp maps template (layer) coordinates to input (reference) coordinates. Returns the
        refined matrix, or None when ECC fails or drifts too far from its start.
        """
        import numpy as np

        cv2 = self._cv2
        try:
            warped_mask = cv2.warpAffine(mask, m, (self.W, self.H), flags=cv2.INTER_NEAREST)
            warped_mask = cv2.dilate(warped_mask, np.ones((9, 9), np.uint8))
            # ECC cost grows with the image size: work on crops around the layer (template) and
            # around where it lands (input), then move the matrix back to full-image coordinates
            lb = bbox_of(mask, ECC_CROP_MARGIN, g.shape)
            rb = bbox_of(warped_mask, ECC_CROP_MARGIN + int(ECC_MAX_SHIFT), self.ref_g.shape)
            if lb is None or rb is None:
                return None
            lx, ly = lb[0], lb[1]
            rx, ry = rb[0], rb[1]
            a = m[:, :2].astype(np.float64)
            start = np.hstack([a, (m[:, 2] + a @ [lx, ly] - [rx, ry]).reshape(2, 1)]).astype(np.float32)
            crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, ECC_ITERATIONS, ECC_EPS)
            _, mc = cv2.findTransformECC(
                np.ascontiguousarray(g[lb[1]:lb[3], lb[0]:lb[2]]),
                np.ascontiguousarray(self.ref_g[rb[1]:rb[3], rb[0]:rb[2]]),
                start, cv2.MOTION_AFFINE, crit,
                np.ascontiguousarray(warped_mask[rb[1]:rb[3], rb[0]:rb[2]]), 5)
        except cv2.error:
            return None
        a2 = mc[:, :2].astype(np.float64)
        m2 = np.hstack([a2, (mc[:, 2] - a2 @ [lx, ly] + [rx, ry]).reshape(2, 1)]).astype(np.float32)
        s0, s2 = scale_of(m), scale_of(m2)
        if not np.all(np.isfinite(m2)) or s0 <= 0:
            return None
        if abs(s2 / s0 - 1) < ECC_MAX_SCALE_CHANGE and abs(m2[0, 2] - m[0, 2]) < ECC_MAX_SHIFT and abs(m2[1, 2] - m[1, 2]) < ECC_MAX_SHIFT:
            return m2
        return None

    def outline_error(self, warped):
        """Mean distance (px, capped) from the placed layer's edges to the reference's edges."""
        import numpy as np

        _, dist = self.fit_features(1.0)
        edges = edge_map(warped) > 0
        return float(dist[edges].mean()) if edges.any() else float(FIT_EDGE_CLIP)

    # --- all together -------------------------------------------------------------------------

    def warp(self, rgba, m):
        cv2 = self._cv2
        return cv2.warpAffine(rgba, m, (self.W, self.H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))

    def align(self, rgba):
        """Returns dict(matrix, method, init, refined, inliers, warped)."""
        import numpy as np

        if not (rgba[..., 3] > SOLID).any():
            raise UserError("layer is empty after keying")
        g = gray_on_grey(rgba)
        mask = (rgba[..., 3] > SOLID).astype(np.uint8) * 255
        m, inliers = self.sift_estimate(g, mask)
        if m is not None and inliers >= MIN_INLIERS and SCALE_RANGE[0] < scale_of(m) < SCALE_RANGE[1]:
            init = "sift"
        else:
            m = self.outline_fit(rgba)  # flat shapes have no features: fit by outline and colour
            init = "bbox"
        warped = self.warp(rgba, m)
        refined = False
        m2 = self.ecc_refine(g, mask, m)
        if m2 is not None:
            warped2 = self.warp(rgba, m2)
            e1, _ = visible_error(warped, self.ref)
            e2, _ = visible_error(warped2, self.ref)
            # keep the refinement only when neither the visible colours nor the outline get
            # worse: a flat shape matches its own colour anywhere, so ECC can stretch it unseen
            colors_ok = np.isnan(e1) or (not np.isnan(e2) and e2 <= e1 + ECC_MAX_COLOR_LOSS)
            if colors_ok and self.outline_error(warped2) <= self.outline_error(warped) + ECC_MAX_OUTLINE_LOSS:
                m, warped, refined = m2, warped2, True
        method = init if init == "bbox" or not refined else "ecc"
        return {"matrix": m, "method": method, "init": init, "refined": refined, "inliers": inliers, "warped": warped}


def matrix_info(m):
    return {
        "matrix": [[float(v) for v in row] for row in m],
        "scale": scale_of(m),
        "dx": float(m[0, 2]),
        "dy": float(m[1, 2]),
    }


def save_rgba(arr, out):
    from PIL import Image

    save_atomic(Image.fromarray(arr, "RGBA"), out)


def load_ref(req, default_color):
    """(reference RGBA, key colour used). refKeyed may be a path to its keyed version or a boolean.

    The reference's own key colour is refKeyColor, else detected from its border, else the
    layers' keyColor (the approved image may use another screen colour than the layers).
    """
    ref_path = need(req, "ref")
    ref_color = check_color(req.get("refKeyColor"), "refKeyColor")
    fallback = default_color or "green"
    rk = req.get("refKeyed")
    if isinstance(rk, str) and rk:
        return load_rgba(rk, ref_color, keyed=True)
    return load_rgba(ref_path, ref_color, keyed=rk if isinstance(rk, bool) else None, fallback=fallback)


# ---------------------------------------------------------------------------------------------
# commands

def cmd_align(req):
    layer_path = need(req, "layer")
    color = check_color(req.get("keyColor"))
    ref, ref_color = load_ref(req, color)
    layer, layer_color = load_rgba(layer_path, color, keyed=req.get("keyed"))
    al = Aligner(ref)
    res = al.align(layer)
    err, n = visible_error(res["warped"], ref)
    out = req.get("out")
    if out:
        save_rgba(res["warped"], out)
    result = {
        "method": res["method"],
        "init": res["init"],
        "refined": res["refined"],
        "inliers": res["inliers"],
        "error": err,
        "visiblePixels": n,
        "width": al.W,
        "height": al.H,
        "keyColor": layer_color,
        "refKeyColor": ref_color,
        "out": out or None,
    }
    result.update(matrix_info(res["matrix"]))
    return result


def straight_over(comp, lay):
    """Straight-alpha 'over' of a uint8 RGBA layer onto a float RGBA (alpha 0..1) composite."""
    import numpy as np

    a = lay[..., 3:4].astype(np.float32) / 255
    ca = comp[..., 3:4]
    out_a = a + ca * (1 - a)
    comp[..., :3] = np.where(out_a > 0, (lay[..., :3] * a + comp[..., :3] * ca * (1 - a)) / np.maximum(out_a, 1e-6), 0)
    comp[..., 3:4] = out_a


def set_name(layer, name):
    """Sets a layer name through psd-tools' setter, which stores non-MacRoman names (Turkish
    letters...) in the Unicode name block. Passing them to frompil/Group.new fails on save."""
    layer.name = str(name)[:255] or "Layer"
    return layer


def save_psd_atomic(psd, out):
    import tempfile

    ensure_parent(out)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".psd", dir=os.path.dirname(os.path.abspath(out)))
    os.close(fd)
    try:
        psd.save(tmp)
        os.replace(tmp, out)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def cmd_psd(req):
    import numpy as np
    from PIL import Image
    from psd_tools import PSDImage
    from psd_tools.api.layers import Group, PixelLayer

    out = need(req, "out")
    specs = req.get("layers")
    if not isinstance(specs, list) or not specs:
        raise UserError("psd needs a non-empty 'layers' list")
    default_color = check_color(req.get("keyColor"))
    do_align = req.get("align", True) is not False
    ref, ref_color = load_ref(req, default_color)
    H, W = ref.shape[:2]
    al = Aligner(ref)
    aligned_dir = req.get("alignedDir")

    items = []
    for i, spec in enumerate(specs):
        if isinstance(spec, str):
            spec = {"path": spec}
        if not isinstance(spec, dict):
            raise UserError(f"layer {i + 1} must be an object with a 'path'")
        path = spec.get("path")
        if not path:
            raise UserError(f"layer {i + 1} has no 'path'")
        name = str(spec.get("name") or os.path.splitext(os.path.basename(path))[0])
        group = spec.get("group") or None
        color = check_color(spec.get("keyColor") or default_color)
        rgba, used_color = load_rgba(path, color, keyed=spec.get("keyed"))
        if do_align:
            try:
                res = al.align(rgba)
            except UserError as e:
                raise UserError(f"layer '{name}': {e}") from None
        else:
            m = np.float32([[1, 0, 0], [0, 1, 0]])
            res = {"matrix": m, "method": "none", "init": "none", "refined": False, "inliers": 0, "warped": al.warp(rgba, m)}
        items.append({"name": name, "group": group, "path": path, "res": res, "keyColor": used_color})

    # error per layer, counting only pixels not covered by the layers stacked above it
    report = []
    for i, it in enumerate(items):
        above = np.zeros((H, W), np.uint8)
        for up in items[i + 1:]:
            above = np.maximum(above, up["res"]["warped"][..., 3])
        err, n = visible_error(it["res"]["warped"], ref, above)
        entry = {
            "name": it["name"],
            "group": it["group"],
            "path": it["path"],
            "method": it["res"]["method"],
            "init": it["res"]["init"],
            "refined": it["res"]["refined"],
            "inliers": it["res"]["inliers"],
            "error": err,
            "visiblePixels": n,
            "keyColor": it["keyColor"],
        }
        entry.update(matrix_info(it["res"]["matrix"]))
        report.append(entry)

    psd = PSDImage.new("RGBA", (W, H))
    ref_layer = PixelLayer.frompil(Image.fromarray(ref, "RGBA"), psd, "reference")
    set_name(ref_layer, req.get("referenceName") or "reference")
    ref_layer.visible = False  # bottom-most, hidden: the approved image to compare against
    groups = {}
    comp = np.zeros((H, W, 4), np.float32)
    for idx, (it, entry) in enumerate(zip(items, report)):
        lay = it["res"]["warped"]
        parent = psd
        if it["group"]:
            if it["group"] not in groups:
                groups[it["group"]] = set_name(Group.new(psd, "Group"), it["group"])
            parent = groups[it["group"]]
        img = Image.fromarray(lay, "RGBA")
        bb = img.getbbox()
        entry["bbox"] = list(bb) if bb else None
        entry["empty"] = bb is None
        if bb:
            set_name(PixelLayer.frompil(img.crop(bb), parent, "Layer", top=bb[1], left=bb[0]), it["name"])
        straight_over(comp, lay)
        if aligned_dir:
            entry["aligned"] = os.path.join(aligned_dir, "%02d.png" % (idx + 1))
            save_rgba(lay, entry["aligned"])
    save_psd_atomic(psd, out)

    result = {"out": out, "width": W, "height": H, "layers": report, "groups": list(groups), "refKeyColor": ref_color}
    composite = req.get("composite")
    if composite:
        comp[..., 3] *= 255
        save_rgba(comp.clip(0, 255).round().astype(np.uint8), composite)
        result["composite"] = composite
    return result


def layer_tree(layers):
    nodes = []
    for layer in layers:
        node = {
            "name": layer.name,
            "kind": "group" if layer.is_group() else ("pixel" if layer.kind == "pixel" else layer.kind),
            "visible": bool(layer.visible),
            "bbox": [int(v) for v in layer.bbox],
        }
        if layer.is_group():
            node["children"] = layer_tree(layer)
        nodes.append(node)
    return nodes


def cmd_inspect(req):
    from psd_tools import PSDImage

    path = need(req, "psd")
    if not os.path.isfile(path):
        raise UserError(f"psd not found: {path}")
    psd = PSDImage.open(path)
    tree = layer_tree(psd)
    count = sum(1 for _ in psd.descendants())
    return {"width": int(psd.width), "height": int(psd.height), "tree": tree, "layerCount": count}


COMMANDS = {
    "align": cmd_align,
    "psd": cmd_psd,
    "inspect": cmd_inspect,
}


if __name__ == "__main__":
    sys.exit(run_cli(sys.argv, COMMANDS, "artboard_layers.py"))
