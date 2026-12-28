"""
Certificate of completion for the Champions Group signature.

A page appended to the document before it is signed, so the signature covers
it: the audit trail is part of the signed bytes, and changing it afterwards
breaks the signature like any other edit. It records what was signed (name,
pages, SHA-256 of the file as received), with which certificate, who applied
it and from where, and when.

Only used when the incoming PDF carries no signatures yet. Appending a page to
a PDF that is already signed would be a change those earlier signatures
report, so in that case the same record goes in the server log and the
response headers instead.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import List, Optional, Tuple


@dataclass
class AuditRecord:
    audit_id: str
    document_name: str
    document_pages: int
    sha256_in: str
    signed_at: datetime
    entity: str
    certificate_subject: str
    certificate_issuer: str
    certificate_serial: str
    certificate_sha256: str
    certificate_valid_until: str
    self_signed: bool
    applied_by: str
    auth_method: str
    client_ip: Optional[str]
    client: Optional[str]
    reason: str
    location: Optional[str]
    timestamp_authority: Optional[str]
    locked: bool
    signature_pages: List[int] = field(default_factory=list)

    def rows(self) -> List[Tuple[str, str]]:
        when = self.signed_at.strftime("%d %b %Y, %H:%M:%S UTC")
        return [
            ("Audit ID", self.audit_id),
            ("Document", self.document_name),
            ("Pages signed", f"{self.document_pages} (this page added as page {self.document_pages + 1})"),
            ("Document SHA-256 (as received)", self.sha256_in),
            ("Signed for", self.entity),
            ("Signature placed on page", ", ".join(str(p) for p in self.signature_pages) or "-"),
            ("Applied by", self.applied_by),
            ("Authenticated with", self.auth_method),
            ("Client IP", self.client_ip or "not recorded"),
            ("Client", self.client or "not recorded"),
            ("Signed at", when),
            ("Reason", self.reason),
            ("Location", self.location or "-"),
            ("Certificate subject", self.certificate_subject),
            ("Certificate issuer", self.certificate_issuer + (" (self-signed)" if self.self_signed else "")),
            ("Certificate serial", self.certificate_serial),
            ("Certificate SHA-256", self.certificate_sha256),
            ("Certificate valid until", self.certificate_valid_until),
            (
                "Trusted timestamp",
                f"RFC 3161, {self.timestamp_authority}" if self.timestamp_authority else "none (server clock only)",
            ),
            (
                "Document lock",
                "Certified, no changes allowed: any later edit is flagged by Acrobat and ChamPDF Verify"
                if self.locked
                else "Approval signature: later changes are reported by Acrobat and ChamPDF Verify",
            ),
        ]


def append_audit_page(pdf_bytes: bytes, record: AuditRecord) -> bytes:
    """Return the PDF with a certificate-of-completion page at the end."""
    import fitz

    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        last = doc[-1].rect if doc.page_count else fitz.paper_rect("a4")
        width, height = max(last.width, 420), max(last.height, 595)
        page = doc.new_page(width=width, height=height)
        margin = 48
        y = margin + 8
        page.insert_text((margin, y), "Certificate of completion", fontsize=18, fontname="hebo")
        y += 22
        page.insert_text(
            (margin, y),
            f"Digitally signed as {record.entity} with ChamPDF",
            fontsize=10,
            fontname="helv",
            color=(0.3, 0.3, 0.3),
        )
        y += 14
        page.draw_line((margin, y), (width - margin, y), color=(0.75, 0.75, 0.75), width=0.6)
        y += 14

        label_w = 170
        value_w = width - 2 * margin - label_w
        for label, value in record.rows():
            # Wrap long values (hashes) by characters so nothing runs off the page.
            chars = max(20, int(value_w / 4.6))
            lines = [value[i : i + chars] for i in range(0, len(value), chars)] or ["-"]
            if y + 12 * len(lines) > height - margin - 60:
                break  # never overflow; the log keeps the full record
            page.insert_text((margin, y), label, fontsize=8.5, fontname="hebo", color=(0.2, 0.2, 0.2))
            for line in lines:
                page.insert_text((margin + label_w, y), line, fontsize=8.5, fontname="cour")
                y += 12
            y += 4

        note = (
            "This page was added before signing, so the digital signature covers it. "
            "Check the signature in Adobe Acrobat (Signature Panel) or ChamPDF Verify: "
            "if this page or any other part of the document was changed after signing, "
            "the check reports it."
        )
        page.insert_textbox(
            fitz.Rect(margin, height - margin - 50, width - margin, height - margin),
            note,
            fontsize=8,
            fontname="helv",
            color=(0.35, 0.35, 0.35),
        )
        return doc.tobytes(garbage=1, deflate=True)
    finally:
        doc.close()
