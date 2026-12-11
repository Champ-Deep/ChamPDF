"""Reproduce issue #16: PowerPoint to PDF in a real browser.

Builds a 3-slide .pptx with python-pptx, uploads it on
/powerpoint-to-pdf.html, and checks the downloaded PDF's page count and text.
Needs a built dist/ served by scripts/smoke/serve_dist.py.

Usage: python scripts/smoke/pptx_to_pdf_e2e.py [base_url]
"""

import io
import sys
import tempfile
from pathlib import Path

import fitz  # PyMuPDF, already a backend dependency
from playwright.sync_api import sync_playwright
from pptx import Presentation

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3130"
TIMEOUT_MS = int(sys.argv[2]) if len(sys.argv) > 2 else 300_000
SLIDES = ["ChamPDF smoke slide one", "Second slide text", "Third and final slide"]


def make_deck(path: Path) -> None:
    prs = Presentation()
    for title in SLIDES:
        slide = prs.slides.add_slide(prs.slide_layouts[1])
        slide.shapes.title.text = title
        slide.placeholders[1].text = f"Body for {title}"
    prs.save(path)


def main() -> int:
    tmp = Path(tempfile.mkdtemp())
    deck = tmp / "smoke-deck.pptx"
    make_deck(deck)
    console = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        page.on("console", lambda m: console.append(f"{m.type}: {m.text}"))
        page.goto(f"{BASE}/powerpoint-to-pdf.html")
        page.set_input_files("#file-input", str(deck))
        try:
            with page.expect_download(timeout=TIMEOUT_MS) as dl:
                page.click("#process-btn")
        except Exception:
            alert = page.locator("#alert-message").text_content()
            loader = page.locator("#loader-text").text_content()
            print("FAIL no download. alert:", alert, "| loader:", loader)
            print("\n".join(console[-15:]))
            return 1
        pdf_bytes = Path(dl.value.path()).read_bytes()
        browser.close()
    doc = fitz.open(stream=io.BytesIO(pdf_bytes), filetype="pdf")
    text = "".join(pg.get_text() for pg in doc)
    print(f"pages={doc.page_count} bytes={len(pdf_bytes)}")
    missing = [s for s in SLIDES if s not in text]
    errors = [c for c in console if c.startswith("error")]
    print("console errors:", errors[:5])
    if doc.page_count != len(SLIDES) or missing:
        print("FAIL missing text:", missing)
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
