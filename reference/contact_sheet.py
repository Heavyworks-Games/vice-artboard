"""Numbered contact sheets of reference logos. usage: python refsheet.py rawdir outprefix"""
import sys, glob, os
from PIL import Image, ImageDraw, ImageFont

raw, out = sys.argv[1], sys.argv[2]
fs = sorted(glob.glob(os.path.join(raw, "*.png")))
cols = int(sys.argv[3]) if len(sys.argv) > 3 else 3
cw, ch, per = (620, 300, 18) if cols == 3 else (900, 600, 36)
try:
    font = ImageFont.truetype("C:/Windows/Fonts/segoeuib.ttf", 26)
except OSError:
    font = ImageFont.load_default()
index = []
for s in range(0, len(fs), per):
    chunk = fs[s:s + per]
    rows = (len(chunk) + cols - 1) // cols
    sheet = Image.new("RGBA", (cols * cw, rows * ch), (40, 42, 46, 255))
    d = ImageDraw.Draw(sheet)
    for k, f in enumerate(chunk):
        n = s + k + 1
        x, y = (k % cols) * cw, (k // cols) * ch
        # alternating mid-grey cells so both light and dark logos read
        d.rectangle([x + 4, y + 4, x + cw - 4, y + ch - 4], fill=(96, 98, 104, 255))
        try:
            im = Image.open(f).convert("RGBA")
        except Exception:
            continue
        im.thumbnail((cw - 60, ch - 70), Image.LANCZOS)
        sheet.alpha_composite(im, (x + (cw - im.width) // 2, y + 40 + (ch - 70 - im.height) // 2))
        d.text((x + 14, y + 10), str(n), font=font, fill=(255, 214, 90, 255))
        index.append(f"{n}. {os.path.splitext(os.path.basename(f))[0].replace('_', ' ')}")
    p = f"{out}_{s // per + 1}.png"
    sheet.convert("RGB").save(p)
    print(p)
print("\n".join(index))
