# Champions Group organisation signature

One company certificate that admins and super admins can apply from **Sign PDF**.
The private key lives only in the backend's environment. Browsers send the PDF
and the box positions; the server signs with pyHanko and returns the file.

## Set up (IT)

1. Add these variables to the **backend** service only (Railway variables, or
   the server's `.env`). Never to the frontend build, the repo, email or chat.

   | Variable                        | Value                                                 |
   | ------------------------------- | ----------------------------------------------------- |
   | `CHAMPDF_ORG_SIGN_P12_B64`      | base64 of the `.p12`, one line (`base64 -w0 org.p12`) |
   | `CHAMPDF_ORG_SIGN_P12_PASSWORD` | the `.p12` password                                   |
   | `CHAMPDF_ORG_SIGN_DISPLAY_NAME` | name on the visible stamp, e.g. `"Champions Group"`   |
   | `CHAMPDF_ORG_SIGN_ROLE`         | `admin` (admins and super admins) or `superadmin`     |

2. Redeploy the backend. `GET /api/sign/org-sign/status` (signed in) reports
   `configured: true` and the certificate subject and expiry. It never returns
   the key.

3. Give people the role. Only `public_metadata.champdf_sign_role` counts for
   the organisation signature: set it to `admin` or `superadmin` in the Clerk
   dashboard (or from the server). Users cannot write public metadata. The
   Clerk session token template must include
   `"public_metadata": "{{user.public_metadata}}"`, otherwise nobody can sign.
   - A Clerk organisation role (`org:admin`) never grants it: anyone can
     create their own organisation and be its admin.
   - The email domain list (`SIGN_SENDER_EMAIL_DOMAINS`) still applies on
     top, it is not a substitute.
   - `X-Admin-Token` (server to server) may sign.

## Using it

Open **Sign PDF**, load the document, and click **Add Champions Group
signature** (shown only to people allowed to use it). Place the box like any
other field, as many as needed, then save. The server applies one signature per box.

- Signing is incremental, so existing signatures on the PDF (a counterparty's,
  or ours) stay valid.
- The signature's Reason names the person who applied it, and every use is
  appended to `<sign data dir>/org-sign-log.jsonl` (who, when, file, pages,
  SHA-256 in and out). Admins can read it at `GET /api/sign/admin/org-sign-log`.

## Trust

A self-signed company certificate gives tamper evidence: any later change
shows up. Acrobat lists the signer as "unknown" until the reader trusts the
certificate (Preferences, Signatures, Identities & Trusted Certificates). For
contracts with outside parties, replace it with an organisation certificate
from a CA on the Adobe Approved Trust List (in India, a Class 3 organisation
DSC from a licensed CA). Swapping is just new values for the two variables.

## Rotating or revoking

If the `.p12` or its password may have leaked, generate a new one, replace both
variables and redeploy. Documents signed before keep validating against the
old certificate; anything signed with the leaked key after that date should be
treated as suspect.
