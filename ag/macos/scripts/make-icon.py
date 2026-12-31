#!/usr/bin/env python3
"""The Mac app's icon: ag's mark (two jacks and the cable between them, as on Android) on a rounded square in macOS's
shape, at every size the asset catalogue wants. Run it again when the mark changes."""
import json, pathlib
from PIL import Image, ImageDraw, ImageFilter

OUT = pathlib.Path(__file__).resolve().parent.parent / "Resources/Assets.xcassets/AppIcon.appiconset"
GROUND, TOP, MARK = (19, 23, 25), (38, 46, 48), (185, 229, 132)
N, BODY, INSET, RADIUS, UP = 1024, 824, 100, 185, 2


def mark(size, unit):
    """The mark drawn `unit` pixels to each of Android's 108ths, centred on (54, 54)."""
    im = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    at = lambda x, y: (size / 2 + (x - 54) * unit, size / 2 + (y - 54) * unit)
    def disc(x, y, r, fill): (cx, cy), r = at(x, y), r * unit; d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=fill)
    p = [(45, 40), (62, 40), (46, 68), (63, 68)]
    for i in range(1201):
        t = i / 1200
        w = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3]
        disc(sum(a * q[0] for a, q in zip(w, p)), sum(a * q[1] for a, q in zip(w, p)), 2.3, MARK)
    for x, y in ((38, 40), (70, 68)):
        disc(x, y, 9.3, MARK); disc(x, y, 4.7, GROUND); disc(x, y, 2.4, MARK)
    return im


def icon():
    n, body, inset, radius = N * UP, BODY * UP, INSET * UP, RADIUS * UP
    fade = Image.linear_gradient("L").resize((body, body))
    art = Image.composite(Image.new("RGBA", (body, body), GROUND), Image.new("RGBA", (body, body), TOP), fade)
    art = Image.alpha_composite(art, mark(body, body / 68))
    shape = Image.new("L", (body, body), 0)
    ImageDraw.Draw(shape).rounded_rectangle((0, 0, body - 1, body - 1), radius=radius, fill=255)
    out = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    ImageDraw.Draw(out).rounded_rectangle((inset, inset + 12 * UP, inset + body, inset + body + 12 * UP), radius=radius, fill=(0, 0, 0, 90))
    out = out.filter(ImageFilter.GaussianBlur(18 * UP))
    out.paste(art, (inset, inset), shape)
    return out.resize((N, N), Image.LANCZOS)


base, images = icon(), []
OUT.mkdir(parents=True, exist_ok=True)
for pt in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        name = f"icon_{pt}x{pt}{'@2x' if scale == 2 else ''}.png"
        base.resize((pt * scale,) * 2, Image.LANCZOS).save(OUT / name, optimize=True)
        images.append({"idiom": "mac", "size": f"{pt}x{pt}", "scale": f"{scale}x", "filename": name})
(OUT / "Contents.json").write_text(json.dumps({"images": images, "info": {"author": "xcode", "version": 1}}, indent=2) + "\n")
