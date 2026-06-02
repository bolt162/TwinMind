#!/usr/bin/env python3
"""
build-app-icon — regenerate the macOS app icon (`resources/mac/icon.icns`)
from a single full-bleed source image so it follows Apple's icon template.

Why this exists
---------------
The original `icon.icns` was a *full-bleed square*: the artwork filled the
whole canvas, with sharp 90deg corners and no transparent margin. macOS 26
(Tahoe) hides this because it force-masks every app icon into the system
squircle, but pre-Tahoe macOS renders the icns pixels verbatim -> the dock
showed a sharp-cornered square that was slightly larger than its neighbours
(and on machines with a corrupt icon cache, garbage).

Apple's template (Big Sur+ "icon grid"): on a 1024x1024 canvas the icon body
is a rounded rectangle 824x824, centred (100px transparent margin all round),
corner radius ~185px (~22.5% of the body). Transparency outside the body on
*every* representation. This script reproduces that from the existing artwork:

    1. scale the source down to the 824 body,
    2. clip it to an anti-aliased rounded-rect mask (supersampled),
    3. centre it on a transparent 1024 canvas,
    4. emit every iconset size, and
    5. run `iconutil` to assemble `icon.icns`.

Usage:
    python3 scripts/build-app-icon.py [SOURCE_PNG]

SOURCE_PNG defaults to the largest representation extracted from the current
`resources/mac/icon.icns`. Re-run whenever the brand artwork changes.
"""

import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw

# ─── Apple icon-grid metrics (relative to a 1024 canvas) ────────────────────
CANVAS = 1024
BODY = 824                       # rounded-rect body size, centred
RADIUS = round(BODY * 0.2250)    # ~185px — Big Sur app-icon corner radius
MARGIN = (CANVAS - BODY) // 2    # 100px transparent margin on every side
SS = 4                           # supersample factor for a smooth mask edge

# iconset members: (filename, pixel size)
ICONSET = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_ICNS = os.path.join(REPO, "resources", "mac", "icon.icns")


def rounded_mask(size: int, radius: int) -> Image.Image:
    """Anti-aliased rounded-rectangle alpha mask, supersampled then downscaled."""
    big = Image.new("L", (size * SS, size * SS), 0)
    draw = ImageDraw.Draw(big)
    draw.rounded_rectangle(
        [0, 0, size * SS - 1, size * SS - 1],
        radius=radius * SS,
        fill=255,
    )
    return big.resize((size, size), Image.LANCZOS)


def build_master(src_path: str) -> Image.Image:
    """Produce the conformant 1024 master: padded, rounded, with alpha."""
    src = Image.open(src_path).convert("RGBA")
    body = src.resize((BODY, BODY), Image.LANCZOS)
    body.putalpha(rounded_mask(BODY, RADIUS))

    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.paste(body, (MARGIN, MARGIN), body)
    return canvas


def main() -> int:
    if len(sys.argv) > 1:
        src_path = sys.argv[1]
    else:
        # default: pull the largest rep out of the current icns
        src_path = os.path.join(tempfile.gettempdir(), "tm_icon_master_src.png")
        subprocess.run(
            ["sips", "-s", "format", "png", OUT_ICNS, "--out", src_path],
            check=True,
            stdout=subprocess.DEVNULL,
        )

    master = build_master(src_path)

    workdir = tempfile.mkdtemp(prefix="tm_appicon_")
    iconset = os.path.join(workdir, "icon.iconset")
    os.makedirs(iconset)
    for name, size in ICONSET:
        master.resize((size, size), Image.LANCZOS).save(os.path.join(iconset, name))

    if os.path.exists(OUT_ICNS):
        shutil.copy2(OUT_ICNS, OUT_ICNS + ".bak")
        print(f"backed up old icon -> {OUT_ICNS}.bak")

    subprocess.run(
        ["iconutil", "-c", "icns", iconset, "-o", OUT_ICNS],
        check=True,
    )
    print(f"wrote {OUT_ICNS}")
    shutil.rmtree(workdir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
