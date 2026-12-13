"""Artboard "Flatten tones": clean the invisible colour noise out of AI art and split each element
into one layer per flat tone. Same CLI and JSON style as artboard_img.py, called through lib/py.js.

usage: python artboard_flatten.py <command> [json-request]

Commands:
  flatten  {in, out, k?, merge?, scale?, speck?, sp?, sr?, keyColor?}
           -> {out, width, height, colors, tones:[{hex, rgb, L, pixels, shade, name}]}
  psd      {layers:[{path, name, group?, keyColor?}], out, reference?, referenceName?,
            composite?, k?, merge?, scale?, speck?, sp?, sr?}
           -> {out, width, height, colors, composite?, layers:[{name, group, colors, tones:[...]}]}

Why: an AI image looks flat but every face holds slight noise (the hand-run logo had 122,221
distinct colours), so Magic Wand / Quick Selection cannot pick a face. Ported from
reference/flatten_tones.py; per element, at `scale`x:
  1. mean-shift smoothing (sp, sr)
  2. k-means (K) in true CIELAB on solid pixels (alpha > 160)
  3. merge tones closer than `merge` dE (weighted by pixel count)
  4. every visible pixel takes its nearest tone
  5. 5x5 majority vote
  6. islands under `speck` px fold into the tone around them
  7. every pixel gets its tone's exact RGB; the original (soft) alpha is kept
Skipping 1, 5 or 6 gives speckled, useless tone layers (learned the hard way).

Differences from the reference, for speed and memory at 3072x2048 x2: the work is done on the
crop around the element only; transparent pixels take the nearest visible colour before the
mean shift (so the empty background does not bleed into dark edges); nearest-tone and vote use
one running minimum / maximum instead of N x K arrays; the island step is vectorised (one label
pass per tone, nearest surviving pixel via a distance transform, majority per island).

Progress goes to stderr as lines '@progress {"done": n, "total": m, "text": "..."}' (lib/py.js
passes them to onProgress and leaves them out of error messages).
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from artboard_img import UserError, key_array, need, open_image, run_cli, save_atomic  # noqa: E402

DEFAULTS = {"k": 16, "merge": 9.0, "scale": 2, "speck": 60, "sp": 5, "sr": 18}
LIMITS = {"k": (2, 32), "merge": (0.0, 50.0), "scale": (1, 4), "speck": (0, 100000), "sp": (1, 40), "sr": (1, 80)}
SOLID = 160  # alpha above this feeds the palette (k-means)
SAMPLE = 80000  # k-means sample size
VOTE = 5  # majority window
RING = 2  # an island folds only when visible pixels of other tones lie within this many px
MARGIN = 8  # px kept around the element's crop
MAX_PIXELS = 80_000_000  # canvas (after scaling) larger than this is refused
STEPS = 6  # progress steps per element


def progress(done, total, text):
    sys.stderr.write("@progress " + json.dumps({"done": done, "total": total, "text": text}) + "\n")
    sys.stderr.flush()


def params(req):
    p = {}
    for key, default in DEFAULTS.items():
        v = req.get(key)
        if v is None or v == "":
            v = default
        try:
            v = float(v)
        except (TypeError, ValueError):
            raise UserError(f"'{key}' must be a number") from None
        lo, hi = LIMITS[key]
        if not lo <= v <= hi:
            raise UserError(f"'{key}' must be between {lo} and {hi}")
        p[key] = v if key == "merge" else int(round(v))
    return p


def load_rgba(path, key_color=None):
    """RGBA uint8 array; opaque images are chroma-keyed when a keyColor is given."""
    import numpy as np

    im = open_image(path)
    has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
    rgba = np.asarray(im.convert("RGBA")).copy()
    if key_color in ("green", "magenta") and (not has_alpha or rgba[..., 3].min() == 255):
        keyed = key_array(rgba[..., :3].astype(np.float32) / 255, key_color)
        rgba = (keyed.clip(0, 1) * 255).round().astype(np.uint8)
    return rgba


def upscale(rgba, size):
    import numpy as np
    from PIL import Image

    if (rgba.shape[1], rgba.shape[0]) == size:
        return rgba
    return np.asarray(Image.fromarray(rgba, "RGBA").resize(size, Image.LANCZOS)).copy()


def lab_of(rgb_u8):
    """True CIELAB (L 0..100) of an RGB uint8 array."""
    import cv2
    import numpy as np

    return cv2.cvtColor(rgb_u8.astype(np.float32) / 255, cv2.COLOR_RGB2LAB)


def merge_tones(centers, counts, merge):
    """Merges the closest pair of tones while it is closer than `merge` dE (count-weighted)."""
    import numpy as np

    centers = [c.astype(np.float64) for c in centers]
    counts = [float(c) for c in counts]
    while len(centers) > 1:
        arr = np.array(centers)
        d = np.linalg.norm(arr[:, None] - arr[None], axis=2)
        d[np.tril_indices(len(centers))] = np.inf
        i, j = np.unravel_index(np.argmin(d), d.shape)
        if d[i, j] >= merge:
            break
        w = counts[i] + counts[j]
        centers[i] = (centers[i] * counts[i] + centers[j] * counts[j]) / max(w, 1.0)
        counts[i] = w
        del centers[j], counts[j]
    return np.array(centers, np.float32)


def nearest(lab, centers):
    """Index of the nearest centre for each row of `lab` (running minimum, no N x K array)."""
    import numpy as np

    best = np.full(len(lab), np.inf, np.float32)
    idx = np.zeros(len(lab), np.int32)
    for k, c in enumerate(centers):
        d = ((lab - c) ** 2).sum(1)
        hit = d < best
        best[hit] = d[hit]
        idx[hit] = k
    return idx


def fold_islands(lbl, vis, n, speck):
    """Connected areas of one tone smaller than `speck` px take the tone around them."""
    import numpy as np
    from scipy import ndimage

    if speck <= 0 or n < 2:
        return lbl
    comp = np.zeros(lbl.shape, np.int32)
    offset = 0
    for k in range(n):
        c, cnt = ndimage.label(lbl == k)
        if cnt:
            comp[c > 0] = c[c > 0] + offset
            offset += cnt
    if not offset:
        return lbl
    sizes = np.bincount(comp.ravel(), minlength=offset + 1)
    small = sizes < speck
    small[0] = False
    hole = small[comp]
    if not hole.any():
        return lbl
    source = vis & ~hole
    if not source.any():
        return lbl
    dist, (iy, ix) = ndimage.distance_transform_edt(~source, return_indices=True)
    fill = lbl[iy, ix]
    ids = comp[hole]
    # an island folds only when it touches surviving pixels within RING px (else it is kept)
    near = np.full(offset + 1, np.inf)
    np.minimum.at(near, ids, dist[hole])
    # majority of the nearest surviving tone over each island's pixels
    votes = np.zeros((offset + 1, n), np.int64)
    np.add.at(votes, (ids, fill[hole]), 1)
    target = votes.argmax(1)
    fold = (near <= RING + 1) & small
    out = lbl.copy()
    sel = hole & fold[comp]
    out[sel] = target[comp[sel]]
    return out


def flatten_rgba(rgba, p, report=None):
    """Flattens one RGBA element (uint8). Returns (flat RGBA, tones sorted dark -> light)."""
    import cv2
    import numpy as np
    from scipy import ndimage

    step = report or (lambda text: None)
    H, W = rgba.shape[:2]
    alpha = rgba[..., 3]
    vis_full = alpha > 0
    out = np.zeros_like(rgba)
    if not vis_full.any():
        for _ in range(STEPS):
            step("empty")
        return out, []
    ys, xs = np.where(vis_full)
    y0, y1 = max(0, ys.min() - MARGIN), min(H, ys.max() + 1 + MARGIN)
    x0, x1 = max(0, xs.min() - MARGIN), min(W, xs.max() + 1 + MARGIN)
    crop = rgba[y0:y1, x0:x1]
    a = crop[..., 3]
    vis = a > 0
    solid = a > SOLID
    if solid.sum() < 16:
        solid = vis

    # 1. mean shift; the transparent background first takes the nearest visible colour
    rgb = np.ascontiguousarray(crop[..., :3])
    if not vis.all():
        _, (iy, ix) = ndimage.distance_transform_edt(~vis, return_indices=True)
        rgb = np.ascontiguousarray(rgb[iy, ix])
    rgb = cv2.pyrMeanShiftFiltering(rgb, sp=p["sp"], sr=p["sr"])
    step("smoothed")

    # 2. k-means palette in Lab on solid pixels
    lab = lab_of(rgb).reshape(-1, 3)
    data = lab[solid.reshape(-1)]
    rng = np.random.default_rng(0)
    sample = data[rng.choice(len(data), min(len(data), SAMPLE), replace=False)] if len(data) > SAMPLE else data
    k = max(1, min(p["k"], len(np.unique(sample.round(1), axis=0))))
    if k > 1:
        crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_MAX_ITER, 60, 0.2)
        cv2.setRNGSeed(0)
        _, _, centers = cv2.kmeans(np.ascontiguousarray(sample, np.float32), k, None, crit, 4, cv2.KMEANS_PP_CENTERS)
    else:
        centers = sample[:1].astype(np.float32)
    step("palette")

    # 3. merge near-duplicate tones, weighted by how many sample pixels each holds
    counts = np.bincount(nearest(sample, centers), minlength=len(centers))
    keep = counts > 0
    centers = merge_tones(centers[keep], counts[keep], p["merge"])
    n = len(centers)

    # 4. nearest tone for every visible pixel
    flat_vis = vis.reshape(-1)
    lbl = np.full(vis.shape, -1, np.int32)
    lbl[vis] = nearest(lab[flat_vis], centers)
    step("assigned")

    # 5. majority vote in a VOTE x VOTE window (running maximum, one tone at a time)
    if n > 1:
        best = np.full(vis.shape, -1.0, np.float32)
        win = np.zeros(vis.shape, np.int32)
        for t in range(n):
            score = cv2.blur((lbl == t).astype(np.float32), (VOTE, VOTE))
            hit = score > best
            best[hit] = score[hit]
            win[hit] = t
        lbl[vis] = win[vis]
    step("voted")

    # 6. small islands join the tone around them
    lbl = fold_islands(lbl, vis, n, p["speck"])
    step("cleaned")

    # 7. exact tone colours; tones that end up with the same RGB become one tone
    pal = cv2.cvtColor(centers.reshape(1, -1, 3), cv2.COLOR_LAB2RGB).reshape(-1, 3)
    pal = (pal.clip(0, 1) * 255).round().astype(np.uint8)
    uniq, remap = np.unique(pal, axis=0, return_inverse=True)
    remap = remap.reshape(-1)
    lbl2 = np.where(lbl >= 0, remap[np.maximum(lbl, 0)], -1)
    counts = np.bincount(lbl2[lbl2 >= 0], minlength=len(uniq))
    used = [t for t in range(len(uniq)) if counts[t] > 0]
    L = {t: float(lab_of(uniq[t].reshape(1, 1, 3))[0, 0, 0]) for t in used}
    order = sorted(used, key=lambda t: (L[t], tuple(uniq[t])))
    tones = []
    flat = np.zeros_like(crop)
    for rank, t in enumerate(order):
        m = lbl2 == t
        flat[m, :3] = uniq[t]
        flat[m, 3] = a[m]
        shade = "dark" if rank < len(order) / 3 else ("mid" if rank < 2 * len(order) / 3 else "light")
        hexs = "#%02x%02x%02x" % tuple(int(v) for v in uniq[t])
        tones.append({
            "hex": hexs,
            "rgb": [int(v) for v in uniq[t]],
            "L": round(L[t], 2),
            "pixels": int(counts[t]),
            "shade": shade,
            "name": f"{shade} {hexs}",
            "_mask": (m, y0, x0),
        })
    out[y0:y1, x0:x1] = flat
    step("flat")
    return out, tones


def public(tones):
    return [{k: v for k, v in t.items() if not k.startswith("_")} for t in tones]


def count_colors(rgba):
    import numpy as np

    vis = rgba[..., 3] > 0
    if not vis.any():
        return 0
    rgb = rgba[..., :3][vis].astype(np.uint32)
    return int(len(np.unique((rgb[:, 0] << 16) | (rgb[:, 1] << 8) | rgb[:, 2])))


def canvas_size(w, h, scale):
    if w * h * scale * scale > MAX_PIXELS:
        raise UserError(f"{w}x{h} at x{scale} is too big; use a smaller scale")
    return (w * scale, h * scale)


# ---------------------------------------------------------------------------------------------
# commands

def cmd_flatten(req):
    from PIL import Image

    src = need(req, "in")
    out = need(req, "out")
    p = params(req)
    rgba = load_rgba(src, req.get("keyColor"))
    H, W = rgba.shape[:2]
    size = canvas_size(W, H, p["scale"])
    rgba = upscale(rgba, size)
    total = STEPS + 1
    state = {"done": 0}

    def report(text):
        state["done"] += 1
        progress(state["done"], total, text)

    flat, tones = flatten_rgba(rgba, p, report)
    save_atomic(Image.fromarray(flat, "RGBA"), out)
    progress(total, total, "saved")
    return {"out": out, "width": size[0], "height": size[1], "colors": count_colors(flat), "tones": public(tones), "params": p}


def straight_over(comp, lay):
    """Straight-alpha 'over' of a uint8 RGBA layer onto a float RGBA (alpha 0..1) composite."""
    import numpy as np

    a = lay[..., 3:4].astype(np.float32) / 255
    ca = comp[..., 3:4]
    out_a = a + ca * (1 - a)
    comp[..., :3] = np.where(out_a > 0, (lay[..., :3] * a + comp[..., :3] * ca * (1 - a)) / np.maximum(out_a, 1e-6), 0)
    comp[..., 3:4] = out_a


def cmd_psd(req):
    import numpy as np
    from PIL import Image
    from psd_tools import PSDImage
    from psd_tools.api.layers import Group, PixelLayer

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from artboard_layers import save_psd_atomic, save_rgba, set_name

    out = need(req, "out")
    specs = req.get("layers")
    if not isinstance(specs, list) or not specs:
        raise UserError("psd needs a non-empty 'layers' list")
    p = params(req)
    items = []
    for i, spec in enumerate(specs):
        if isinstance(spec, str):
            spec = {"path": spec}
        if not isinstance(spec, dict) or not spec.get("path"):
            raise UserError(f"layer {i + 1} has no 'path'")
        if not os.path.isfile(spec["path"]):
            raise UserError(f"layer {i + 1}: file not found: {spec['path']}")
        name = str(spec.get("name") or os.path.splitext(os.path.basename(spec["path"]))[0])
        items.append({"path": spec["path"], "name": name, "group": spec.get("group") or None, "keyColor": spec.get("keyColor")})

    first = open_image(items[0]["path"])
    size = canvas_size(first.width, first.height, p["scale"])
    W, H = size
    total = STEPS * len(items) + 1
    state = {"done": 0}

    psd = PSDImage.new("RGBA", (W, H))
    ref_path = req.get("reference")
    if ref_path:
        ref = upscale(load_rgba(ref_path, req.get("referenceKeyColor")), size)
        ref_layer = set_name(PixelLayer.frompil(Image.fromarray(ref, "RGBA"), psd, "reference"), req.get("referenceName") or "reference")
        ref_layer.visible = False  # bottom-most, hidden: the image to compare against
    outer = {}
    comp = np.zeros((H, W, 4), np.float32)
    report = []
    for idx, it in enumerate(items):
        label = f"{it['name']} ({idx + 1}/{len(items)})"

        def step(text, label=label):
            state["done"] += 1
            progress(state["done"], total, f"{label}: {text}")

        rgba = upscale(load_rgba(it["path"], it["keyColor"]), size)
        flat, tones = flatten_rgba(rgba, p, step)
        parent = psd
        if it["group"]:
            if it["group"] not in outer:
                outer[it["group"]] = set_name(Group.new(psd, "Group", open_folder=False), it["group"])
            parent = outer[it["group"]]
        g = set_name(Group.new(parent, "Group", open_folder=False), it["name"])
        for t in tones:
            m, ty, tx = t["_mask"]
            ys, xs = np.where(m)
            if not len(ys):
                continue
            by0, by1, bx0, bx1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
            tile = np.zeros((by1 - by0, bx1 - bx0, 4), np.uint8)
            sub = m[by0:by1, bx0:bx1]
            tile[sub, :3] = t["rgb"]
            tile[sub, 3] = flat[ty + by0:ty + by1, tx + bx0:tx + bx1, 3][sub]
            set_name(PixelLayer.frompil(Image.fromarray(tile, "RGBA"), g, "Layer", top=int(ty + by0), left=int(tx + bx0)), t["name"])
        straight_over(comp, flat)
        entry = {"name": it["name"], "group": it["group"], "colors": len(tones), "tones": public(tones)}
        if req.get("flatDir"):
            entry["flat"] = os.path.join(req["flatDir"], "%02d.png" % (idx + 1))
            save_rgba(flat, entry["flat"])
        report.append(entry)
    save_psd_atomic(psd, out)
    result = {"out": out, "width": W, "height": H, "layers": report, "params": p}
    composite = req.get("composite")
    if composite:
        comp[..., 3] *= 255
        arr = comp.clip(0, 255).round().astype(np.uint8)
        save_rgba(arr, composite)
        result["composite"] = composite
        result["colors"] = count_colors(arr)
    progress(total, total, "saved")
    return result


COMMANDS = {"flatten": cmd_flatten, "psd": cmd_psd}


if __name__ == "__main__":
    sys.exit(run_cli(sys.argv, COMMANDS, "artboard_flatten.py"))
