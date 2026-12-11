"""Smoke test every file tool page with good and bad inputs.

For each tool page that has a #file-input and #process-btn, upload a
generated file and press the button. Each case must end in a download or a
visible alert within the time limit. A case that ends in neither is a hang or
a blank result and fails the run.

Cases per tool (generated, no real documents). No local generator exists
for heic (no encoder installed), mobi, pages, doc, xls, ppt, vsd, pub, wps,
wpd and mp4, so those tools run only the empty and corrupt cases.

Cases per tool:
  valid      small valid file of the type the page accepts
  empty      0-byte file with the right extension
  corrupt    random bytes with the right extension
  password   AES-256 PDF with a user password (PDF tools only)
  owner      AES-256 PDF with only an owner password: opens without one
             (PDF tools only). Must work, or say "Remove Restrictions"
  hostile    PDF whose file name, layer, attachment, bookmark, form field
             and Title metadata are an HTML payload (PDF tools only)
  large      300-page PDF (PDF tools only)

Verdicts. FAIL when: a valid, owner or hostile input ends in an error alert
(unless that exact "tool case" is in known_failures.txt with a reason);
any uncaught page error; the payload ran (window.__xss set); an alert for a
bad input is empty or says "undefined" or "[object"; a download is empty,
not the type its name says, or (PDF) blank or unreadable. A hang is retried
once; the retries are counted and more than one per run (shard) fails it.

Needs a built dist/ served by scripts/smoke/serve_dist.py.
Usage: python scripts/smoke/tool_smoke.py [base_url] [out.json] [page-filter]
Set SMOKE_SHARD=0/2 and 1/2 to split the run across two processes. With the
backend up (serve_dist.py with SMOKE_API_URL), set SMOKE_BACKEND=1 so the
"server tool" entries in known_failures.txt no longer excuse a failure.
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
# "tool case" pairs that are expected to fail, each with its reason.
# SMOKE_BACKEND=1 (backend up) stops excusing the "server tool" entries.
KNOWN = {
    tuple(line.split("#")[0].split()[:2])
    for line in (Path(__file__).with_name("known_failures.txt")).read_text().splitlines()
    if line.split("#")[0].strip() and not (
        os.environ.get("SMOKE_BACKEND") == "1" and "# server tool" in line)
}
for _line in (Path(__file__).with_name("known_failures.txt")).read_text().splitlines():
    if _line.split("#")[0].strip():
        assert len(_line.split("#", 1)) == 2 and _line.split("#", 1)[1].strip(), \
            f"known_failures.txt needs a reason after #: {_line}"
XSS = "<img src=x onerror=window.__xss=1>"
MAGIC = {  # first bytes of each download type we can check cheaply
    ".pdf": [b"%PDF"], ".png": [b"\x89PNG"], ".jpg": [b"\xff\xd8"],
    ".jpeg": [b"\xff\xd8"], ".webp": [b"RIFF"], ".gif": [b"GIF8"],
    ".bmp": [b"BM"], ".tiff": [b"II*\x00", b"MM\x00*"], ".tif": [b"II*\x00", b"MM\x00*"],
    ".zip": [b"PK"], ".docx": [b"PK"], ".xlsx": [b"PK"], ".pptx": [b"PK"],
    ".epub": [b"PK"], ".odt": [b"PK"], ".cbz": [b"PK"],
}


def decorate(doc, extra: str) -> None:
    """Give a generated PDF what one tool needs to have work to do."""
    if extra == "blank":  # remove-blank-pages needs a blank page to find
        doc.new_page()
    elif extra == "table":  # the table tools need a ruled table to find
        page = doc[0]
        for r in range(4):
            page.draw_line((72, 300 + r * 24), (372, 300 + r * 24))
        for c in range(4):
            page.draw_line((72 + c * 100, 300), (72 + c * 100, 372))
        for r, row in enumerate([("name", "qty", "city"), ("alpha", "1", "Springfield"),
                                 ("beta", "2", "Shelbyville")]):
            for c, cell in enumerate(row):
                page.insert_text((78 + c * 100, 316 + r * 24), cell, fontsize=10)
    elif extra == "image":  # extract-images needs an image to extract
        doc[0].insert_image(pymupdf.Rect(72, 150, 232, 250), stream=image_bytes("PNG"))


def pdf_bytes(pages: int, password: str = "", owner_only: bool = False,
              extra: str = "") -> bytes:
    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page()
        page.insert_text((72, 72), f"ChamPDF smoke page {i + 1}", fontsize=18)
        page.insert_text((72, 110), "The quick brown fox jumps over the lazy dog.")
    doc.embfile_add("note.txt", b"ChamPDF smoke attachment")  # for attachment tools
    decorate(doc, extra)
    kw = {}
    if password:
        kw = dict(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw="" if owner_only else password,
            owner_pw=password + "-owner",
            permissions=pymupdf.PDF_PERM_ACCESSIBILITY if owner_only else -1,
        )
    return doc.tobytes(**kw)


def hostile_pdf_bytes(extra: str = "", password: str = "") -> bytes:
    """Every place a PDF carries a name that a tool may show, set to XSS."""
    doc = pymupdf.open()
    ocg = doc.add_ocg(XSS, on=True)
    for i in range(2):
        page = doc.new_page()
        page.insert_text((72, 72), f"ChamPDF smoke page {i + 1}", fontsize=18)
        page.insert_text((72, 110), "Layered text", oc=ocg)
    w = pymupdf.Widget()
    w.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    w.field_name, w.rect = XSS, pymupdf.Rect(72, 200, 272, 230)
    doc[0].add_widget(w)
    doc.embfile_add(XSS, b"attachment", filename=XSS)
    doc.set_toc([[1, XSS, 1]])
    doc.set_metadata({"title": XSS, "author": XSS, "subject": XSS})
    decorate(doc, extra)
    if password:
        return doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256,
                           user_pw=password, owner_pw=password + "-owner")
    return doc.tobytes()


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


def zip_bytes(files: dict, first: tuple = ()) -> bytes:
    """ZIP container; `first` is a stored, uncompressed first entry (ODF, EPUB)."""
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        if first:
            z.writestr(zipfile.ZipInfo(first[0]), first[1], zipfile.ZIP_STORED)
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def odf_bytes(kind: str) -> bytes:
    body = {
        "text": "<office:text><text:p>ChamPDF smoke</text:p></office:text>",
        "spreadsheet": "<office:spreadsheet><table:table table:name='S'>"
        "<table:table-row><table:table-cell office:value-type='string'>"
        "<text:p>ChamPDF smoke</text:p></table:table-cell></table:table-row>"
        "</table:table></office:spreadsheet>",
        "presentation": "<office:presentation><draw:page draw:name='p1'>"
        "<draw:frame svg:x='2cm' svg:y='2cm' svg:width='10cm' svg:height='2cm'>"
        "<draw:text-box><text:p>ChamPDF smoke</text:p></draw:text-box>"
        "</draw:frame></draw:page></office:presentation>",
        "graphics": "<office:drawing><draw:page draw:name='p1'>"
        "<draw:rect svg:x='2cm' svg:y='2cm' svg:width='4cm' svg:height='2cm'/>"
        "</draw:page></office:drawing>",
    }[kind]
    ns = " ".join(
        f'xmlns:{k}="urn:oasis:names:tc:opendocument:xmlns:{v}"'
        for k, v in [("office", "office:1.0"), ("text", "text:1.0"),
                     ("table", "table:1.0"), ("draw", "drawing:1.0"),
                     ("svg", "svg-compatible:1.0")]
    )
    mime = f"application/vnd.oasis.opendocument.{kind}"
    content = (f'<?xml version="1.0" encoding="UTF-8"?><office:document-content '
               f'{ns} office:version="1.2"><office:body>{body}</office:body>'
               "</office:document-content>")
    manifest = (
        '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest '
        'xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" '
        'manifest:version="1.2"><manifest:file-entry manifest:full-path="/" '
        f'manifest:media-type="{mime}"/><manifest:file-entry '
        'manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
        "</manifest:manifest>")
    return zip_bytes({"content.xml": content, "META-INF/manifest.xml": manifest},
                     ("mimetype", mime))


def epub_bytes() -> bytes:
    container = ('<?xml version="1.0"?><container version="1.0" xmlns='
                 '"urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
                 '<rootfile full-path="book.opf" media-type='
                 '"application/oebps-package+xml"/></rootfiles></container>')
    opf = ('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" '
           'version="3.0" unique-identifier="id"><metadata xmlns:dc='
           '"http://purl.org/dc/elements/1.1/"><dc:identifier id="id">smoke'
           '</dc:identifier><dc:title>ChamPDF smoke</dc:title><dc:language>en'
           '</dc:language></metadata><manifest><item id="c" href="c.xhtml" '
           'media-type="application/xhtml+xml"/></manifest><spine>'
           '<itemref idref="c"/></spine></package>')
    page = ('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml">'
            "<head><title>c</title></head><body><p>ChamPDF smoke</p></body></html>")
    return zip_bytes({"META-INF/container.xml": container, "book.opf": opf,
                      "c.xhtml": page}, ("mimetype", "application/epub+zip"))


def xps_bytes() -> bytes:
    ct = ('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/'
          'package/2006/content-types"><Default Extension="rels" ContentType='
          '"application/vnd.openxmlformats-package.relationships+xml"/>'
          '<Default Extension="fdseq" ContentType="application/vnd.ms-package.'
          'xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType='
          '"application/vnd.ms-package.xps-fixeddocument+xml"/><Default '
          'Extension="fpage" ContentType="application/vnd.ms-package.'
          'xps-fixedpage+xml"/></Types>')
    rels = ('<?xml version="1.0"?><Relationships xmlns="http://schemas.'
            'openxmlformats.org/package/2006/relationships"><Relationship '
            'Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation"'
            ' Target="/doc.fdseq" Id="R1"/></Relationships>')
    seq = ('<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/'
           '06"><DocumentReference Source="/doc.fdoc"/></FixedDocumentSequence>')
    fdoc = ('<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06">'
            '<PageContent Source="/1.fpage"/></FixedDocument>')
    page = ('<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" '
            'Width="816" Height="1056" xml:lang="en"><Path Fill="#FF2080C0" '
            'Data="M 96,96 L 400,96 400,300 96,300 Z"/></FixedPage>')
    return zip_bytes({"[Content_Types].xml": ct, "_rels/.rels": rels,
                      "doc.fdseq": seq, "doc.fdoc": fdoc, "1.fpage": page})


def psd_bytes() -> bytes:
    import struct

    w, h = 64, 48
    head = b"8BPS" + struct.pack(">H6xHIIHH", 1, 3, h, w, 8, 3)  # RGB, 8 bit
    sections = struct.pack(">III", 0, 0, 0)  # colour mode, resources, layers
    pixels = bytes([40]) * (w * h) + bytes([120]) * (w * h) + bytes([200]) * (w * h)
    return head + sections + struct.pack(">H", 0) + pixels  # 0 = raw


FB2 = (b'<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns='
       b'"http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info>'
       b"<book-title>ChamPDF smoke</book-title><lang>en</lang></title-info>"
       b"</description><body><section><p>ChamPDF smoke</p></section></body>"
       b"</FictionBook>")
EML = (b"From: Smoke Sender <sender@example.org>\r\nTo: reader@example.org\r\n"
       b"Subject: ChamPDF smoke\r\nDate: Fri, 11 Dec 2026 10:00:00 +0000\r\n"
       b"MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
       b"Hello from a generated email.\r\n")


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
    ".odt": lambda: odf_bytes("text"),
    ".ods": lambda: odf_bytes("spreadsheet"),
    ".odp": lambda: odf_bytes("presentation"),
    ".odg": lambda: odf_bytes("graphics"),
    ".epub": epub_bytes,
    ".xps": xps_bytes,
    ".psd": psd_bytes,
    ".jp2": lambda: image_bytes("JPEG2000"),
    ".cbz": lambda: zip_bytes({"001.png": image_bytes("PNG")}),
    ".fb2": lambda: FB2,
    ".eml": lambda: EML,
    ".svg": lambda: b"<svg xmlns='http://www.w3.org/2000/svg' width='100' height='60'><rect width='100' height='60' fill='teal'/></svg>",
}


def first_ext(accept: str) -> str:
    accept = accept.lower()
    if "application/pdf" in accept or ".pdf" in accept:
        return ".pdf"
    exts = [".tiff" if e == ".tif" else e
            for e in re.findall(r"(?:^|[\s,])(\.[a-z0-9]+)", accept)]
    if exts:  # the first accepted type we can generate a valid file for
        return next((e for e in exts if e in VALID), exts[0])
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


# What a person fills in before pressing the button, per tool. Steps run
# after the upload, for the valid, owner and hostile cases only:
#   fill <selector> [{case: text}] <text> | click <selector> | wait <selector>
#   gone <selector>   waits until it is hidden
#   files <selector> <second file: note.txt, cert.p12, or "copy" of the case>
#   drag <selector>   draws a box over the middle of that canvas
OPTIONS = {
    "add-attachments": [("files", "#attachment-files-input", "note.txt")],
    "edit-attachments": [("click", "button:has-text('Remove All Attachments')")],
    "add-watermark": [("fill", "#watermark-text", "ChamPDF smoke")],
    "alternate-merge": [("files", "#file-input", "copy")],
    # the owner case types the owner password, as its owner would
    "decrypt-pdf": [("fill", "#password-input", {"owner": "smoke-owner"}, "smoke")],
    "delete-pages": [("fill", "#pages-to-delete", "1")],
    "digital-sign-pdf": [("files", "#cert-input", "cert.p12"),
                         ("fill", "#cert-password", "smoke")],
    "encrypt-pdf": [("fill", "#user-password-input", "smoke")],
    "extract-pages": [("fill", "#pages-to-extract", "1")],
    "split-pdf": [("fill", "#page-range", "1-2")],
    "remove-blank-pages": [("click", "#detect-btn"),
                           ("wait", "#blank-pages-preview [data-selected='true']")],
    "remove-watermark": [("drag", "#region-overlay")],
    "replace-logo": [("drag", "#pdf-canvas"), ("click", "#use-lakeb2b-logo"),
                     ("click", "#alert-ok"), ("gone", "#alert-modal")],  # "logo loaded" note
    "remove-image-watermark": [("drag", "#selection-overlay")],
}
# Input a tool needs before it has work to do (see decorate); "locked" makes
# the valid and hostile PDFs need the password "smoke".
PDF_EXTRA = {"remove-blank-pages": "blank", "extract-images": "image",
             "decrypt-pdf": "locked", "extract-tables": "table", "pdf-to-csv": "table",
             "pdf-to-excel": "table"}
STEP_CASES = ("valid", "owner", "hostile")


def cert_p12() -> bytes:
    """Self-signed test certificate, password "smoke" (fictional subject)."""
    import datetime

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "ChamPDF Smoke"),
                      x509.NameAttribute(NameOID.EMAIL_ADDRESS, "smoke@example.org")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=30))
            .sign(key, hashes.SHA256()))
    enc = (serialization.PrivateFormat.PKCS12.encryption_builder()
           .kdf_rounds(2048).key_cert_algorithm(pkcs12.PBES.PBESv1SHA1And3KeyTripleDESCBC)
           .hmac_hash(hashes.SHA1()).build(b"smoke"))
    return pkcs12.serialize_key_and_certificates(b"smoke", key, cert, None, enc)


SECOND = {"note.txt": lambda: b"ChamPDF smoke attachment\n", "cert.p12": cert_p12}


def run_steps(page, steps, case_file: Path, case: str = "") -> None:
    for kind, sel, *arg in steps:
        if isinstance(arg[0] if arg else None, dict):
            arg = [arg[0].get(case, arg[1])]
        loc = page.locator(sel).first
        if kind == "files":
            if arg[0] == "copy":
                second = case_file.with_name("second-" + case_file.name)
                second.write_bytes(case_file.read_bytes())
                loc.set_input_files([str(case_file), str(second)])
            else:
                second = case_file.with_name(arg[0])
                second.write_bytes(SECOND[arg[0]]())
                loc.set_input_files(str(second))
            continue
        loc.wait_for(state="hidden" if kind == "gone" else "visible", timeout=20_000)
        if kind == "fill":
            loc.fill(arg[0])
        elif kind == "click":
            loc.click()
        elif kind == "drag":
            page.wait_for_timeout(500)  # let the preview finish its first paint
            loc.evaluate("e => e.scrollIntoView({block: 'start', behavior: 'instant'})")
            page.wait_for_timeout(300)
            b = loc.bounding_box()  # mouse moves in viewport pixels: stay in view
            h = min(b["height"], 400)
            page.mouse.move(b["x"] + b["width"] * 0.3, b["y"] + h * 0.3)
            page.mouse.down()
            page.mouse.move(b["x"] + b["width"] * 0.6, b["y"] + h * 0.7, steps=8)
            page.mouse.up()


def cases_for(ext: str, name: str = ""):
    cases = {"empty": b"", "corrupt": os.urandom(4096)}
    extra = PDF_EXTRA.get(name, "")
    pw = "smoke" if extra == "locked" else ""
    if ext in VALID:
        valid = pdf_bytes(3, password=pw, extra=extra) if ext == ".pdf" else VALID[ext]()
        cases = {"valid": valid, **cases}
    if ext == ".pdf":
        cases["password"] = pdf_bytes(2, password="smoke")
        cases["owner"] = pdf_bytes(2, password="smoke", owner_only=True, extra=extra)
        cases["hostile"] = hostile_pdf_bytes(extra, pw)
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


def run_case(browser, name: str, path: Path, timeout_s: int, steps=(),
             case: str = "") -> dict:
    ctx = browser.new_context(accept_downloads=True)
    page = ctx.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)[:160]))
    downloads: list[str] = []
    saved: list = []

    def on_download(d):
        downloads.append(d.suggested_filename)
        saved.append(d)

    page.on("download", on_download)
    started = time.time()
    result = "hang"
    detail = ""
    try:
        page.goto(f"{BASE}/{name}.html", wait_until="load", timeout=30_000)
        page.set_input_files("#file-input", str(path))
        try:
            run_steps(page, steps, path, case)
        except Exception as exc:
            if not alert_text(page):  # a refusal alert is a result; judged below
                raise RuntimeError(f"option step failed: {exc}") from exc
        started = time.time()  # the time limits count from the first press
        deadline = started + timeout_s
        clicked = dismissed = False
        while time.time() < deadline:
            busy = page.locator("#loader-modal")
            busy = busy.count() and busy.first.is_visible()
            if not clicked and not busy and time.time() - started > NO_BUTTON_S:
                break  # the page never offered a usable process button
            if downloads:
                result, detail = "download", downloads[0]
                break
            text = alert_text(page)
            # tools that show a result panel (OCR) wait for a download click
            dl = page.locator(
                "button[id^='download']:visible, #save-layers-btn:visible,"
                " #skip-logo-btn:visible")
            if text and clicked and not dismissed and dl.count() and dl.first.is_enabled():
                dismissed = True  # a "done" note over a download button (extract-images)
                try:
                    page.locator("#alert-ok").first.click(timeout=3000)
                    page.locator("#alert-modal").first.wait_for(state="hidden", timeout=3000)
                    continue
                except Exception:
                    pass  # no OK button: judge the alert itself
            if text:
                result, detail = "alert", text
                break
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
            out = path.parent / f"out-{name}-{saved[0].suggested_filename}"
            saved[0].save_as(out)
            problem = broken_download(out)
            if problem:
                result, detail = "bad-output", f"{detail}: {problem}"
        page.wait_for_timeout(300)  # let a payload's onerror fire
        if page.evaluate("typeof window.__xss !== 'undefined'"):
            result, detail = "xss", f"payload ran ({detail})"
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


def broken_download(path: Path) -> str:
    """Why a download is not a usable result, or "" when it is."""
    data = path.read_bytes()
    if not data:
        return "download is empty"
    ext = path.suffix.lower()
    if ext in MAGIC and not any(data.startswith(m) for m in MAGIC[ext]):
        return f"download is not a {ext} file (starts {data[:8]!r})"
    return broken_pdf(path) if ext == ".pdf" else ""


def broken_pdf(path: Path) -> str:
    """Why a downloaded PDF is not a usable result, or "" when it is."""
    try:
        doc = pymupdf.open(path)
        if doc.needs_pass and not doc.authenticate("smoke"):
            return "output is locked with an unknown password"
        if doc.page_count == 0:
            return "output has no pages"
        if not any(p.get_text().strip() or p.get_images() or p.get_drawings()
                   for p in doc):
            return "every page is blank"
    except Exception as exc:
        return f"output does not open: {exc}"[:120]
    return ""


def verdict(case: str, r: dict) -> str:
    if r["result"] in ("hang", "error", "bad-output", "xss") or r["page_errors"]:
        return "FAIL"
    if case in ("valid", "owner", "hostile"):
        if r["result"] == "download":
            return "ok"
        if case == "owner" and "Remove Restrictions" in r["detail"]:
            return "ok"  # pdf-lib cannot decrypt; it names the tool that can
        return "FAIL"
    if r["result"] == "no-button" and case in ("empty", "corrupt", "password"):
        # rejected at upload time without a message is still a silent dead end
        return "FAIL"
    if r["result"] == "alert":
        msg = r["detail"].split(":", 1)[-1].strip()
        if not msg or "undefined" in r["detail"] or "[object" in r["detail"]:
            return "FAIL"
    return "ok"


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="champdf-smoke-"))
    rows = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        shard_i, shard_n = (int(x) for x in (SHARD or "0/1").split("/"))
        retries = 0
        for idx, (name, ext) in enumerate(tool_pages()):
            if idx % shard_n != shard_i:
                continue
            for case, data in cases_for(ext, name).items():
                # the hostile file name is itself a payload some pages show
                f = tmp / (f"{XSS}{ext}" if case == "hostile" else f"{case}-smoke{ext}")
                f.write_bytes(data)
                limit = TIMEOUT_S.get(case, DEFAULT_TIMEOUT_S)
                steps = OPTIONS.get(name, ()) if case in STEP_CASES else ()
                r = run_case(browser, name, f, limit, steps, case)
                if r["result"] == "hang" and (name, case) not in KNOWN:
                    # shortcut: one retry hides the rare LibreOffice convert
                    # stall (see the report); a hang twice in a row still fails.
                    first = r["detail"]
                    retries += 1
                    print(f"RETRY {name} {case}: {first}", flush=True)
                    r = run_case(browser, name, f, limit, steps, case)
                    r["detail"] = f"{r['detail']} (retried after hang: {first})"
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
    new = [r for r in fails if (r["tool"], r["case"]) not in KNOWN]
    print(f"\n{len(rows)} cases, {len(fails)} FAIL ({len(new)} not in "
          f"known_failures.txt), RETRIED {retries} (more than 1 fails the run)")
    return 1 if new or retries > 1 else 0


if __name__ == "__main__":
    sys.exit(main())
