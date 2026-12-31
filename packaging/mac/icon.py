# packaging/mac/comms.icns from a 1024 px picture of ui/icon.svg: the comms mark on a dark tile, as pictures in the Dock are.   python icon.py <icon.png>
import sys
from PIL import Image, ImageDraw
k = 4; m = Image.new("L", (1024 * k, 1024 * k)); ImageDraw.Draw(m).rounded_rectangle((100 * k, 100 * k, 924 * k, 924 * k), 186 * k, fill=255); m = m.resize((1024, 1024), Image.LANCZOS)
g = Image.linear_gradient("L").resize((1024, 1024)); t = Image.composite(Image.new("RGB", (1024, 1024), "#0c141d"), Image.new("RGB", (1024, 1024), "#1f3140"), g).convert("RGBA"); t.putalpha(m)
b = Image.open(sys.argv[1]).convert("RGBA").resize((640, 640), Image.LANCZOS); t.alpha_composite(b, (192, 200)); t.save("packaging/mac/comms.icns"); t.save(sys.argv[1] + ".tile.png")
