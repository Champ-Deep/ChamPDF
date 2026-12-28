"""
Champions Group organisation signature ("sign as the company").

One certificate, held only on the server, that admins and super admins can
apply to any PDF from the Sign PDF editor. The private key never leaves the
server: browsers send the PDF and the box positions, the server signs with
pyHanko and returns the signed file.

Configuration (environment, never committed; see docs/sign/org-signing.md):

    CHAMPDF_ORG_SIGN_P12_B64       base64 of the .p12 / .pfx
    CHAMPDF_ORG_SIGN_P12_PASSWORD  its password
    CHAMPDF_ORG_SIGN_ROLE          minimum role allowed to sign (default: admin)
    CHAMPDF_ORG_SIGN_DISPLAY_NAME  name drawn on the visible stamp (default: the
                                   certificate's organisation or common name)

Signing is incremental, so signatures already on the PDF (a counterparty's,
or an earlier one of ours) stay valid. Every use is appended to
<data dir>/org-sign-log.jsonl with who, when, the file name and the input and
output SHA-256, and the person who applied the signature is named in the
signature's Reason field so the PDF itself records it.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from .auth import ROLE_RANK, Sender
from .store import data_dir

logger = logging.getLogger(__name__)

MAX_PLACEMENTS = 20


class OrgSignError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class OrgIdentity:
    p12: bytes
    passphrase: str
    subject: str
    organization: Optional[str]
    not_after: str
    expired: bool
    self_signed: bool
    fingerprint: str
    issuer: str = ""
    serial: str = ""

    def public(self) -> Dict[str, Any]:
        return {
            "subject": self.subject,
            "organization": self.organization,
            "not_after": self.not_after,
            "expired": self.expired,
            "self_signed": self.self_signed,
            "sha256": self.fingerprint,
        }


_cache: Optional[OrgIdentity] = None
_cache_key: Optional[str] = None


def required_role() -> str:
    role = os.environ.get("CHAMPDF_ORG_SIGN_ROLE", "admin").strip() or "admin"
    return role if role in ("admin", "superadmin") else "admin"  # never lower


def can_org_sign(sender: Sender) -> bool:
    """Only the server-set role counts: Clerk org_role (from an org the user
    may have created) never does, and the email domain gate is applied
    earlier, in require_sender, as an extra condition."""
    return ROLE_RANK.get(sender.server_role, 0) >= ROLE_RANK[required_role()]


def load_identity() -> Optional[OrgIdentity]:
    """The configured organisation certificate, or None when not set up."""
    global _cache, _cache_key
    b64 = os.environ.get("CHAMPDF_ORG_SIGN_P12_B64", "").strip()
    pw = os.environ.get("CHAMPDF_ORG_SIGN_P12_PASSWORD", "")
    if not b64:
        return None
    key = hashlib.sha256((b64 + "\0" + pw).encode()).hexdigest()
    if _cache is not None and _cache_key == key:
        return _cache

    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.x509.oid import NameOID

    try:
        p12 = base64.b64decode("".join(b64.split()), validate=True)
        _key, cert, _extra = pkcs12.load_key_and_certificates(p12, pw.encode("utf-8"))
    except Exception as e:  # noqa: BLE001
        raise OrgSignError(
            "The organisation certificate in CHAMPDF_ORG_SIGN_P12_B64 could not be opened "
            "(check the base64 value and CHAMPDF_ORG_SIGN_P12_PASSWORD).",
            503,
        ) from e
    if cert is None or _key is None:
        raise OrgSignError("The organisation PKCS#12 must contain a private key and a certificate.", 503)

    cn = cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    org = cert.subject.get_attributes_for_oid(NameOID.ORGANIZATION_NAME)
    not_after = getattr(cert, "not_valid_after_utc", None) or cert.not_valid_after.replace(tzinfo=timezone.utc)
    fp = cert.fingerprint(hashes.SHA256()).hex(":").upper()
    _cache = OrgIdentity(
        p12=p12,
        passphrase=pw,
        subject=cn[0].value if cn else cert.subject.rfc4514_string(),
        organization=org[0].value if org else None,
        not_after=not_after.isoformat(),
        expired=not_after < datetime.now(timezone.utc),
        self_signed=cert.issuer == cert.subject,
        fingerprint=fp,
        issuer=cert.issuer.rfc4514_string(),
        serial=format(cert.serial_number, "X"),
    )
    _cache_key = key
    return _cache


def reset_for_tests() -> None:
    global _cache, _cache_key
    _cache, _cache_key = None, None


def status_for(sender: Sender) -> Dict[str, Any]:
    try:
        ident = load_identity()
        error = None
    except OrgSignError as e:
        ident, error = None, str(e)
    role = required_role()
    return {
        "configured": ident is not None,
        "error": error,
        "can_sign": ident is not None and not ident.expired and can_org_sign(sender),
        "required_role": role,
        "role": sender.server_role,
        "certificate": ident.public() if ident else None,
        "display_name": display_name(ident) if ident else None,
    }


def display_name(ident: OrgIdentity) -> str:
    return (
        os.environ.get("CHAMPDF_ORG_SIGN_DISPLAY_NAME", "").strip()
        or ident.organization
        or ident.subject
    )


def parse_placements(raw: str) -> List[Dict[str, float]]:
    """[{page (1-based), x, y, width, height}] in PDF points, origin bottom-left."""
    try:
        items = json.loads(raw or "[]")
    except json.JSONDecodeError as e:
        raise OrgSignError("placements must be a JSON array") from e
    if not isinstance(items, list) or not items:
        raise OrgSignError("Place at least one signature box.")
    if len(items) > MAX_PLACEMENTS:
        raise OrgSignError(f"At most {MAX_PLACEMENTS} signature boxes per document.")
    out = []
    for i, it in enumerate(items):
        try:
            p = {k: float(it[k]) for k in ("page", "x", "y", "width", "height")}
        except (KeyError, TypeError, ValueError) as e:
            raise OrgSignError(f"placement {i + 1} needs page, x, y, width and height") from e
        if not all(math.isfinite(v) for v in p.values()):
            raise OrgSignError(f"placement {i + 1} has a number that is not finite")
        if p["page"] < 1 or p["width"] < 20 or p["height"] < 10:
            raise OrgSignError(f"placement {i + 1} is too small or on an invalid page")
        out.append(p)
    return out


def _log(entry: Dict[str, Any]) -> None:
    try:
        path = data_dir() / "org-sign-log.jsonl"
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError as e:  # the signature itself still names who applied it
        logger.warning("could not write org-sign log: %s", e)


async def sign_as_org(
    pdf_bytes: bytes,
    filename: str,
    placements: List[Dict[str, float]],
    sender: Sender,
    reason: Optional[str],
    location: Optional[str],
    timestamp: bool = False,
    certify: bool = False,
    log_extra: Optional[Dict[str, Any]] = None,
) -> bytes:
    from pdf_signer import SignError, default_tsa_url, sign_pdf

    ident = load_identity()
    if ident is None:
        raise OrgSignError("The Champions Group certificate is not configured on this server.", 503)
    if ident.expired:
        raise OrgSignError("The Champions Group certificate has expired. Ask IT to install the renewed one.", 503)
    if not can_org_sign(sender):
        raise OrgSignError(f"Signing as Champions Group requires the {required_role()} role.", 403)
    if not pdf_bytes.startswith(b"%PDF"):
        raise OrgSignError("That file is not a PDF.")

    who = sender.name + (f" <{sender.email}>" if sender.email else "")
    base_reason = (reason or "Signed on behalf of Champions Group").strip()[:160]
    full_reason = f"{base_reason}. Applied by {who}"[:300]
    name = display_name(ident)
    tsa = default_tsa_url() if timestamp else None

    data = pdf_bytes
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    try:
        for i, p in enumerate(placements, 1):
            data = await sign_pdf(
                data,
                ident.p12,
                ident.passphrase,
                field_name=f"ChampionsGroup_{stamp}_{i}",
                reason=full_reason,
                location=(location or "").strip()[:120] or None,
                tsa_url=tsa,
                visible=True,
                page=int(p["page"]),
                box=(p["x"], p["y"], p["width"], p["height"]),
                signature_name=name,
                certify=certify and i == 1,
            )
    except SignError as e:
        if tsa and "contacting timestamp service" in str(e).lower():
            raise OrgSignError(
                f"The trusted timestamp server ({tsa}) did not answer, so nothing was signed. "
                "Try again, or sign without a timestamp (timestamp=false).",
                502,
            ) from e
        raise OrgSignError(str(e)) from e

    _log(
        {
            "at": datetime.now(timezone.utc).isoformat(),
            "user_id": sender.user_id,
            "email": sender.email,
            "name": sender.name,
            "role": sender.role,
            "file": filename[:200],
            "pages": [int(p["page"]) for p in placements],
            "sha256_in": hashlib.sha256(pdf_bytes).hexdigest(),
            "sha256_out": hashlib.sha256(data).hexdigest(),
            "certificate": ident.fingerprint,
            "timestamp_authority": tsa,
            "certified": certify,
            **(log_extra or {}),
        }
    )
    return data


def _one_line(text: str) -> str:
    """Caller-supplied text for the audit page and the signature: control
    characters (newlines included) become spaces, so a value can never draw
    extra rows on the certificate of completion."""
    return " ".join("".join(ch if ch.isprintable() else " " for ch in text).split())


def existing_signature_count(pdf_bytes: bytes) -> int:
    from pdf_signer import SignError, _open_pdf
    from pyhanko.pdf_utils.reader import PdfFileReader

    try:
        reader = _open_pdf(PdfFileReader, pdf_bytes)
    except SignError:
        raise
    except Exception as e:  # noqa: BLE001
        raise OrgSignError(f"Could not read that PDF: {e}") from e
    return len(list(reader.embedded_signatures))


async def sign_with_audit(
    pdf_bytes: bytes,
    filename: str,
    placement: Dict[str, float],
    sender: Sender,
    *,
    reason: Optional[str],
    location: Optional[str],
    timestamp: bool,
    lock: bool,
    audit_page: bool,
    auth_method: str,
    client_ip: Optional[str],
    client: Optional[str],
) -> tuple[bytes, Dict[str, Any]]:
    """The full flow for agents (MCP): certificate of completion appended,
    one Champions Group signature, optionally certifying (no later changes
    allowed) and timestamped. Returns the signed PDF and the audit record."""
    import uuid

    import fitz

    from pdf_signer import SignError, default_tsa_url

    from .audit_page import AuditRecord, append_audit_page

    ident = load_identity()
    if ident is None:
        raise OrgSignError("The Champions Group certificate is not configured on this server.", 503)
    if not can_org_sign(sender):
        raise OrgSignError(f"Signing as Champions Group requires the {required_role()} role.", 403)
    if not pdf_bytes.startswith(b"%PDF"):
        raise OrgSignError("That file is not a PDF.")
    try:
        prior = existing_signature_count(pdf_bytes)
    except SignError as e:
        raise OrgSignError(str(e)) from e
    if prior and lock:
        raise OrgSignError(
            "This PDF is already signed, so it cannot be locked (certified) now. "
            "Send lock=false to add the Champions Group signature as an approval signature."
        )
    try:
        with fitz.open(stream=pdf_bytes, filetype="pdf") as d:
            pages = d.page_count
    except Exception as e:  # noqa: BLE001
        raise OrgSignError(f"Could not read that PDF: {e}") from e
    page = int(placement["page"])
    if page == -1:
        page = pages
        placement = {**placement, "page": float(page)}
    if not 1 <= page <= pages:
        raise OrgSignError(f"page {page} is out of range (document has {pages} pages)")

    audit_id = uuid.uuid4().hex
    who = _one_line(sender.name + (f" <{sender.email}>" if sender.email else ""))
    filename = _one_line(filename or "document.pdf")
    reason = _one_line(reason or "")
    location = _one_line(location or "")
    client = _one_line(client or "")
    tsa = default_tsa_url() if timestamp else None
    record = AuditRecord(
        audit_id=audit_id,
        document_name=(filename or "document.pdf")[:200],
        document_pages=pages,
        sha256_in=hashlib.sha256(pdf_bytes).hexdigest(),
        signed_at=datetime.now(timezone.utc),
        entity=display_name(ident),
        certificate_subject=ident.subject + (f", {ident.organization}" if ident.organization else ""),
        certificate_issuer=ident.issuer,
        certificate_serial=ident.serial,
        certificate_sha256=ident.fingerprint,
        certificate_valid_until=ident.not_after,
        self_signed=ident.self_signed,
        applied_by=who,
        auth_method=auth_method,
        client_ip=client_ip,
        client=(client or "")[:160] or None,
        reason=(reason or "Signed on behalf of Champions Group").strip()[:160],
        location=(location or "").strip()[:120] or None,
        timestamp_authority=tsa,
        locked=lock,
        signature_pages=[page],
    )
    to_sign = pdf_bytes
    added_page = False
    if audit_page and not prior:
        to_sign = append_audit_page(pdf_bytes, record)
        added_page = True
    out = await sign_as_org(
        to_sign,
        filename,
        [placement],
        sender,
        record.reason,
        record.location,
        timestamp,
        certify=lock,
        log_extra={
            "audit_id": audit_id,
            "sha256_received": record.sha256_in,
            "auth_method": auth_method,
            "client_ip": client_ip,
            "client": record.client,
            "audit_page": added_page,
        },
    )
    summary = {
        "audit_id": audit_id,
        "sha256_received": record.sha256_in,
        "sha256_signed": hashlib.sha256(out).hexdigest(),
        "audit_page": added_page,
        "audit_page_skipped_reason": None if added_page else ("already signed" if prior else "not requested"),
        "certified": lock,
        "timestamp_authority": tsa,
        "certificate_sha256": ident.fingerprint,
        "self_signed_certificate": ident.self_signed,
    }
    return out, summary


def _tail_lines(path, limit: int) -> List[str]:
    """The last `limit` lines, reading backwards in blocks, not the whole file."""
    block, data = 64 * 1024, b""
    with path.open("rb") as fh:
        pos = fh.seek(0, os.SEEK_END)
        while pos > 0 and data.count(b"\n") <= limit:
            step = min(block, pos)
            pos -= step
            fh.seek(pos)
            data = fh.read(step) + data
    return data.decode("utf-8", errors="replace").splitlines()[-limit:]


def recent_log(limit: int = 200) -> List[Dict[str, Any]]:
    path = data_dir() / "org-sign-log.jsonl"
    if not path.exists():
        return []
    lines = _tail_lines(path, limit)
    out = []
    for line in reversed(lines):
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out
