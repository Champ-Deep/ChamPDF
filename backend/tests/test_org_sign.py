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
    os.environ["SIGN_ADMIN_EMAIL"] = "it@championsmail.com"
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


def validate(pdf: bytes):
    from pyhanko.pdf_utils.reader import PdfFileReader
    from pyhanko.sign.validation import validate_pdf_signature

    r = PdfFileReader(io.BytesIO(pdf))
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
        sign_pdf(blank_pdf(), make_p12("Gaurav Kumar", "YuVerse", "cp"), "cp", field_name="Counterparty",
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

    member = Sender(user_id="u1", email="m@championsmail.com", name="Member", org_id=None, role="member")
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
