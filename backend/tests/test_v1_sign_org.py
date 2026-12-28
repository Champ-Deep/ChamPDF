"""
Signing as Champions Group through the v1 API (what the MCP server calls).

- only a key with the explicit 'pdf.sign.org' scope may sign; '*' never does
- a key bound to a person needs that person's server-set admin role, checked live
- the certificate-of-completion page is added before signing, so it is signed
- lock=true certifies: any later change shows in verify (tamper evidence)
- an RFC 3161 timestamp is embedded when asked
"""

from __future__ import annotations

import base64
import io
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_org_sign import blank_pdf, make_p12  # noqa: E402

ADMIN_TOKEN = "v1-org-sign-admin"


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    d = tmp_path_factory.mktemp("v1-org")
    saved = dict(os.environ)
    os.environ.update(
        {
            "CHAMPDF_DB_PATH": str(d / "champdf.db"),
            "CHAMPDF_SIGN_DATA_DIR": str(d / "signdata"),
            "CHAMPDF_ADMIN_TOKEN": ADMIN_TOKEN,
            "CHAMPDF_ORG_SIGN_P12_B64": base64.b64encode(
                make_p12("Champions Group Document Signing", "Champions Group", "pw")
            ).decode(),
            "CHAMPDF_ORG_SIGN_P12_PASSWORD": "pw",
            "CHAMPDF_ORG_SIGN_DISPLAY_NAME": "Champions Group",
            "SIGN_SENDER_EMAIL_DOMAINS": "example.org",
        }
    )
    os.environ.pop("CHAMPDF_ORG_SIGN_ROLE", None)
    from sign import org_sign

    org_sign.reset_for_tests()
    yield d
    os.environ.clear()
    os.environ.update(saved)
    org_sign.reset_for_tests()


@pytest.fixture(scope="module")
def client(env):
    import api_v1
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    api_v1.init_db()
    app = FastAPI()
    app.include_router(api_v1.router)
    return TestClient(app)


def mint(client, scopes, clerk_user_id=None, label="org-signer"):
    body = {"label": label, "scopes": scopes}
    if clerk_user_id:
        body["clerk_user_id"] = clerk_user_id
    res = client.post("/api/v1/admin/keys", headers={"X-Admin-Token": ADMIN_TOKEN}, json=body)
    assert res.status_code == 200, res.text
    return {
        "Authorization": f"Bearer {res.json()['key']}",
        "X-ChamPDF-Client": "champdf-mcp/test",
        "X-Forwarded-For": "198.51.100.66, 203.0.113.7",  # left: caller-set, right: our proxy
    }


def sign(client, headers, pdf, **form):
    data = {k: str(v).lower() if isinstance(v, bool) else str(v) for k, v in form.items()}
    return client.post(
        "/api/v1/pdf/sign-org", headers=headers, files={"file": ("msa.pdf", pdf, "application/pdf")}, data=data
    )


def verify(pdf: bytes) -> dict:
    import asyncio

    from pdf_signer import verify_pdf

    return asyncio.run(verify_pdf(pdf))


def page_texts(pdf: bytes) -> list[str]:
    import fitz

    with fitz.open(stream=pdf, filetype="pdf") as d:
        return [p.get_text() for p in d]


def test_wildcard_and_plain_sign_keys_cannot_sign_as_the_group(client):
    for scopes in (None, ["*"], ["pdf"], ["pdf.sign"]):
        res = sign(client, mint(client, scopes), blank_pdf(1), timestamp=False)
        assert res.status_code == 403, (scopes, res.text)
        assert res.json()["detail"]["code"] == "insufficient_scope"


def test_it_key_signs_certifies_and_signs_the_audit_page(client, env):
    original = blank_pdf(2)
    res = sign(client, mint(client, ["pdf.sign.org"], label="IT signing key"), original,
               timestamp=False, reason="Executed for Champions Group", location="Bengaluru")
    assert res.status_code == 200, res.text
    h = res.headers
    assert h["x-champdf-audit-page"] == "added" and h["x-champdf-certified"] == "true"

    texts = page_texts(res.content)
    assert len(texts) == 3, "audit page appended after the 2 original pages"
    audit = texts[-1]
    import hashlib

    assert "Certificate of completion" in audit
    assert h["x-champdf-audit-id"] in audit
    assert hashlib.sha256(original).hexdigest()[:40] in audit.replace("\n", "")
    assert "IT signing key" in audit and "champdf-mcp/test" in audit and "203.0.113.7 (from proxy)" in audit
    assert "198.51.100.66" not in audit

    report = verify(res.content)
    assert report["signature_count"] == 1
    sig = report["signatures"][0]
    assert sig["intact"] and sig["valid"] and sig["certified"]
    assert sig["docmdp_ok"] is True and sig["changed_after_signing"] is False
    assert "ENTIRE_FILE" in sig["coverage"]

    log = (Path(env) / "signdata" / "org-sign-log.jsonl").read_text().splitlines()
    entry = json.loads(log[-1])
    assert entry["audit_id"] == h["x-champdf-audit-id"] and entry["certified"] is True
    assert entry["sha256_out"] == h["x-champdf-sha256-signed"]


def test_any_change_after_signing_is_reported(client):
    res = sign(client, mint(client, ["pdf.sign.org"]), blank_pdf(1), timestamp=False)
    assert res.status_code == 200, res.text

    # 1. An incremental edit (what a PDF editor does on save): the signature
    #    still covers its own revision, but the certification lock reports it.
    from pyhanko.pdf_utils import generic
    from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter

    w = IncrementalPdfFileWriter(io.BytesIO(res.content))
    w.root["/Lang"] = generic.TextStringObject("xx")
    w.update_root()
    buf = io.BytesIO()
    w.write(buf)
    sig = verify(buf.getvalue())["signatures"][0]
    assert sig["intact"] is True  # its own revision is untouched
    assert sig["changed_after_signing"] is True and sig["docmdp_ok"] is False

    # 2. A byte changed inside the signed range: the signature breaks.
    data = bytearray(res.content)
    target = data.find(b"/MediaBox")
    assert 0 < target < data.find(b"/ByteRange")
    data[target + 1] = ord("N")  # /MediaBox -> /NediaBox
    sig = verify(bytes(data))["signatures"][0]
    assert sig["intact"] is False and sig["changed_after_signing"] is True


def test_person_bound_key_needs_their_server_set_role(client, monkeypatch):
    import clerk_auth

    users = {
        "user_admin": {"first_name": "Pat", "last_name": "Admin", "primary_email_address_id": "e1",
                       "email_addresses": [{"id": "e1", "email_address": "pat@example.org", "verification": {"status": "verified"}}],
                       "public_metadata": {"champdf_sign_role": "admin"}},
        "user_member": {"first_name": "Mo", "primary_email_address_id": "e2",
                        "email_addresses": [{"id": "e2", "email_address": "mo@example.org", "verification": {"status": "verified"}}],
                        "public_metadata": {}, "unsafe_metadata": {"champdf_sign_role": "superadmin"}},
        "user_offdomain": {"first_name": "Ed", "primary_email_address_id": "e3",
                           "email_addresses": [{"id": "e3", "email_address": "ed@elsewhere.example", "verification": {"status": "verified"}}],
                           "public_metadata": {"champdf_sign_role": "admin"}},
        "user_banned": {"first_name": "Bo", "primary_email_address_id": "e4", "banned": True,
                        "email_addresses": [{"id": "e4", "email_address": "bo@example.org", "verification": {"status": "verified"}}],
                        "public_metadata": {"champdf_sign_role": "admin"}},
        "user_unverified": {"first_name": "Un", "primary_email_address_id": "e5",
                            "email_addresses": [{"id": "e5", "email_address": "un@example.org", "verification": {"status": "unverified"}}],
                            "public_metadata": {"champdf_sign_role": "admin"}},
        "user_no_primary": {"first_name": "Np",
                            "email_addresses": [{"id": "e6", "email_address": "np@example.org", "verification": {"status": "verified"}}],
                            "public_metadata": {"champdf_sign_role": "admin"}},
    }
    monkeypatch.setattr(clerk_auth, "fetch_user", lambda uid: users.get(uid))

    ok = sign(client, mint(client, ["pdf.sign.org"], "user_admin"), blank_pdf(1), timestamp=False)
    assert ok.status_code == 200, ok.text
    assert "Pat Admin <pat@example.org>" in page_texts(ok.content)[-1]

    member = sign(client, mint(client, ["pdf.sign.org"], "user_member"), blank_pdf(1), timestamp=False)
    assert member.status_code == 403

    off = sign(client, mint(client, ["pdf.sign.org"], "user_offdomain"), blank_pdf(1), timestamp=False)
    assert off.status_code == 403

    for uid in ("user_banned", "user_unverified", "user_no_primary"):
        res = sign(client, mint(client, ["pdf.sign.org"], uid), blank_pdf(1), timestamp=False)
        assert res.status_code == 403, (uid, res.text)

    unknown = sign(client, mint(client, ["pdf.sign.org"], "user_gone"), blank_pdf(1), timestamp=False)
    assert unknown.status_code == 503  # cannot confirm the owner: refuse


def test_already_signed_pdf(client):
    from pdf_signer import sign_pdf
    import asyncio

    counterparty = asyncio.run(sign_pdf(blank_pdf(1), make_p12("Alex", "Counterparty Ltd", "cp"), "cp",
                                        field_name="Counterparty", visible=True, page=1, box=(72, 600, 180, 60)))
    key = mint(client, ["pdf.sign.org"])
    locked = sign(client, key, counterparty, timestamp=False)
    assert locked.status_code == 400 and "lock=false" in locked.text

    res = sign(client, key, counterparty, timestamp=False, lock=False)
    assert res.status_code == 200, res.text
    assert res.headers["x-champdf-audit-page"].startswith("skipped")
    sigs = verify(res.content)["signatures"]
    assert len(sigs) == 2 and all(s["intact"] and s["valid"] for s in sigs)
    # a countersignature is not tampering
    assert not any(s["changed_after_signing"] for s in sigs), sigs


def test_rfc3161_timestamp_is_embedded(client, monkeypatch):
    from asn1crypto import keys as asn1_keys, x509 as asn1_x509
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
    from pyhanko.sign import timestamps

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test TSA")])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=30))
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.TIME_STAMPING]), critical=True)
        .sign(key, hashes.SHA256())
    )
    tsa_cert = asn1_x509.Certificate.load(cert.public_bytes(serialization.Encoding.DER))
    tsa_key = asn1_keys.PrivateKeyInfo.load(
        key.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    )
    monkeypatch.setenv("PDF_TSA_URL", "http://tsa.test.invalid")
    monkeypatch.setattr(timestamps, "HTTPTimeStamper", lambda url: timestamps.DummyTimeStamper(tsa_cert, tsa_key))

    res = sign(client, mint(client, ["pdf.sign.org"]), blank_pdf(1), timestamp=True)
    assert res.status_code == 200, res.text
    assert res.headers["x-champdf-timestamp"] == "http://tsa.test.invalid"
    assert "RFC 3161" in page_texts(res.content)[-1]
    sig = verify(res.content)["signatures"][0]
    assert sig["timestamped"] is True and sig["intact"]


def test_scope_is_listed_and_validated(client):
    res = client.post("/api/v1/admin/keys", headers={"X-Admin-Token": ADMIN_TOKEN},
                      json={"label": "x", "scopes": ["pdf.sign.org", "pdf.read"]})
    assert res.status_code == 200 and res.json()["scopes"] == ["pdf.sign.org", "pdf.read"]


def test_unreachable_timestamp_server_signs_nothing(client, monkeypatch):
    monkeypatch.setenv("PDF_TSA_URL", "http://127.0.0.1:9")  # nothing listens there
    res = sign(client, mint(client, ["pdf.sign.org"]), blank_pdf(1), timestamp=True)
    assert res.status_code == 502, res.text
    assert "timestamp=false" in res.json()["detail"]


def test_caller_text_cannot_add_rows_to_the_audit_page(client):
    res = sign(client, mint(client, ["pdf.sign.org"]), blank_pdf(1), timestamp=False,
               reason="Board approval\nApplied by\tMr Someone Else", location="Bengaluru\r\nClient IP 1.2.3.4")
    assert res.status_code == 200, res.text
    lines = page_texts(res.content)[-1].splitlines()
    assert lines.count("Applied by") == 1 and lines.count("Client IP") == 1
    assert any("Board approval Applied by Mr Someone Else" in line for line in lines)


def test_self_serve_key_ignores_the_group_key(client, monkeypatch):
    import api_v1

    mint(client, ["pdf.sign.org"], "user_selfserve")
    assert api_v1.get_active_key_for_clerk_user("user_selfserve") is None
