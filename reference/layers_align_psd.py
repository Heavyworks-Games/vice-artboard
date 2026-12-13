"""Key each Codex-drawn layer off magenta, align it onto the reference logo with a
similarity transform (SIFT + RANSAC, then ECC refine), and stack them into a PSD.
Prints a per-layer alignment error so bad layers can be redrawn."""
import os, sys
import numpy as np, cv2
from PIL import Image
from psd_tools import PSDImage
from psd_tools.api.layers import PixelLayer, Group

HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(HERE)
LAYERS = [  # bottom to top: (file, group, name)
    ("1_sehir.png", "Ust gorsel", "Sehir ve santiye"),
    ("2_vinc.png", "Ust gorsel", "Vinc"),
    ("3_modul.png", "Ust gorsel", "Asili modul"),
    ("4_ana_plaka.png", "Ana plaka", "Plaka (bos)"),
    ("5_baslik.png", "Ana plaka", "CROSSHAVEN"),
    ("6_alt_plaka.png", "Alt yazi", "Alt plaka ve ayaklar"),
    ("7_alt_yazi.png", "Alt yazi", "A CO-OP CITY BUILDER"),
]


def key_magenta(path):
    im = np.asarray(Image.open(path).convert("RGB")).astype(np.float32) / 255
    r, g, b = im[..., 0], im[..., 1], im[..., 2]
    spill = np.minimum(r, b) - g
    alpha = 1 - np.clip((spill - 0.15) / 0.40, 0, 1)
    r2 = np.where(spill > 0, np.minimum(r, g + np.abs(r - b)), r)
    b2 = np.where(spill > 0, np.minimum(b, g + np.abs(r - b)), b)
    return (np.dstack([r2, g, b2, alpha]) * 255).round().astype(np.uint8)


def gray_on_grey(rgba):
    a = rgba[..., 3:4].astype(np.float32) / 255
    rgb = rgba[..., :3].astype(np.float32) * a + 110 * (1 - a)
    return cv2.cvtColor(rgb.astype(np.uint8), cv2.COLOR_RGB2GRAY)


ref = key_magenta("ref.png")
H, W = ref.shape[:2]
ref_g = gray_on_grey(ref)
sift = cv2.SIFT_create(nfeatures=6000)
kr, dr = sift.detectAndCompute(ref_g, (ref[..., 3] > 128).astype(np.uint8) * 255)
matcher = cv2.BFMatcher(cv2.NORM_L2)


def ref_plate_box():
    """The main plate is the widest element; its top is where the row's left edge jumps outward."""
    op = ref[..., 3] > 128
    left = np.array([np.argmax(r) if r.any() else W for r in op])
    right = np.array([W - 1 - np.argmax(r[::-1]) if r.any() else 0 for r in op])
    ymid = int(np.argmin(left))
    top = ymid
    while top > 0 and left[top - 1] - left[top] < 15:
        top -= 1
    return left[ymid], right[ymid], top


def bbox_init(rgba):
    op = rgba[..., 3] > 128
    ys, xs = np.where(op)
    lx0, lx1, ly0 = xs.min(), xs.max(), ys.min()
    rx0, rx1, ry0 = ref_plate_box()
    s = (rx1 - rx0) / max(1, lx1 - lx0)
    return np.float32([[s, 0, rx0 - s * lx0], [0, s, ry0 - s * ly0]])


def align(rgba):
    g = gray_on_grey(rgba)
    mask = (rgba[..., 3] > 128).astype(np.uint8) * 255
    kl, dl = sift.detectAndCompute(g, mask)
    M = np.array([[1, 0, 0], [0, 1, 0]], np.float32)
    nin = 0
    if dl is not None and len(kl) >= 8:
        good = [m for m, n in matcher.knnMatch(dl, dr, k=2) if m.distance < 0.75 * n.distance]
        if len(good) >= 6:
            src = np.float32([kl[m.queryIdx].pt for m in good])
            dst = np.float32([kr[m.trainIdx].pt for m in good])
            est, inl = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=3.0)
            if est is not None:
                M, nin = est.astype(np.float32), int(inl.sum())
    s_est = float(np.hypot(M[0, 0], M[1, 0]))
    if nin < 15 or not 0.4 < s_est < 2.5:
        M = bbox_init(rgba)  # flat shapes (the empty plate) have no features: fit by outline
    # ECC refine (affine) inside the layer's own footprint
    try:
        warped_mask = cv2.warpAffine(mask, M, (W, H))
        crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 200, 1e-6)
        Minv = cv2.invertAffineTransform(M).astype(np.float32)
        _, Minv = cv2.findTransformECC(g, ref_g, Minv, cv2.MOTION_AFFINE, crit,
                                       cv2.dilate(warped_mask, np.ones((9, 9), np.uint8)), 5)
        M2 = cv2.invertAffineTransform(Minv).astype(np.float32)
        s0, s2 = np.hypot(M[0, 0], M[1, 0]), np.hypot(M2[0, 0], M2[1, 0])
        if abs(s2 / s0 - 1) < 0.05 and abs(M2[0, 2] - M[0, 2]) < 40 and abs(M2[1, 2] - M[1, 2]) < 40:
            M = M2  # keep the ECC refinement only when it stays near the start
    except cv2.error:
        pass
    out = cv2.warpAffine(rgba, M, (W, H), flags=cv2.INTER_CUBIC, borderValue=(0, 0, 0, 0))
    return out, M, nin


def visible_error(layer, ref, above):
    """Mean colour error where this layer should be visible in the reference."""
    vis = (layer[..., 3] > 200) & (ref[..., 3] > 200) & (above < 20)
    if vis.sum() < 50:
        return float("nan"), int(vis.sum())
    d = np.abs(layer[..., :3].astype(int) - ref[..., :3].astype(int)).mean(-1)
    return float(d[vis].mean()), int(vis.sum())


aligned = []
for f, grp, name in LAYERS:
    if not os.path.exists(f):
        print("MISSING", f); continue
    lay, M, nin = align(key_magenta(f))
    sx = float(np.hypot(M[0, 0], M[1, 0]))
    aligned.append((f, grp, name, lay))
    print(f"{f:18s} inliers={nin:4d} scale={sx:.3f} dx={M[0,2]:+.1f} dy={M[1,2]:+.1f}")

# error per layer, counting only pixels not covered by layers stacked above it
for i, (f, grp, name, lay) in enumerate(aligned):
    above = np.zeros((H, W), np.uint8)
    for _, _, _, up in aligned[i + 1:]:
        above = np.maximum(above, up[..., 3])
    err, n = visible_error(lay, ref, above)
    print(f"{f:18s} visible-colour error={err:6.1f}  px={n}")

psd = PSDImage.new("RGBA", (W, H))
groups = {}
comp = np.zeros((H, W, 4), np.float32)
for f, grp, name, lay in aligned:
    if grp not in groups:
        groups[grp] = Group.new(psd, grp)
    img = Image.fromarray(lay, "RGBA")
    bb = img.getbbox()
    if bb:
        groups[grp].append(PixelLayer.frompil(img.crop(bb), psd, name, top=bb[1], left=bb[0]))
    a = lay[..., 3:4].astype(np.float32) / 255           # straight-alpha "over"
    ca = comp[..., 3:4]
    out_a = a + ca * (1 - a)
    comp[..., :3] = np.where(out_a > 0, (lay[..., :3] * a + comp[..., :3] * ca * (1 - a)) / np.maximum(out_a, 1e-6), 0)
    comp[..., 3:4] = out_a
r = PixelLayer.frompil(Image.fromarray(ref, "RGBA"), psd, "Referans (tek parca)")
psd.append(r); r.visible = False
psd.save("Crosshaven_logo_katmanli.psd")
comp[..., 3] *= 255
Image.fromarray(comp.clip(0, 255).round().astype(np.uint8), "RGBA").save("composite.png")
Image.fromarray(ref, "RGBA").save("ref_alpha.png")
for f, grp, name, lay in aligned:
    Image.fromarray(lay, "RGBA").save("al_" + f)
print("saved PSD")
