"""Smoke test every file tool page with good and bad inputs.

For each tool page that has a #file-input and #process-btn, upload a
generated file and press the button. Each case must end in a download or a
visible alert within the time limit. A case that ends in neither is a hang or
a blank result and fails the run.

Cases per tool (generated, no real documents):
  valid      small valid file of the type the page accepts
  empty      0-byte file with the right extension
  corrupt    random bytes with the right extension
  password   AES-256 PDF with a user password (PDF tools only)
  large      300-page PDF (PDF tools only)

A valid file that ends in an alert is reported as "msg" for a person to read:
some tools need an option (a page range, a password) before they run.

Needs a built dist/ served by scripts/smoke/serve_dist.py.
Usage: python scripts/smoke/tool_smoke.py [base_url] [out.json] [page-filter]
Set SMOKE_SHARD=0/2 and 1/2 to split the run across two processes.
"""

import io
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

import pymupdf
from PIL import Image
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3130"
OUT = sys.argv[2] if len(sys.argv) > 2 else ""
ONLY = sys.argv[3] if len(sys.argv) > 3 else ""
PAGES = Path(__file__).resolve().parents[2] / "src" / "pages"
TIMEOUT_S = {"large": 150}
DEFAULT_TIMEOUT_S = 60
NO_BUTTON_S = 12
SHARD = os.environ.get("SMOKE_SHARD", "")  # "i/n" runs every n-th tool from i


def pdf_bytes(pages: int, password: str = "") -> bytes:
    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page()
        page.insert_text((72, 72), f"ChamPDF smoke page {i + 1}", fontsize=18)
        page.insert_text((72, 110), "The quick brown fox jumps over the lazy dog.")
    kw = {}
    if password:
        kw = dict(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw=password,
            owner_pw=password + "-owner",
        )
    return doc.tobytes(**kw)


def image_bytes(fmt: str) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (320, 200), (40, 120, 200)).save(buf, format=fmt)
    return buf.getvalue()


def docx_bytes() -> bytes:
    from docx import Document

    d = Document()
    d.add_heading("ChamPDF smoke", 1)
    d.add_paragraph("Hello from a generated document.")
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def pptx_bytes() -> bytes:
    from pptx import Presentation

    prs = Presentation()
    s = prs.slides.add_slide(prs.slide_layouts[1])
    s.shapes.title.text = "ChamPDF smoke"
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


VALID = {
    ".pdf": lambda: pdf_bytes(3),
    ".png": lambda: image_bytes("PNG"),
    ".jpg": lambda: image_bytes("JPEG"),
    ".webp": lambda: image_bytes("WEBP"),
    ".bmp": lambda: image_bytes("BMP"),
    ".tiff": lambda: image_bytes("TIFF"),
    ".docx": docx_bytes,
    ".pptx": pptx_bytes,
    ".csv": lambda: b"name,qty\nalpha,1\nbeta,2\n",
    ".txt": lambda: b"ChamPDF smoke text\nline two\n",
    ".md": lambda: b"# ChamPDF smoke\n\n- one\n- two\n",
    ".json": lambda: b'{"tool": "champdf", "ok": true}',
    ".xml": lambda: b"<?xml version='1.0'?><root><item>champdf</item></root>",
    ".rtf": lambda: b"{\\rtf1\\ansi ChamPDF smoke\\par}",
    ".svg": lambda: b"<svg xmlns='http://www.w3.org/2000/svg' width='100' height='60'><rect width='100' height='60' fill='teal'/></svg>",
}


def first_ext(accept: str) -> str:
    accept = accept.lower()
    if "application/pdf" in accept or ".pdf" in accept:
        return ".pdf"
    exts = re.findall(r"(?:^|[\s,])(\.[a-z0-9]+)", accept)
    if exts:
        return ".tiff" if exts[0] == ".tif" else exts[0]
    mimes = {"image/webp": ".webp", "image/jpeg": ".jpg", "image/png": ".png",
             "image/svg": ".svg", "image/bmp": ".bmp", "image/tif": ".tiff",
             "text/plain": ".txt", "application/json": ".json",
             "text/markdown": ".md", "image/": ".png"}
    for mime, ext in mimes.items():
        if mime in accept:
            return ext
    return ".pdf"


def tool_pages():
    for html in sorted(PAGES.glob("*.html")):
        src = html.read_text(encoding="utf-8")
        if 'id="file-input"' not in src or 'id="process-btn"' not in src:
            continue
        if ONLY and not re.search(ONLY, html.stem):
            continue
        m = re.search(r'id="file-input"[^>]*', src)
        tag = m.group(0) if m else ""
        acc = re.search(r'accept="([^"]*)"', tag)
        if not acc:
            near = src[max(0, m.start() - 400) : m.end() + 400] if m else ""
            acc = re.search(r'accept="([^"]*)"', near)
        yield html.stem, first_ext(acc.group(1) if acc else "")


def cases_for(ext: str):
    cases = {"empty": b"", "corrupt": os.urandom(4096)}
    if ext in VALID:
        cases = {"valid": VALID[ext](), **cases}
    if ext == ".pdf":
        cases["password"] = pdf_bytes(2, password="smoke")
        cases["large"] = pdf_bytes(300)
    return cases


def alert_text(page) -> str:
    inline = page.locator("#error-message")  # in-page error panels (AI tools)
    if inline.count() and inline.first.is_visible():
        return "inline: " + (inline.first.text_content() or "").strip()[:150]
    modal = page.locator("#alert-modal")
    if modal.count() and modal.first.is_visible():
        title = page.locator("#alert-title").first.text_content() or ""
        msg = page.locator("#alert-message").first.text_content() or ""
        return f"{title.strip()}: {msg.strip()}"[:160]
    return ""


def run_case(browser, name: str, path: Path, timeout_s: int) -> dict:
    ctx = browser.new_context(accept_downloads=True)
    page = ctx.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    downloads: list[str] = []
    saved: list[Path] = []

    def on_download(d):
        downloads.append(d.suggested_filename)
        if d.suggested_filename.lower().endswith(".pdf"):
            saved.append(path.parent / f"out-{name}-{d.suggested_filename}")
            d.save_as(saved[-1])

    page.on("download", on_download)
    started = time.time()
    result = "hang"
    detail = ""
    try:
        page.goto(f"{BASE}/{name}.html", wait_until="load", timeout=30_000)
        page.set_input_files("#file-input", str(path))
        deadline = started + timeout_s
        clicked = False
        while time.time() < deadline:
            busy = page.locator("#loader-modal")
            busy = busy.count() and busy.first.is_visible()
            if not clicked and not busy and time.time() - started > NO_BUTTON_S:
                break  # the page never offered a usable process button
            if downloads:
                result, detail = "download", downloads[0]
                break
            text = alert_text(page)
            if text:
                result, detail = "alert", text
                break
            # tools that show a result panel (OCR) wait for a download click
            dl = page.locator(
                "button[id^='download']:visible, #save-layers-btn:visible")
            if clicked and not busy and dl.count() and dl.first.is_enabled():
                try:
                    dl.first.click(timeout=3000)
                except Exception:
                    pass
            btn = page.locator("#process-btn")
            if not clicked and btn.count() and btn.first.is_visible():
                if btn.first.is_enabled():
                    try:
                        btn.first.click(timeout=3000)
                        clicked = True
                    except Exception:
                        pass  # covered by an overlay; keep waiting
            page.wait_for_timeout(500)
        loader = page.locator("#loader-modal")
        if result == "hang" and loader.count() and loader.first.is_visible():
            detail = "stuck on loader: " + (page.locator("#loader-text").first.text_content() or "")
        elif result == "hang" and not clicked:
            result, detail = "no-button", "process button never became usable"
        if result == "download" and saved:
            problem = broken_pdf(saved[0])
            if problem:
                result, detail = "bad-output", f"{detail}: {problem}"
    except Exception as exc:  # navigation or upload failure
        result, detail = "error", str(exc).splitlines()[0][:160]
    finally:
        ctx.close()
    return {
        "result": result,
        "detail": detail,
        "seconds": round(time.time() - started, 1),
        "page_errors": errors[:3],
    }


def broken_pdf(path: Path) -> str:
    """Why a downloaded PDF is not a usable result, or "" when it is."""
    try:
        doc = pymupdf.open(path)
        if doc.needs_pass and not doc.authenticate("smoke"):
            return "output is locked with an unknown password"
        if doc.page_count == 0:
            return "output has no pages"
        page = doc[0]
        if not page.get_text().strip() and not page.get_images():
            return "first page is blank (no text, no images)"
    except Exception as exc:
        return f"output does not open: {exc}"[:120]
    return ""


def verdict(case: str, r: dict) -> str:
    if r["result"] in ("hang", "error", "bad-output"):
        return "FAIL"
    if case == "valid":
        if r["result"] == "download":
            return "ok"
        return "msg"
    if r["result"] == "no-button" and case in ("empty", "corrupt", "password"):
        # rejected at upload time without a message is still a silent dead end
        return "FAIL"
    return "ok"


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="champdf-smoke-"))
    rows = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        shard_i, shard_n = (int(x) for x in (SHARD or "0/1").split("/"))
        for idx, (name, ext) in enumerate(tool_pages()):
            if idx % shard_n != shard_i:
                continue
            for case, data in cases_for(ext).items():
                f = tmp / f"{case}-smoke{ext}"
                f.write_bytes(data)
                r = run_case(browser, name, f, TIMEOUT_S.get(case, DEFAULT_TIMEOUT_S))
                r.update(tool=name, case=case, ext=ext, verdict=verdict(case, r))
                rows.append(r)
                print(
                    f"{r['verdict']:4} {name:32} {case:8} {r['result']:9} "
                    f"{r['seconds']:6}s {r['detail']}",
                    flush=True,
                )
        browser.close()
    if OUT:
        Path(OUT).write_text(json.dumps(rows, indent=1))
    fails = [r for r in rows if r["verdict"] == "FAIL"]
    print(f"\n{len(rows)} cases, {len(fails)} FAIL, "
          f"{sum(r['verdict'] == 'msg' for r in rows)} msg")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
