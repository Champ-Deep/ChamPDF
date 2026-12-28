"""Browser walk: home, the Sign shell and 20 popular tools at 390, 768, 1440.

For every page and width it checks:
  - the browser lands on the path it asked for
  - no horizontal overflow (scrollWidth > clientWidth)
  - no console errors and no uncaught page errors
  - touch widths: visible controls are at least 44x44 px (links inside running
    text are exempt, as in WCAG 2.5.8)
  - keyboard: the first focusable elements show a visible focus style
  - axe-core: no serious or critical findings (labels, contrast, names, ...)
and fails when two different routes give a byte-identical screenshot.

Screenshots go to scripts/smoke/out/ (gitignored). axe-core is loaded from
the jsDelivr CDN at run time (pinned), it is not a project dependency.

Needs a built dist/ served by scripts/smoke/serve_dist.py.
Usage: python scripts/smoke/browser_walk.py [base_url] [out.json] [page-filter]
"""

import hashlib
import json
import re
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3130"
OUT = sys.argv[2] if len(sys.argv) > 2 else ""
ONLY = sys.argv[3] if len(sys.argv) > 3 else ""
SHOTS = Path(__file__).resolve().parent / "out"
AXE_URL = "https://cdn.jsdelivr.net/npm/axe-core@4.10.2/axe.min.js"
WIDTHS = {390: 844, 768: 1024, 1440: 900}

# Home, the Sign page shell, the 8 tools tool-meta.ts marks popular, and 12
# everyday tools. There is no usage data in the repo to rank by.
ROUTES = [
    "/", "/sign.html",
    "/edit-banana.html", "/video-rebrander.html",
    "/remove-image-watermark.html", "/remove-watermark.html",
    "/digital-sign-pdf.html", "/merge-pdf.html", "/compress-pdf.html",
    "/ocr-pdf.html", "/split-pdf.html", "/pdf-to-jpg.html", "/jpg-to-pdf.html",
    "/word-to-pdf.html", "/rotate-pdf.html", "/organize-pdf.html",
    "/add-watermark.html", "/encrypt-pdf.html", "/decrypt-pdf.html",
    "/powerpoint-to-pdf.html", "/excel-to-pdf.html", "/pdf-to-docx.html",
]

SMALL_TARGETS_JS = """() => {
  const sel = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [tabindex]:not([tabindex="-1"])';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (!r.width || !r.height || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.closest('[aria-hidden=true], .hidden')) continue;
    if (el.tagName === 'A' && el.closest('p, li p, span p')) continue; // inline in text
    if (el.type === 'file' && st.opacity === '0') continue;            // covered by a drop zone
    if (r.width < 44 || r.height < 44) {
      const name = (el.getAttribute('aria-label') || el.textContent || el.id || el.tagName).trim().slice(0, 40);
      out.push(`${el.tagName.toLowerCase()} "${name}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
  }
  return out;
}"""

FOCUS_JS = """() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const st = getComputedStyle(el);
  const visible = (st.outlineStyle !== 'none' && parseFloat(st.outlineWidth) > 0) || st.boxShadow !== 'none';
  return visible ? '' : `${el.tagName.toLowerCase()}#${el.id || ''}.${String(el.className).slice(0, 40)}`;
}"""


def axe_source() -> str:
    cache = SHOTS / "axe.min.js"
    if not cache.exists():
        SHOTS.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(urllib.request.urlopen(AXE_URL, timeout=60).read())
    return cache.read_text(encoding="utf-8")


def walk(browser, route: str, width: int, axe: str) -> dict:
    touch = width < 1024
    ctx = browser.new_context(
        viewport={"width": width, "height": WIDTHS[width]},
        has_touch=touch, is_mobile=width == 390,
    )
    page = ctx.new_page()
    errors: list[str] = []
    page.on("console", lambda m: m.type == "error" and errors.append(m.text[:160]))
    page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)[:160]))
    # Name the address behind "Failed to load resource" so a 404 can be traced.
    page.on(
        "response",
        lambda r: r.status >= 400
        and errors.append(f"http {r.status}: {r.url.replace(BASE, '')[:120]}"),
    )
    problems: list[str] = []
    try:
        page.goto(BASE + route, wait_until="load", timeout=30_000)
        page.wait_for_timeout(1200)
        landed = re.sub(r"^https?://[^/]+", "", page.url).split("?")[0].split("#")[0]
        want = route if route != "/" else "/"
        if landed not in (want, want.removesuffix(".html"), "/index.html" if want == "/" else want):
            problems.append(f"landed on {landed}")
        # Screenshot before any Tab press scrolls the page.
        shot = SHOTS / f"{width}-{route.strip('/').replace('/', '_') or 'home'}.png"
        page.screenshot(path=str(shot), full_page=False)
        digest = hashlib.sha256(shot.read_bytes()).hexdigest()
        overflow = page.evaluate(
            "document.documentElement.scrollWidth - document.documentElement.clientWidth")
        if overflow > 0:
            problems.append(f"horizontal overflow {overflow}px")
        if touch:
            small = page.evaluate(SMALL_TARGETS_JS)
            if small:
                problems.append(f"{len(small)} tap targets under 44px: " + "; ".join(small[:4]))
        no_ring = []
        for _ in range(6):
            page.keyboard.press("Tab")
            r = page.evaluate(FOCUS_JS)
            if r:
                no_ring.append(r)
        if no_ring:
            problems.append("no visible focus: " + "; ".join(sorted(set(no_ring))[:3]))
        page.add_script_tag(content=axe)
        res = page.evaluate(
            "async () => (await axe.run(document, {resultTypes: ['violations']})).violations"
            ".filter(v => v.impact === 'serious' || v.impact === 'critical')"
            ".map(v => `${v.impact} ${v.id} x${v.nodes.length}: ${v.nodes[0].target.join(' ')}`)")
        problems += [f"axe {r}" for r in res]
        if errors:
            problems.append("console: " + " | ".join(errors[:3]))
    except Exception as exc:
        problems.append("error: " + str(exc).splitlines()[0][:160])
        digest = ""
    finally:
        ctx.close()
    return {"route": route, "width": width, "problems": problems, "sha": digest}


def main() -> int:
    SHOTS.mkdir(parents=True, exist_ok=True)
    axe = axe_source()
    rows = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for route in ROUTES:
            if ONLY and not re.search(ONLY, route):
                continue
            for width in WIDTHS:
                r = walk(browser, route, width, axe)
                rows.append(r)
                status = "ok  " if not r["problems"] else "FAIL"
                print(f"{status} {width:4} {route:32} {' || '.join(r['problems'])}", flush=True)
        browser.close()
    seen: dict = {}
    for r in rows:
        key = (r["width"], r["sha"])
        if r["sha"] and key in seen and seen[key] != r["route"]:
            r["problems"].append(f"same screenshot as {seen[key]}")
            print(f"FAIL {r['width']:4} {r['route']:32} same screenshot as {seen[key]}")
        seen.setdefault(key, r["route"])
    if OUT:
        Path(OUT).write_text(json.dumps(rows, indent=1))
    fails = [r for r in rows if r["problems"]]
    print(f"\n{len(rows)} page views, {len(fails)} with problems")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
