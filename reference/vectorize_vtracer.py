"""Settings that traced the flat logo cleanly (vtracer 0.6+ API). Default 'poster' preset
turned the navy plate grey; 2x upscale + median + hard alpha + these settings fixed it."""
from PIL import Image, ImageFilter
import vtracer, sys
src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert("RGBA")
im = im.resize((im.width * 2, im.height * 2), Image.LANCZOS).filter(ImageFilter.MedianFilter(5))
im.putalpha(im.getchannel("A").point(lambda v: 255 if v > 110 else 0))
im.save(out + ".prep.png")
c = vtracer.Config()
c.mode = "spline"; c.hierarchical = "stacked"; c.color_precision = 8; c.layer_difference = 8
c.filter_speckle = 10; c.corner_threshold = 80; c.length_threshold = 6.0; c.splice_threshold = 60; c.path_precision = 2
c.convert_file(out + ".prep.png", out)
