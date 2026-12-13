"""Chroma-key a #00FF00 logo to a transparent PNG, crop it, and preview it on the game image.
usage: python key.py in.png out.png [preview_bg.jpg preview.png]"""
import sys
import numpy as np
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
import os
KEY = os.environ.get("KEY", "green")
im = np.asarray(Image.open(src).convert("RGB")).astype(np.float32) / 255
r, g, b = im[..., 0], im[..., 1], im[..., 2]
# greenness: how far green exceeds the larger of red/blue
if KEY == "magenta":
    spill = np.minimum(r, b) - g
    alpha = 1 - np.clip((spill - 0.15) / (0.55 - 0.15), 0, 1)
    cap = np.maximum(g, np.abs(r - b))  # pull r,b down toward neutral on edges
    r2 = np.where(spill > 0, np.minimum(r, g + np.abs(r - b)), r)
    b2 = np.where(spill > 0, np.minimum(b, g + np.abs(r - b)), b)
    rgba = np.dstack([r2, g, b2, alpha])
else:
    spill = g - np.maximum(r, b)
    alpha = 1 - np.clip((spill - 0.15) / (0.55 - 0.15), 0, 1)
    g2 = np.where(spill > 0, np.maximum(r, b), g)
    rgba = np.dstack([r, g2, b, alpha])
out = Image.fromarray((rgba * 255).round().astype(np.uint8), "RGBA")
box = out.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
pad = 24
out = out.crop((max(box[0] - pad, 0), max(box[1] - pad, 0),
                min(box[2] + pad, out.width), min(box[3] + pad, out.height)))
out.save(dst)
print(dst, out.size)

if len(sys.argv) > 4:
    bg = Image.open(sys.argv[3]).convert("RGBA")
    w = int(bg.width * 0.62)
    logo = out.resize((w, int(out.height * w / out.width)), Image.LANCZOS)
    bg.alpha_composite(logo, ((bg.width - w) // 2, int(bg.height * 0.08)))
    bg.convert("RGB").save(sys.argv[4], quality=92)
    print(sys.argv[4])
