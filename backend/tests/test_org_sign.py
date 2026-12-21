"""
Champions Group organisation signature.

- the key is read from the environment only, and never returned by the API
- admins can sign; members are refused
- signing is incremental: a signature already on the PDF stays valid
- every use is logged and the person who applied it is named in the PDF
"""

from __future__ import annotations

import asyncio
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

ADMIN = {"X-Admin-Token": "org-sign-admin"}


def make_p12(cn: str, org: str, password: str) -> bytes:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn), x509.NameAttribute(NameOID.ORGANIZATION_NAME, org)])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(x509.KeyUsage(True, True, False, False, False, False, False, False, False), critical=True)
        .sign(key, hashes.SHA256())
    )
    return pkcs12.serialize_key_and_certificates(
        b"t", key, cert, None, serialization.BestAvailableEncryption(password.encode())
    )


def blank_pdf(pages: int = 2) -> bytes:
    import fitz

    doc = fitz.open()
    for i in range(pages):
        doc.new_page().insert_text((72, 72), f"Agreement page {i + 1}")
    return doc.tobytes()


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    d = tmp_path_factory.mktemp("org-sign")
    os.environ["CHAMPDF_DB_PATH"] = str(d / "champdf.db")
    os.environ["CHAMPDF_SIGN_DATA_DIR"] = str(d / "signdata")
    os.environ["CHAMPDF_ADMIN_TOKEN"] = ADMIN["X-Admin-Token"]
    os.environ["SIGN_ADMIN_NAME"] = "IT Admin"
    os.environ["SIGN_ADMIN_EMAIL"] = "it@example.org"
    os.environ["CHAMPDF_ORG_SIGN_P12_B64"] = base64.b64encode(
        make_p12("Champions Group Document Signing", "Champion InfoMetrics Private Limited", "orgpw")
    ).decode()
    os.environ["CHAMPDF_ORG_SIGN_P12_PASSWORD"] = "orgpw"
    os.environ.pop("CLERK_ISSUER", None)

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from sign import org_sign, store
    from sign.router import router

    store.init_sign_db()
    org_sign.reset_for_tests()
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def validate(pdf: bytes, strict: bool = True):
    from pyhanko.pdf_utils.reader import PdfFileReader
    from pyhanko.sign.validation import validate_pdf_signature

    r = PdfFileReader(io.BytesIO(pdf), strict=strict)
    return [(s.field_name, validate_pdf_signature(s)) for s in r.embedded_signatures]


def test_status_never_leaks_the_key(client):
    res = client.get("/api/sign/org-sign/status", headers=ADMIN)
    assert res.status_code == 200
    body = res.json()
    assert body["configured"] and body["can_sign"]
    assert body["certificate"]["organization"] == "Champion InfoMetrics Private Limited"
    raw = json.dumps(body)
    assert "p12" not in raw.lower() and os.environ["CHAMPDF_ORG_SIGN_P12_B64"][:40] not in raw


def test_admin_signs_and_existing_signature_survives(client):
    from pdf_signer import sign_pdf

    counterparty = asyncio.run(
        sign_pdf(blank_pdf(), make_p12("Alex Example", "Example Counterparty Ltd", "cp"), "cp", field_name="Counterparty",
                 visible=True, page=1, box=(72, 600, 180, 60))
    )
    placements = [{"page": 1, "x": 320, "y": 600, "width": 180, "height": 60},
                  {"page": 2, "x": 320, "y": 100, "width": 180, "height": 60}]
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("msa.pdf", counterparty, "application/pdf")},
        data={"placements": json.dumps(placements), "reason": "Executed for Champion InfoMetrics", "location": "Bengaluru"},
    )
    assert res.status_code == 200, res.text
    sigs = validate(res.content)
    assert len(sigs) == 3
    for name, st in sigs:
        assert st.intact and st.valid, name
    ours = [st for n, st in sigs if n.startswith("ChampionsGroup_")]
    assert len(ours) == 2

    from pyhanko.pdf_utils.reader import PdfFileReader

    reasons = [s.sig_object.get("/Reason") for s in PdfFileReader(io.BytesIO(res.content)).embedded_signatures]
    assert any("Applied by IT Admin" in str(r) for r in reasons)

    log = client.get("/api/sign/admin/org-sign-log", headers=ADMIN).json()["items"]
    assert log and log[0]["file"] == "msa.pdf" and log[0]["pages"] == [1, 2]


def test_members_cannot_sign():
    from sign import org_sign
    from sign.auth import Sender

    member = Sender(user_id="u1", email="m@example.org", name="Member", org_id=None, role="member")
    assert org_sign.status_for(member)["can_sign"] is False
    with pytest.raises(org_sign.OrgSignError) as e:
        asyncio.run(org_sign.sign_as_org(blank_pdf(), "x.pdf", [{"page": 1, "x": 1, "y": 1, "width": 100, "height": 40}],
                                         member, None, None))
    assert e.value.status == 403


def test_superadmin_outranks_admin():
    from sign.auth import Sender

    s = Sender(user_id="u2", email=None, name="Super", org_id=None, role="superadmin")
    assert s.is_admin and s.at_least("admin")


def test_bad_placements_are_rejected(client):
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
        data={"placements": "[]"},
    )
    assert res.status_code == 400


def _clerk_as(monkeypatch, claims):
    """Make every Bearer token verify to `claims` (signature already checked)."""
    import clerk_auth

    monkeypatch.setenv("CLERK_ISSUER", "https://clerk.example.org")
    monkeypatch.setenv("SIGN_SENDER_EMAIL_DOMAINS", "example.org")
    monkeypatch.setattr(clerk_auth, "clerk_configured", lambda: True)
    monkeypatch.setattr(clerk_auth, "verify_clerk_token", lambda token: dict(claims))
    return {"Authorization": "Bearer t"}


def _status_and_sign(client, headers):
    status = client.get("/api/sign/org-sign/status", headers=headers)
    assert status.status_code == 200, status.text
    signed = client.post(
        "/api/sign/org-sign",
        headers=headers,
        files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
        data={"placements": json.dumps([{"page": 1, "x": 72, "y": 600, "width": 180, "height": 60}])},
    )
    return status.json()["can_sign"], signed.status_code


BASE_CLAIMS = {"sub": "user_1", "email": "pat@example.org", "name": "Pat Example"}


def test_admin_of_self_created_org_is_refused(client, monkeypatch):
    claims = {**BASE_CLAIMS, "org_id": "org_own", "org_role": "org:admin", "o": {"id": "org_own", "rol": "admin"}}
    can, code = _status_and_sign(client, _clerk_as(monkeypatch, claims))
    assert (can, code) == (False, 403)


def test_forged_client_claims_are_ignored(client, monkeypatch):
    # unsafe_metadata is writable by the user from the browser
    claims = {**BASE_CLAIMS, "unsafe_metadata": {"champdf_sign_role": "superadmin"}, "public_metadata": "admin"}
    can, code = _status_and_sign(client, _clerk_as(monkeypatch, claims))
    assert (can, code) == (False, 403)


def test_server_set_role_may_sign(client, monkeypatch):
    claims = {**BASE_CLAIMS, "public_metadata": {"champdf_sign_role": "admin"}}
    can, code = _status_and_sign(client, _clerk_as(monkeypatch, claims))
    assert (can, code) == (True, 200)


def test_server_role_off_the_allowed_domain_is_refused(client, monkeypatch):
    claims = {**BASE_CLAIMS, "email": "pat@elsewhere.example", "public_metadata": {"champdf_sign_role": "admin"}}
    res = client.get("/api/sign/org-sign/status", headers=_clerk_as(monkeypatch, claims))
    assert res.status_code == 403


@pytest.mark.parametrize("bad", ["Infinity", "NaN", "-Infinity"])
def test_non_finite_placements_are_rejected(client, bad):
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
        data={"placements": f'[{{"page": 1, "x": {bad}, "y": 600, "width": 180, "height": 60}}]'},
    )
    assert res.status_code == 400, res.text


def test_page_past_the_end_is_rejected(client):
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
        data={"placements": json.dumps([{"page": 5, "x": 72, "y": 600, "width": 180, "height": 60}])},
    )
    assert res.status_code == 400 and "out of range" in res.text


def test_unexpected_error_is_a_clean_500(client, monkeypatch):
    from sign import org_sign

    async def boom(*a, **k):
        raise RuntimeError("secret internals /srv/key.p12")

    monkeypatch.setattr(org_sign, "sign_as_org", boom)
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
        data={"placements": json.dumps([{"page": 1, "x": 72, "y": 600, "width": 180, "height": 60}])},
    )
    assert res.status_code == 500 and "internals" not in res.text


def test_log_limit_is_clamped(client):
    # earlier tests in this module wrote at least two entries; 0 used to mean "all"
    items = client.get("/api/sign/admin/org-sign-log?limit=0", headers=ADMIN).json()["items"]
    assert len(items) == 1


def test_log_tail_reads_only_the_end(tmp_path):
    from sign import org_sign

    log = tmp_path / "log.jsonl"
    log.write_text("".join(json.dumps({"n": i, "pad": "x" * 300}) + "\n" for i in range(1000)))
    tail = org_sign._tail_lines(log, 3)
    assert [json.loads(line)["n"] for line in tail] == [997, 998, 999]
    assert org_sign._tail_lines(log, 5000)[0].startswith('{"n": 0,')  # more than the file holds


def pillow_pdf() -> bytes:
    """A PDF from Pillow's writer, which puts generation 65536 on the xref
    free-list head. pyHanko's strict reader refuses it; signing must not."""
    from PIL import Image

    buf = io.BytesIO()
    pages = [Image.new("RGB", (612, 792), "white") for _ in range(2)]
    pages[0].save(buf, format="PDF", save_all=True, append_images=pages[1:])
    data = buf.getvalue()
    assert b"65536 f" in data  # the quirk this test is about
    return data


def test_pillow_made_pdf_can_be_signed(client):
    res = client.post(
        "/api/sign/org-sign",
        headers=ADMIN,
        files={"file": ("scan.pdf", pillow_pdf(), "application/pdf")},
        data={"placements": json.dumps([{"page": 2, "x": 72, "y": 72, "width": 180, "height": 60}])},
    )
    assert res.status_code == 200, res.text
    sigs = validate(res.content, strict=False)  # the file's own quirk is still there
    assert len(sigs) == 1
    assert sigs[0][1].intact and sigs[0][1].valid

    from pdf_signer import verify_pdf

    report = asyncio.run(verify_pdf(res.content))
    assert report["signatures"] and report["signatures"][0]["intact"], report


def test_superadmin_only_setting_refuses_admins(client, monkeypatch):
    from sign import org_sign
    from sign.auth import Sender

    monkeypatch.setenv("CHAMPDF_ORG_SIGN_ROLE", "superadmin")
    admin = Sender(user_id="a", email=None, name="A", org_id=None, role="admin", server_role="admin")
    sup = Sender(user_id="s", email=None, name="S", org_id=None, role="admin", server_role="superadmin")
    assert org_sign.can_org_sign(admin) is False
    assert org_sign.can_org_sign(sup) is True
    monkeypatch.setenv("CHAMPDF_ORG_SIGN_ROLE", "member")  # can never be lowered below admin
    member = Sender(user_id="m", email=None, name="M", org_id=None, role="member", server_role="member")
    assert org_sign.required_role() == "admin" and org_sign.can_org_sign(member) is False


def test_unconfigured_server_hides_it(client, monkeypatch):
    from sign import org_sign

    monkeypatch.delenv("CHAMPDF_ORG_SIGN_P12_B64")
    org_sign.reset_for_tests()
    try:
        body = client.get("/api/sign/org-sign/status", headers=ADMIN).json()
        assert body["configured"] is False and body["can_sign"] is False
        res = client.post(
            "/api/sign/org-sign",
            headers=ADMIN,
            files={"file": ("a.pdf", blank_pdf(1), "application/pdf")},
            data={"placements": json.dumps([{"page": 1, "x": 72, "y": 600, "width": 180, "height": 60}])},
        )
        assert res.status_code == 503
    finally:
        org_sign.reset_for_tests()
