"""UI checks for the fixes in the v2 branch, at 390, 768 and 1440 px.

  1. Home: privacy chips say "In your browser" for browser tools and
     "On our servers" for tools that upload.
  2. A tool page (Merge PDF): the navbar Signatures button opens the library.
  3. Sign PDF: saving with no fields says so instead of "Success!";
     "Create New Signature" opens on Create; a drawn signature is saved and
     placed on the page at once.

Screenshots of each step go to scripts/smoke/out/ui/ (gitignored) so a person
can look at the result. Exits 1 if any check fails.

Needs a built dist/ served by scripts/smoke/serve_dist.py.
Usage: python scripts/smoke/ui_checks.py [base_url] [out.json]
"""

import json
import sys
import tempfile
from pathlib import Path

import fitz  # PyMuPDF
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3130"
OUT = sys.argv[2] if len(sys.argv) > 2 else ""
SHOTS = Path(__file__).resolve().parent / "out" / "ui"
WIDTHS = {390: 844, 768: 1024, 1440: 900}

results = []


def record(width, name, ok, detail=""):
    results.append({"width": width, "check": name, "ok": bool(ok), "detail": detail})
    print(f"{'ok  ' if ok else 'FAIL'} {width:>4} {name} {detail}")


def shot(page, width, name):
    SHOTS.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(SHOTS / f"{width}-{name}.png"), full_page=False)


def sample_pdf() -> Path:
    doc = fitz.open()
    for i in range(2):
        p = doc.new_page()
        p.insert_text((72, 72), f"UI check page {i + 1}", fontsize=16)
    path = Path(tempfile.mkdtemp()) / "ui-check.pdf"
    doc.save(str(path))
    return path


def check_home(page, w):
    page.goto(f"{BASE}/", wait_until="load", timeout=30_000)
    page.wait_for_timeout(800)
    text = page.inner_text("body")
    record(w, "home: 'In your browser' chip", "In your browser" in text)
    record(w, "home: 'On our servers' chip", "On our servers" in text)
    shot(page, w, "home")


def check_nav_signatures(page, w):
    page.goto(f"{BASE}/merge-pdf.html", wait_until="load", timeout=30_000)
    page.wait_for_timeout(500)
    btn = page.locator("#open-signatures-btn")
    if not btn.is_visible():
        menu = page.locator("#mobile-menu-button, [aria-label*='menu' i]").first
        if menu.count() and menu.is_visible():
            menu.click()
            page.wait_for_timeout(300)
        btn = page.locator("#open-signatures-btn-mobile")
    if not btn.is_visible():
        record(w, "merge-pdf: Signatures button", False, "button not visible")
        shot(page, w, "merge-nav")
        return
    btn.click()
    modal = page.locator("#signature-library-modal")
    try:
        modal.wait_for(state="visible", timeout=3000)
        ok = True
    except Exception:
        ok = False
    record(w, "merge-pdf: Signatures button opens the library", ok)
    shot(page, w, "merge-signatures")


def check_sign_pdf(page, w, pdf: Path):
    page.goto(f"{BASE}/sign-pdf.html", wait_until="load", timeout=30_000)
    page.set_input_files("#file-input", str(pdf))
    page.locator("#signature-editor").wait_for(state="visible", timeout=20_000)
    page.wait_for_timeout(1000)

    # Save with nothing placed.
    page.click("#save-signed-pdf")
    page.locator("#alert-modal").wait_for(state="visible", timeout=5000)
    page.wait_for_timeout(700)  # let the open animation finish before the screenshot
    title = page.inner_text("#alert-title")
    record(w, "sign-pdf: empty save is refused", title.strip() == "Nothing to save yet", repr(title))
    shot(page, w, "sign-empty-save")
    page.click("#alert-ok")
    page.wait_for_timeout(400)

    # Create New Signature -> Create tab -> Draw.
    add = page.locator("#add-new-signature")
    if not add.is_visible():
        add.scroll_into_view_if_needed()
    add.click()
    page.locator("#signature-library-modal").wait_for(state="visible", timeout=3000)
    on_create = page.locator("#create-signature-panel").is_visible()
    record(w, "sign-pdf: Create New opens on Create", on_create)
    page.click("#sig-mode-draw")
    pad = page.locator("#sig-draw-canvas")
    box = pad.bounding_box()
    record(w, "sign-pdf: draw pad shown", bool(box))
    if box:
        x0, y0 = box["x"] + 20, box["y"] + box["height"] * 0.6
        page.mouse.move(x0, y0)
        page.mouse.down()
        for i in range(1, 12):
            page.mouse.move(x0 + i * 15, y0 - (i % 3) * 12, steps=2)
        page.mouse.up()
    shot(page, w, "sign-draw")
    page.click("#signature-library-use")
    try:
        page.locator("#signature-library-modal").wait_for(state="hidden", timeout=5000)
        closed = True
    except Exception:
        closed = False
    page.wait_for_timeout(500)
    placed = page.locator("#annotation-overlay img").count()
    record(w, "sign-pdf: drawn signature saved and placed", closed and placed > 0,
           f"closed={closed} images_on_page={placed}")
    shot(page, w, "sign-placed")


def main() -> int:
    pdf = sample_pdf()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for w, h in WIDTHS.items():
            ctx = browser.new_context(viewport={"width": w, "height": h})
            page = ctx.new_page()
            for fn, args in ((check_home, ()), (check_nav_signatures, ()), (check_sign_pdf, (pdf,))):
                try:
                    fn(page, w, *args)
                except Exception as e:  # noqa: BLE001
                    record(w, fn.__name__, False, f"{type(e).__name__}: {e}"[:300])
                    try:
                        shot(page, w, f"{fn.__name__}-error")
                    except Exception:
                        pass
            ctx.close()
        browser.close()
    if OUT:
        Path(OUT).write_text(json.dumps(results, indent=2))
    failed = [r for r in results if not r["ok"]]
    print(f"{len(results) - len(failed)} passed, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
