#!/usr/bin/env python3
"""Generate the Phone Studio PWA icons (PNG, stdlib only — no PIL).

The PNGs are rendered from icon.svg itself so every icon matches:
a dark rounded square (#141414) with seven rounded amber (#ffb020)
waveform bars. No emoji, no text. Edges are anti-aliased with an
analytic rounded-rectangle distance field.

Outputs (run from anywhere; files land next to this script):
  icon-180.png  Apple touch icon. Full-bleed, opaque square: iOS
                applies its own corner mask and paints transparent
                pixels black, so this one has no transparency.
  icon-192.png  Manifest icon (purpose "any"), rounded corners.
  icon-512.png  Manifest icon (purpose "any"), rounded corners.
  icon-maskable-512.png
                Manifest icon (purpose "maskable") for Android/Chrome
                installs. Opaque full-bleed background in the icon's
                background colour, with the artwork scaled to 80% about
                the centre so it sits inside the maskable safe zone
                (the central circle of 40% radius) and launcher
                circle/squircle masks never clip it.

Only <rect> elements (optionally inside <g fill=...>) are supported;
anything else in icon.svg makes this script stop with an error rather
than silently draw the wrong icon.
"""
import os
import struct
import sys
import xml.etree.ElementTree as ET
import zlib

SVG_NS = "{http://www.w3.org/2000/svg}"
# Fraction of the canvas the artwork occupies in the maskable icon.
MASKABLE_ART_SCALE = 0.8
# (filename, size, full_bleed, art_scale)
TARGETS = (
    ("icon-180.png", 180, True, 1.0),
    ("icon-192.png", 192, False, 1.0),
    ("icon-512.png", 512, False, 1.0),
    ("icon-maskable-512.png", 512, True, MASKABLE_ART_SCALE),
)


def parse_color(value):
    value = value.strip()
    if not (value.startswith("#") and len(value) == 7):
        raise ValueError(f"unsupported fill {value!r} (use #rrggbb)")
    return tuple(int(value[i:i + 2], 16) for i in (1, 3, 5))


def load_svg(path):
    """Return (view_size, background_rect, [bar_rects]) from icon.svg.

    A rect is (x, y, w, h, rx, (r, g, b)). The first rect is the
    background; every later rect is drawn on top of it.
    """
    root = ET.parse(path).getroot()
    view = root.get("viewBox")
    if view:
        _, _, vw, vh = (float(v) for v in view.split())
    else:
        vw, vh = float(root.get("width")), float(root.get("height"))
    if vw != vh:
        raise ValueError("icon.svg must be square")
    rects = []

    def walk(node, inherited_fill):
        fill = node.get("fill", inherited_fill)
        tag = node.tag.replace(SVG_NS, "")
        if tag == "rect":
            rects.append((
                float(node.get("x", 0)), float(node.get("y", 0)),
                float(node.get("width")), float(node.get("height")),
                float(node.get("rx", node.get("ry", 0))),
                parse_color(fill),
            ))
        elif tag not in ("svg", "g"):
            raise ValueError(f"unsupported SVG element <{tag}>")
        for child in node:
            walk(child, fill)

    walk(root, "#000000")
    if len(rects) < 2:
        raise ValueError("icon.svg needs a background rect plus bars")
    return vw, rects[0], rects[1:]


def rect_distance(px, py, rect):
    """Signed distance (SVG units) from a point to a rounded rect."""
    x, y, w, h, rx, _ = rect
    rx = min(rx, w / 2, h / 2)
    hx, hy = w / 2, h / 2
    qx = abs(px - (x + hx)) - (hx - rx)
    qy = abs(py - (y + hy)) - (hy - rx)
    outside = (max(qx, 0.0) ** 2 + max(qy, 0.0) ** 2) ** 0.5
    return outside + min(max(qx, qy), 0.0) - rx


def coverage(px, py, rect, scale):
    """Fraction (0..1) of the output pixel centred at (px, py) covered."""
    d = rect_distance(px, py, rect) / scale  # in output pixels
    if d <= -0.5:
        return 1.0
    if d >= 0.5:
        return 0.0
    return 0.5 - d


def png_chunk(kind, data):
    chunk = struct.pack(">I", len(data)) + kind + data
    chunk += struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return chunk


def render(size, view, bg, bars, full_bleed, art_scale=1.0):
    """Rasterise the icon. art_scale < 1 shrinks the bars about the
    centre (the background stays full size) for the maskable safe zone."""
    scale = view / size / art_scale  # SVG units per output pixel (bars)
    centre = view / 2
    bg_color = bg[5]
    rows = bytearray()
    for y in range(size):
        rows.append(0)  # filter: none
        sy = centre + ((y + 0.5) * view / size - centre) / art_scale
        for x in range(size):
            sx = centre + ((x + 0.5) * view / size - centre) / art_scale
            alpha = 1.0 if full_bleed else coverage(sx, sy, bg, scale)
            if alpha <= 0.0:
                rows += b"\x00\x00\x00\x00"
                continue
            r, g, b = bg_color
            for bar in bars:
                bx, by, bw, bh = bar[:4]
                if sx < bx - scale or sx > bx + bw + scale:
                    continue
                if sy < by - scale or sy > by + bh + scale:
                    continue
                c = coverage(sx, sy, bar, scale)
                if c > 0.0:
                    br, bgc, bb = bar[5]
                    r = r + (br - r) * c
                    g = g + (bgc - g) * c
                    b = b + (bb - b) * c
            rows += bytes((round(r), round(g), round(b), round(alpha * 255)))
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", zlib.compress(bytes(rows), 9))
        + png_chunk(b"IEND", b"")
    )


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    view, bg, bars = load_svg(os.path.join(here, "icon.svg"))
    for name, size, full_bleed, art_scale in TARGETS:
        png = render(size, view, bg, bars, full_bleed, art_scale)
        path = os.path.join(here, name)
        with open(path, "wb") as f:
            f.write(png)
        print(f"{name}: {size}x{size}, {len(png)} bytes"
              + (" (full-bleed, opaque)" if full_bleed else "")
              + (f" (artwork at {art_scale:.0%}, maskable safe zone)"
                 if art_scale != 1.0 else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
