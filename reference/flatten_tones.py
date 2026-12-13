"""Clean each aligned element into truly flat colours and split it into one layer per tone.
Why: AI output has invisible noise inside every 'flat' face, which breaks Magic Wand / Quick
Selection and scatters tones. Steps per element, at 2x: mean-shift smoothing -> k-means palette
in Lab -> merge near-duplicate tones -> majority filter + small-speck cleanup -> every pixel takes
its tone's exact colour (outer alpha kept soft). Result: each face is one exact colour."""
import os
import numpy as np, cv2
from PIL import Image
from scipy import ndimage
from psd_tools import PSDImage
from psd_tools.api.layers import PixelLayer, Group

os.chdir(os.path.dirname(os.path.abspath(__file__)))
ELEMENTS = [("al_1_sehir.png", "Sehir ve santiye"), ("al_2_vinc.png", "Vinc"), ("al_3_modul.png", "Asili modul"),
            ("al_4_ana_plaka.png", "Ana plaka (bos)"), ("al_5_baslik.png", "CROSSHAVEN"),
            ("al_6_alt_plaka.png", "Alt plaka ve ayaklar"), ("al_7_alt_yazi.png", "A CO-OP CITY BUILDER")]
SCALE, K, MERGE_DE, SPECK = 2, 16, 9.0, 60


def lab_of(rgb_u8):  # true CIELAB (L 0-100)
    return cv2.cvtColor(rgb_u8.astype(np.float32) / 255, cv2.COLOR_RGB2LAB)


def flatten(rgba):
    alpha = rgba[..., 3]
    solid = alpha > 160
    rgb = cv2.pyrMeanShiftFiltering(np.ascontiguousarray(rgba[..., :3]), sp=5, sr=18)
    lab = lab_of(rgb).reshape(-1, 3)
    data = lab[solid.reshape(-1)]
    sample = data[np.random.default_rng(0).choice(len(data), min(len(data), 80000), replace=False)]
    crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_MAX_ITER, 60, 0.2)
    _, _, centers = cv2.kmeans(sample, K, None, crit, 4, cv2.KMEANS_PP_CENTERS)
    # merge tones closer than MERGE_DE (weighted by how many pixels each holds)
    cnt = np.bincount(np.linalg.norm(sample[:, None] - centers[None], axis=2).argmin(1), minlength=K).astype(float)
    centers = [c for c in centers]; cnt = list(cnt)
    while True:
        best = None
        for i in range(len(centers)):
            for j in range(i + 1, len(centers)):
                d = np.linalg.norm(centers[i] - centers[j])
                if d < MERGE_DE and (best is None or d < best[0]):
                    best = (d, i, j)
        if not best:
            break
        _, i, j = best
        w = cnt[i] + cnt[j]
        centers[i] = (centers[i] * cnt[i] + centers[j] * cnt[j]) / max(w, 1); cnt[i] = w
        del centers[j], cnt[j]
    centers = np.array(centers, np.float32)
    vis = alpha > 0
    lbl = np.full(alpha.shape, -1, np.int32)
    lbl[vis] = np.linalg.norm(lab[vis.reshape(-1)][:, None] - centers[None], axis=2).argmin(1)
    # majority filter: each pixel takes the most common tone in its 5x5 neighbourhood
    onehot = np.stack([(lbl == k).astype(np.float32) for k in range(len(centers))], -1)
    votes = np.stack([cv2.blur(onehot[..., k], (5, 5)) for k in range(len(centers))], -1)
    lbl[vis] = votes[vis].argmax(-1)
    # tiny islands join the tone that surrounds them
    for k in range(len(centers)):
        comp, n = ndimage.label(lbl == k)
        if n == 0:
            continue
        sizes = ndimage.sum(np.ones_like(comp), comp, range(1, n + 1))
        for ci in np.where(sizes < SPECK)[0] + 1:
            m = comp == ci
            ring = ndimage.binary_dilation(m, iterations=2) & ~m & vis
            if ring.any():
                lbl[m] = np.bincount(lbl[ring][lbl[ring] >= 0], minlength=len(centers)).argmax()
    # palette colours back to RGB
    pal = cv2.cvtColor(centers.reshape(1, -1, 3), cv2.COLOR_LAB2RGB).reshape(-1, 3)
    pal = (pal.clip(0, 1) * 255).round().astype(np.uint8)
    return lbl, pal, centers


first = Image.open(ELEMENTS[0][0])
W, H = first.width * SCALE, first.height * SCALE
psd = PSDImage.new("RGBA", (W, H))
report = []
flat_comp = Image.new("RGBA", (W, H), (0, 0, 0, 0))
for f, gname in ELEMENTS:
    im = Image.open(f).convert("RGBA").resize((W, H), Image.LANCZOS)
    rgba = np.asarray(im).copy()
    lbl, pal, centers = flatten(rgba)
    used = [k for k in np.unique(lbl) if k >= 0]
    order = sorted(used, key=lambda k: centers[k][0])  # dark -> light
    g = Group.new(psd, gname, open_folder=False)
    whole = np.zeros_like(rgba)
    for rank, k in enumerate(order):
        m = lbl == k
        out = np.zeros_like(rgba)
        out[m, :3] = pal[k]
        out[m, 3] = rgba[m, 3]
        whole[m] = out[m]
        img = Image.fromarray(out, "RGBA"); bb = img.getbbox()
        if not bb:
            continue
        shade = "koyu" if rank < len(order) / 3 else ("orta" if rank < 2 * len(order) / 3 else "acik")
        g.append(PixelLayer.frompil(img.crop(bb), psd, f"{shade} #{pal[k][0]:02x}{pal[k][1]:02x}{pal[k][2]:02x}",
                                    top=bb[1], left=bb[0]))
    flat_comp.alpha_composite(Image.fromarray(whole, "RGBA"))
    report.append(f"{gname}: {len(order)} ton")
ref = PixelLayer.frompil(Image.open("ref_alpha.png").convert("RGBA").resize((W, H), Image.LANCZOS), psd, "Referans (tek parca)")
psd.append(ref); ref.visible = False
psd.save("Crosshaven_logo_tonlar.psd")
flat_comp.save("flat_composite.png")
print(W, H); print("\n".join(report))
