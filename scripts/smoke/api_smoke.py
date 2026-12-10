"""Smoke the ChamPDF backend through a deployed frontend (Cloudflare preview or production).

Every call goes through the public site, so it proves the whole path:
frontend Worker -> service binding -> backend Worker -> Container (Python API).

Usage:
  CHAMPDF_ADMIN_TOKEN=... python scripts/smoke/api_smoke.py https://champdf-preview.<acct>.workers.dev [out.json]

Needs: requests, pymupdf, Pillow, cryptography (all pip installable). Generates
its own inputs; sends no real documents. Issues one throwaway API key and
revokes it at the end. Exit code 1 if any check fails.
"""

import datetime as dt
import io
import json
import os
import sys
import time

import pymupdf
import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID
from PIL import Image, ImageDraw

BASE = sys.argv[1].rstrip("/")
OUT = sys.argv[2] if len(sys.argv) > 2 else None
ADMIN = os.environ.get("CHAMPDF_ADMIN_TOKEN", "")
TIMEOUT = 300  # first call wakes a container; OCR and remove-bg can be slow cold

results = []


def check(name, ok, **info):
    results.append({"check": name, "ok": bool(ok), **info})
    print(("PASS " if ok else "FAIL ") + name + " " + json.dumps(info)[:300], flush=True)
    return ok


def call(method, path, **kw):
    t0 = time.monotonic()
    try:
        r = requests.request(method, BASE + path, timeout=TIMEOUT, **kw)
        return r, round(time.monotonic() - t0, 2)
    except requests.RequestException as e:
        return None, round(time.monotonic() - t0, 2), str(e)


def text_pdf(pages=3):
    doc = pymupdf.open()
    for i in range(pages):
        doc.new_page().insert_text((72, 72), f"ChamPDF smoke page {i + 1}")
    return doc.tobytes()


def scanned_pdf():
    img = Image.new("RGB", (1240, 1754), "white")
    d = ImageDraw.Draw(img)
    for i in range(12):
        d.text((100, 120 + i * 60), f"SCANNED LINE {i + 1} CHAMPDF SMOKE", fill="black")
    img = img.resize((2480, 3508))
    buf = io.BytesIO()
    img.save(buf, format="PDF", resolution=300)
    return buf.getvalue()


def photo_png():
    img = Image.new("RGB", (512, 512), (30, 120, 200))
    ImageDraw.Draw(img).ellipse((128, 128, 384, 384), fill=(240, 200, 40))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def throwaway_p12(password=b"smoke"):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "ChamPDF smoke signer")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5)).not_valid_after(now + dt.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    return pkcs12.serialize_key_and_certificates(
        b"smoke", key, cert, None, serialization.BestAvailableEncryption(password)
    )


def main():
    # 1. Site and backend reachable
    r, s = call("GET", "/")[:2]
    check("site home 200", r is not None and r.status_code == 200, secs=s)
    r, s = call("GET", "/api/capabilities")[:2]
    caps = {}
    try:
        caps = r.json() if r is not None else {}
    except ValueError:
        pass
    check("backend /api/capabilities JSON", r is not None and r.status_code == 200 and bool(caps), secs=s,
          instance=r.headers.get("x-champdf-instance") if r is not None else None)
    r, s = call("GET", "/openapi.json")[:2]
    check("backend /openapi.json", r is not None and r.status_code == 200, secs=s)

    # 2. Key issued on D1, seen by whoami
    if not ADMIN:
        print("SKIP API key and tool checks: CHAMPDF_ADMIN_TOKEN not set", flush=True)
        return finish()
    r, s = call("POST", "/api/v1/admin/keys", headers={"X-Admin-Token": ADMIN},
                json={"label": "ci-smoke", "monthly_quota": 1000})[:2]
    body = r.json() if r is not None and r.headers.get("content-type", "").startswith("application/json") else {}
    key, key_id = body.get("api_key") or body.get("key"), body.get("id")
    if not check("issue API key (D1)", r is not None and r.status_code in (200, 201) and key, secs=s,
                 status=r.status_code if r is not None else None):
        return finish()
    auth = {"Authorization": f"Bearer {key}"}
    seen = []
    for _ in range(4):  # spread over instances: the key lives in D1, not on one container
        r, s = call("GET", "/api/v1/whoami", headers=auth)[:2]
        seen.append((r.status_code if r is not None else None, r.headers.get("x-champdf-instance") if r is not None else None))
    check("whoami on every instance", all(c == 200 for c, _ in seen), calls=seen)

    pdf = text_pdf()
    ops = [
        ("pdf to text", "/api/v1/pdf/to-text", {}, {"file": ("t.pdf", pdf, "application/pdf")}, "json"),
        ("pdf info", "/api/v1/pdf/info", {}, {"file": ("t.pdf", pdf, "application/pdf")}, "json"),
        ("merge pdfs", "/api/v1/pdf/merge", {}, [("files", ("a.pdf", pdf, "application/pdf")), ("files", ("b.pdf", pdf, "application/pdf"))], "pdf"),
        ("office to pdf (LibreOffice)", "/api/v1/convert/to-pdf", {}, {"file": ("note.txt", b"ChamPDF smoke\nLine two\n", "text/plain")}, "pdf"),
        ("ocr scanned pdf (tesseract)", "/api/v1/pdf/ocr", {"language": "eng", "pdfa": "false"}, {"file": ("scan.pdf", scanned_pdf(), "application/pdf")}, "pdf"),
        ("remove image background (rembg)", "/api/v1/image/remove-bg", {}, {"image": ("p.png", photo_png(), "image/png")}, "png"),
    ]
    for name, path, data, files, kind in ops:
        r, s = call("POST", path, headers=auth, data=data, files=files)[:2]
        ok = r is not None and r.status_code == 200
        if ok and kind == "pdf":
            ok = r.content[:5] == b"%PDF-"
        if ok and kind == "png":
            ok = r.content[:8] == b"\x89PNG\r\n\x1a\n"
        if ok and kind == "json":
            ok = r.headers.get("content-type", "").startswith("application/json")
        check(name, ok, secs=s, status=r.status_code if r is not None else None,
              detail=(r.text[:200] if r is not None and not ok else None))

    # 3. Digital signature round trip (PAdES), then tamper check
    r, s = call("POST", "/api/v1/pdf/sign", headers=auth,
                data={"passphrase": "smoke", "timestamp": "false"},
                files={"file": ("t.pdf", pdf, "application/pdf"), "cert": ("c.p12", throwaway_p12(), "application/x-pkcs12")})[:2]
    signed = r.content if r is not None and r.status_code == 200 else b""
    if check("sign pdf (pyHanko)", signed[:5] == b"%PDF-", secs=s, status=r.status_code if r is not None else None):
        r, s = call("POST", "/api/v1/pdf/verify-signature", headers=auth, files={"file": ("s.pdf", signed, "application/pdf")})[:2]
        check("verify signature intact", r is not None and r.status_code == 200 and '"intact":true' in r.text.replace(" ", ""), secs=s)

    # 4. Sign (e-signature) routes reach the Sign origin, not the container
    r, s = call("GET", "/api/sign/status")[:2]
    check("e-signature status reachable", r is not None and r.status_code == 200, secs=s,
          route=r.headers.get("x-champdf-route") if r is not None else None)

    # 5. Revoke the throwaway key; it must stop working
    if key_id is not None:
        call("DELETE", f"/api/v1/admin/keys/{key_id}", headers={"X-Admin-Token": ADMIN})
        r, _ = call("GET", "/api/v1/whoami", headers=auth)[:2]
        check("revoked key refused", r is not None and r.status_code == 401)
    return finish()


def finish():
    failed = [x for x in results if not x["ok"]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    if OUT:
        with open(OUT, "w") as f:
            json.dump({"base": BASE, "results": results}, f, indent=2)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
