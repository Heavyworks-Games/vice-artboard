"""Artboard image helpers: one CLI with subcommands, called from Node through lib/py.js.

usage: python artboard_img.py <command> [json-request]
The request is a JSON object, taken from the second argument or, when that is missing or '-',
read from stdin (UTF-8). The result is printed on stdout as one JSON object. On failure a short
message goes to stderr and the exit code is non-zero.

Commands: deps, key, thumb, sheet, vectorize, resize, probe.
Heavy packages are imported inside each command so `deps` works when some are missing.
Logic and numbers are ported from reference/ (the hand-run Crosshaven logo session).
"""
import json
import os
import sys
import tempfile

# import name -> pip name
PACKAGES = [
    ("numpy", "numpy"),
    ("PIL", "Pillow"),
    ("cv2", "opencv-python"),
    ("psd_tools", "psd-tools"),
    ("vtracer", "vtracer"),
    ("scipy", "scipy"),
]

# Chroma key ramp (reference/key_chroma.py): spill below LOW is fully opaque, above HIGH fully clear.
KEY_LOW = 0.15
KEY_HIGH = 0.55
KEY_PAD = 24
KEY_BBOX_ALPHA = 8

# Contact sheet look (reference/contact_sheet.py).
SHEET_BG = (40, 42, 46, 255)
SHEET_CELL = (96, 98, 104, 255)
SHEET_NUMBER = (255, 214, 90, 255)
SHEET_FONT_SIZE = 26

# vtracer settings that traced the flat logo cleanly (reference/vectorize_vtracer.py).
VTRACER_DEFAULTS = {
    "mode": "spline",
    "hierarchical": "stacked",
    "color_precision": 8,
    "layer_difference": 8,
    "filter_speckle": 10,
    "corner_threshold": 80,
    "length_threshold": 6.0,
    "splice_threshold": 60,
    "path_precision": 2,
}
VECTOR_PREP_DEFAULTS = {"upscale": 2, "median": 5, "alphaThreshold": 110}


class UserError(Exception):
    """A bad request: reported as a one-line message without a traceback."""


def need(req, key):
    value = req.get(key)
    if value is None or value == "":
        raise UserError(f"missing '{key}'")
    return value


def ensure_parent(path):
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)


def save_atomic(image, out, **kwargs):
    """Saves a PIL image as PNG next to `out` first, then renames it over `out`."""
    ensure_parent(out)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".png", dir=os.path.dirname(os.path.abspath(out)))
    os.close(fd)
    try:
        image.save(tmp, format="PNG", **kwargs)
        os.replace(tmp, out)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def open_image(path):
    from PIL import Image

    if not os.path.isfile(path):
        raise UserError(f"image not found: {path}")
    im = Image.open(path)
    im.load()
    return im


# ---------------------------------------------------------------------------------------------
# deps

def cmd_deps(req):
    import importlib

    missing = []
    versions = {}
    for mod, pip_name in PACKAGES:
        try:
            m = importlib.import_module(mod)
            versions[pip_name] = getattr(m, "__version__", "")
        except Exception:
            missing.append(pip_name)
    return {
        "ok": not missing,
        "missing": missing,
        "versions": versions,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "executable": sys.executable,
    }


# ---------------------------------------------------------------------------------------------
# key

def key_array(rgb, color):
    """Chroma-keys a float RGB array (0..1). Returns float RGBA (0..1).

    Alpha comes from the spill (how far the key channel(s) exceed the others), and edge pixels
    with spill are despilled toward neutral, exactly as reference/key_chroma.py.
    """
    import numpy as np

    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    if color == "magenta":
        spill = np.minimum(r, b) - g
        alpha = 1 - np.clip((spill - KEY_LOW) / (KEY_HIGH - KEY_LOW), 0, 1)
        r2 = np.where(spill > 0, np.minimum(r, g + np.abs(r - b)), r)
        b2 = np.where(spill > 0, np.minimum(b, g + np.abs(r - b)), b)
        return np.dstack([r2, g, b2, alpha])
    spill = g - np.maximum(r, b)
    alpha = 1 - np.clip((spill - KEY_LOW) / (KEY_HIGH - KEY_LOW), 0, 1)
    g2 = np.where(spill > 0, np.maximum(r, b), g)
    return np.dstack([r, g2, b, alpha])


def cmd_key(req):
    import numpy as np
    from PIL import Image

    src = need(req, "in")
    out = need(req, "out")
    color = req.get("color") or "green"
    if color not in ("green", "magenta"):
        raise UserError(f"bad key color '{color}' (green or magenta)")
    crop = req.get("crop", True) is not False
    pad = int(req.get("pad", KEY_PAD))

    im = open_image(src)
    rgb = np.asarray(im.convert("RGB")).astype(np.float32) / 255
    rgba = key_array(rgb, color)
    keyed = Image.fromarray((rgba * 255).round().astype(np.uint8), "RGBA")
    full_w, full_h = keyed.size

    content = keyed.getchannel("A").point(lambda a: 255 if a > KEY_BBOX_ALPHA else 0).getbbox()
    empty = content is None
    crop_box = [0, 0, full_w, full_h]
    if crop and not empty:
        crop_box = [
            max(content[0] - pad, 0),
            max(content[1] - pad, 0),
            min(content[2] + pad, full_w),
            min(content[3] + pad, full_h),
        ]
        keyed = keyed.crop(tuple(crop_box))
    save_atomic(keyed, out)
    return {
        "out": out,
        "width": keyed.width,
        "height": keyed.height,
        "bbox": list(content) if content else None,
        "crop": crop_box,
        "sourceWidth": full_w,
        "sourceHeight": full_h,
        "empty": empty,
    }


# ---------------------------------------------------------------------------------------------
# thumb / resize

def fit_size(w, h, req):
    """Target size keeping aspect: scale, or fit inside width and/or height."""
    scale = req.get("scale")
    tw, th = req.get("width"), req.get("height")
    if scale is not None:
        s = float(scale)
    elif tw and th:
        s = min(float(tw) / w, float(th) / h)
    elif tw:
        s = float(tw) / w
    elif th:
        s = float(th) / h
    else:
        raise UserError("resize needs width, height or scale")
    if s <= 0:
        raise UserError("resize size must be positive")
    return max(1, round(w * s)), max(1, round(h * s))


def cmd_resize(req):
    from PIL import Image

    src = need(req, "in")
    out = need(req, "out")
    im = open_image(src)
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGBA")
    size = fit_size(im.width, im.height, req)
    res = im.resize(size, Image.LANCZOS)
    save_atomic(res, out)
    return {"out": out, "width": res.width, "height": res.height}


def cmd_thumb(req):
    from PIL import Image

    src = need(req, "in")
    out = need(req, "out")
    size = int(req.get("size", 256))
    if size <= 0:
        raise UserError("thumb size must be positive")
    im = open_image(src).convert("RGBA")
    im.thumbnail((size, size), Image.LANCZOS)  # never upscales; keeps alpha
    save_atomic(im, out)
    return {"out": out, "width": im.width, "height": im.height}


# ---------------------------------------------------------------------------------------------
# sheet

def load_font(size):
    from PIL import ImageFont

    for name in ("C:/Windows/Fonts/segoeuib.ttf", "segoeuib.ttf", "DejaVuSans-Bold.ttf", "Arial Bold.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10.1
        return ImageFont.load_default()


def cmd_sheet(req):
    from PIL import Image, ImageDraw

    items = req.get("items")
    if not isinstance(items, list) or not items:
        raise UserError("sheet needs a non-empty 'items' list")
    out = need(req, "out")
    n = len(items)
    cols = int(req.get("cols") or min(3, n))
    if cols <= 0:
        raise UserError("cols must be positive")
    cell = req.get("cell")
    if cell:
        cw, ch = int(cell[0]), int(cell[1])
    else:
        cw, ch = (620, 300) if cols == 3 else (900, 600)
    if cw < 80 or ch < 90:
        raise UserError("cell is too small (min 80x90)")
    font = load_font(SHEET_FONT_SIZE)

    rows = (n + cols - 1) // cols
    sheet = Image.new("RGBA", (cols * cw, rows * ch), SHEET_BG)
    d = ImageDraw.Draw(sheet)
    missing = []
    for k, item in enumerate(items):
        if isinstance(item, str):
            item = {"path": item}
        label = str(item.get("label") or (k + 1))
        x, y = (k % cols) * cw, (k // cols) * ch
        # mid-grey cells so both light and dark art reads
        d.rectangle([x + 4, y + 4, x + cw - 4, y + ch - 4], fill=SHEET_CELL)
        path = item.get("path") or ""
        try:
            im = open_image(path).convert("RGBA")
            im.thumbnail((cw - 60, ch - 70), Image.LANCZOS)
            sheet.alpha_composite(im, (x + (cw - im.width) // 2, y + 40 + (ch - 70 - im.height) // 2))
        except Exception:
            missing.append(path)
            d.line([x + 30, y + 40, x + cw - 30, y + ch - 30], fill=SHEET_BG, width=3)
            d.line([x + 30, y + ch - 30, x + cw - 30, y + 40], fill=SHEET_BG, width=3)
        d.text((x + 14, y + 10), label, font=font, fill=SHEET_NUMBER)
    rgb = sheet.convert("RGB")
    save_atomic(rgb, out)
    return {"out": out, "width": rgb.width, "height": rgb.height, "cols": cols, "rows": rows,
            "cell": [cw, ch], "missing": missing}


# ---------------------------------------------------------------------------------------------
# vectorize

def cmd_vectorize(req):
    from PIL import Image, ImageFilter
    import vtracer

    src = need(req, "in")
    out = need(req, "out")
    prep = dict(VECTOR_PREP_DEFAULTS)
    settings = dict(VTRACER_DEFAULTS)
    for k, v in req.items():
        if k in prep:
            prep[k] = v
        elif k in settings:
            settings[k] = v

    im = open_image(src).convert("RGBA")
    up = max(1, int(prep["upscale"]))
    if up > 1:
        im = im.resize((im.width * up, im.height * up), Image.LANCZOS)
    median = int(prep["median"])
    if median > 1:
        im = im.filter(ImageFilter.MedianFilter(median if median % 2 else median + 1))
    thr = int(prep["alphaThreshold"])
    im.putalpha(im.getchannel("A").point(lambda v: 255 if v > thr else 0))

    if hasattr(vtracer, "Config"):  # vtracer 1.x
        cfg = vtracer.Config()
        for k, v in settings.items():
            setattr(cfg, k, v)
        svg = cfg.convert_pixels(im.tobytes(), im.width, im.height)
    else:  # vtracer 0.6.x
        fd, tmp = tempfile.mkstemp(suffix=".png")
        os.close(fd)
        fd2, tmp_svg = tempfile.mkstemp(suffix=".svg")
        os.close(fd2)
        try:
            im.save(tmp)
            vtracer.convert_image_to_svg_py(tmp, tmp_svg, colormode="color", **settings)
            with open(tmp_svg, "r", encoding="utf-8") as f:
                svg = f.read()
        finally:
            for p in (tmp, tmp_svg):
                if os.path.exists(p):
                    os.remove(p)

    ensure_parent(out)
    tmp_out = out + ".tmp"
    with open(tmp_out, "w", encoding="utf-8", newline="\n") as f:
        f.write(svg)
    os.replace(tmp_out, out)
    return {"out": out, "bytes": os.path.getsize(out), "paths": svg.count("<path"),
            "width": im.width, "height": im.height, "settings": settings, "prep": prep}


# ---------------------------------------------------------------------------------------------
# probe

def cmd_probe(req):
    src = need(req, "in")
    im = open_image(src)
    mode = im.mode
    rgba = im.convert("RGBA")
    pixels = []
    for pt in req.get("points") or []:
        x, y = int(pt[0]), int(pt[1])
        if not (0 <= x < rgba.width and 0 <= y < rgba.height):
            raise UserError(f"point out of range: {x},{y}")
        pixels.append(list(rgba.getpixel((x, y))))
    return {"width": rgba.width, "height": rgba.height, "mode": mode, "pixels": pixels}


COMMANDS = {
    "deps": cmd_deps,
    "key": cmd_key,
    "thumb": cmd_thumb,
    "sheet": cmd_sheet,
    "vectorize": cmd_vectorize,
    "resize": cmd_resize,
    "probe": cmd_probe,
}


def read_request(argv):
    raw = argv[2] if len(argv) > 2 and argv[2] != "-" else sys.stdin.buffer.read().decode("utf-8")
    raw = raw.strip()
    if not raw:
        return {}
    req = json.loads(raw)
    if not isinstance(req, dict):
        raise UserError("request must be a JSON object")
    return req


def json_safe(value):
    """Replaces NaN/inf floats with None so the output is strict JSON (Node's JSON.parse)."""
    import math

    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    return value


def run_cli(argv, commands, script):
    """Shared CLI entry: dispatches argv[1] to `commands`, prints one JSON result."""
    if len(argv) < 2 or argv[1] not in commands:
        sys.stderr.write("usage: %s <%s> [json]\n" % (script, "|".join(commands)))
        return 2
    try:
        req = read_request(argv)
        result = json_safe(commands[argv[1]](req))
    except UserError as e:
        sys.stderr.write(f"{argv[1]}: {e}\n")
        return 1
    except ImportError as e:
        sys.stderr.write(f"{argv[1]}: missing Python package ({e})\n")
        return 3
    except Exception as e:  # noqa: BLE001 - report anything else as one line, traceback on demand
        if os.environ.get("ARTBOARD_PY_DEBUG"):
            import traceback

            traceback.print_exc()
        sys.stderr.write(f"{argv[1]}: {type(e).__name__}: {e}\n")
        return 1
    sys.stdout.write(json.dumps(result, allow_nan=False) + "\n")
    sys.stdout.flush()
    return 0


def main(argv):
    return run_cli(argv, COMMANDS, "artboard_img.py")


if __name__ == "__main__":
    sys.exit(main(sys.argv))
