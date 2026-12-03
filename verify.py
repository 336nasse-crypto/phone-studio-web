#!/usr/bin/env python3
"""Verify the PWA: HTML parses, every id referenced by app.js exists,
every script/style/icon/manifest reference resolves to a real file,
the manifest is valid JSON with relative paths, the service
worker precache list matches real files, and every PNG icon is a
real, intact PNG whose pixel size matches what it is declared as and
is in the precache list. Exit 0 on pass.
"""
import json
import os
import re
import struct
import sys
import zlib
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
failures = []


def check(name, ok, detail=""):
    print(("PASS  " if ok else "FAIL  ") + name + (" — " + detail if detail else ""))
    if not ok:
        failures.append(name)


def png_size(path):
    """Return (width, height) if path is an intact PNG, else raise.

    Walks every chunk (CRC checked), requires IHDR first and IEND
    last, and inflates the IDAT stream — so a text/base64 file, a
    truncated download or an HTML 404 page all fail.
    """
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG (bad signature)")
    pos, kinds, idat, size = 8, [], b"", None
    while pos < len(data):
        if pos + 12 > len(data):
            raise ValueError("truncated chunk")
        length, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        (crc,) = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])
        if len(body) != length or zlib.crc32(kind + body) & 0xFFFFFFFF != crc:
            raise ValueError(f"bad {kind!r} chunk")
        if kind == b"IHDR":
            size = struct.unpack(">II", body[:8])
        elif kind == b"IDAT":
            idat += body
        kinds.append(kind)
        pos += 12 + length
    if not kinds or kinds[0] != b"IHDR" or kinds[-1] != b"IEND" or not idat:
        raise ValueError("missing IHDR/IDAT/IEND")
    zlib.decompress(idat)
    return size


class Checker(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids = set()
        self.scripts = []
        self.links = []
        self.icon_links = []  # (rel, href, sizes, type) for rel*=icon
        self.stack = []
        self.errors = []

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        if "id" in d:
            self.ids.add(d["id"])
        if tag == "script" and "src" in d:
            self.scripts.append(d["src"])
        if tag == "link" and "href" in d:
            self.links.append(d["href"])
            rels = (d.get("rel") or "").lower().split()
            if "icon" in rels or "apple-touch-icon" in rels:
                self.icon_links.append((d.get("rel"), d["href"],
                                        d.get("sizes"), d.get("type")))
        if tag not in ("meta", "link", "input", "br", "img", "hr"):
            self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag in ("meta", "link", "input", "br", "img", "hr"):
            return
        if not self.stack or self.stack[-1] != tag:
            self.errors.append(f"mismatched </{tag}> (stack top: "
                               f"{self.stack[-1] if self.stack else 'empty'})")
            return
        self.stack.pop()


html = open(os.path.join(HERE, "index.html"), encoding="utf-8").read()
parser = Checker()
try:
    parser.feed(html)
    parser.close()
    check("HTML parses", not parser.errors, "; ".join(parser.errors)[:200])
except Exception as e:  # noqa: BLE001
    check("HTML parses", False, str(e))
check("HTML tags balanced", not parser.stack, "unclosed: " + ", ".join(parser.stack))

# Every id referenced by app.js / audio.js via $('...') or getElementById('...')
referenced = set()
js_sources = []
for fname in ("app.js", "audio.js"):
    src = open(os.path.join(HERE, fname), encoding="utf-8").read()
    js_sources.append(src.split("\n"))
    referenced |= set(re.findall(r"\$\('([^']+)'\)", src))
    referenced |= set(re.findall(r"getElementById\('([^']+)'\)", src))
# record-timer / level-bar are created dynamically in renderTracks.
referenced -= {"record-timer", "level-bar"}


def null_guarded(ident):
    """True when EVERY lookup of ident is `var x = $('ident');` (or
    getElementById) followed within 30 lines by `if (x)` / `if (!x)`.

    Elements deliberately removed from index.html (e.g. #ideas-btn in
    v55) stay referenced by null-guarded code paths; those are optional,
    not broken. Any unguarded lookup of a missing id still fails.
    """
    lookup = r"(?:\$|(?:document\.)?getElementById)\('%s'\)" % re.escape(ident)
    found = False
    for lines in js_sources:
        for i, line in enumerate(lines):
            if not re.search(lookup, line):
                continue
            found = True
            m = re.search(r"\bvar\s+(\w+)\s*=\s*%s\s*;" % lookup, line)
            if not m:
                return False
            window = "\n".join(lines[i + 1:i + 31])
            if not re.search(r"\bif\s*\(\s*!?\s*%s\s*\)" % re.escape(m.group(1)), window):
                return False
    return found


absent = sorted(i for i in referenced if i not in parser.ids)
optional = [i for i in absent if null_guarded(i)]
missing = [i for i in absent if i not in optional]
check("every id referenced in JS exists in HTML", not missing,
      "missing: " + ", ".join(missing) if missing else
      f"{len(referenced)} ids" + (f"; {len(optional)} absent but null-guarded"
                                  f" (optional): " + ", ".join(optional)
                                  if optional else ""))

# Every script src + link href resolves to a real file (relative only).
for src in parser.scripts:
    ok = not src.startswith("/") and os.path.isfile(os.path.join(HERE, src))
    check(f"script resolves: {src}", ok)
for href in parser.links:
    ok = not href.startswith("/") and os.path.isfile(os.path.join(HERE, href))
    check(f"link resolves: {href}", ok)

# Manifest: valid JSON, required fields, relative paths only.
try:
    manifest = json.loads(open(os.path.join(HERE, "manifest.webmanifest"),
                               encoding="utf-8").read())
    check("manifest is valid JSON", True)
except Exception as e:  # noqa: BLE001
    manifest = None
    check("manifest is valid JSON", False, str(e))
if manifest:
    for field in ("name", "short_name", "display", "start_url", "scope", "icons"):
        check(f"manifest has {field}", field in manifest)
    check("manifest start_url is relative", manifest.get("start_url", "").startswith("./"))
    check("manifest scope is relative", manifest.get("scope", "").startswith("./"))
    check("manifest display is standalone", manifest.get("display") == "standalone")
    for icon in manifest.get("icons", []):
        src = icon.get("src", "")
        ok = not src.startswith("/") and os.path.isfile(os.path.join(HERE, src))
        check(f"manifest icon resolves: {src}", ok)

# Service worker: precache list matches real files, all relative.
sw = open(os.path.join(HERE, "sw.js"), encoding="utf-8").read()
m = re.search(r"var SHELL = \[(.*?)\];", sw, re.S)
precache = re.findall(r"'([^']+)'", m.group(1)) if m else []
check("sw.js has a precache list", bool(precache), f"{len(precache)} entries")
for entry in precache:
    path = entry[2:] if entry.startswith("./") else entry
    target = os.path.join(HERE, path) if path else os.path.join(HERE, "index.html")
    ok = entry.startswith("./") and os.path.isfile(target)
    check(f"sw precache resolves: {entry}", ok)
check("sw.js has no absolute paths", '"/' not in sw and "'/" not in sw)

# Icons: the <head> icon links and the manifest icons must be real
# images of the declared size/type, and precached for offline use.
MIME = {".png": "image/png", ".svg": "image/svg+xml"}
precached = {e[2:] if e.startswith("./") else e for e in precache}
icons = [("head " + (rel or "").lower(), href, sizes, typ)
         for rel, href, sizes, typ in parser.icon_links]
check("index.html has an apple-touch-icon",
      any(label == "head apple-touch-icon" for label, *_ in icons))
for icon in (manifest or {}).get("icons", []):
    src = icon.get("src", "")
    icons.append(("manifest icon", src, icon.get("sizes"), icon.get("type")))
    check(f"manifest icon declares sizes+type: {src}",
          bool(icon.get("sizes")) and bool(icon.get("type")))
    purposes = set((icon.get("purpose") or "any").split())
    check(f"manifest icon purpose is valid: {src}",
          purposes <= {"any", "maskable", "monochrome"}, " ".join(sorted(purposes)))
png_sizes = set()
for label, href, sizes, typ in icons:
    path = href[2:] if href.startswith("./") else href
    ext = os.path.splitext(path)[1].lower()
    check(f"{label} is precached by sw.js: {href}", path in precached)
    if typ:
        check(f"{label} type matches file: {href}", MIME.get(ext) == typ,
              f"type={typ}")
    if ext != ".png" or not os.path.isfile(os.path.join(HERE, path)):
        continue
    try:
        w, h = png_size(os.path.join(HERE, path))
    except Exception as e:  # noqa: BLE001
        check(f"{label} is a real PNG: {href}", False, str(e))
        continue
    check(f"{label} is a real PNG: {href}", True, f"{w}x{h}")
    declared = (sizes or "").split()
    if label == "head apple-touch-icon" and not declared:
        declared = ["180x180"]  # iOS's expected size when none is given
    if declared and declared != ["any"]:
        check(f"{label} pixel size matches sizes: {href}",
              f"{w}x{h}" in declared, f"actual {w}x{h}, declared {sizes}")
    if label == "manifest icon":
        png_sizes.add(w)
check("manifest has a PNG icon >= 192px", any(s >= 192 for s in png_sizes))
check("manifest has a PNG icon >= 512px", any(s >= 512 for s in png_sizes))

# No absolute (root-relative) paths anywhere in the app files.
for fname in ("index.html", "app.js", "audio.js", "sw.js", "manifest.webmanifest"):
    src = open(os.path.join(HERE, fname), encoding="utf-8").read()
    bad = re.findall(r"""["']/(?!/)""", src)
    check(f"no root-relative paths in {fname}", not bad)

print()
print("ALL CHECKS PASSED" if not failures else f"{len(failures)} CHECK(S) FAILED")
sys.exit(0 if not failures else 1)
