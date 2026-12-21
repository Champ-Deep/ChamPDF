# Champions Group organisation signature

One company certificate that admins and super admins can apply from **Sign PDF**.
The private key lives only in the backend's environment. Browsers send the PDF
and the box positions; the server signs with pyHanko and returns the file.

## Set up (IT)

0. Get the certificate as a `.p12` (also called `.pfx`) with its password. For
   contracts with outside parties, buy an organisation certificate (see Trust
   below). For an internal start, IT can make a self-signed one on their own
   machine, never on a shared drive:

   ```sh
   openssl req -x509 -newkey rsa:3072 -sha256 -days 730 -nodes \
     -subj "/CN=Champions Group Document Signing/O=Champions Group" \
     -addext "basicConstraints=critical,CA:FALSE" \
     -addext "keyUsage=critical,digitalSignature,nonRepudiation" \
     -keyout org-key.pem -out org-cert.pem
   openssl pkcs12 -export -inkey org-key.pem -in org-cert.pem -out org.p12
   base64 -w0 org.p12 > org.p12.b64   # macOS: base64 -i org.p12 -o org.p12.b64
   rm org-key.pem                     # the key now lives only inside org.p12
   ```

   Use OpenSSL 3 (on a Mac, Homebrew's `openssl@3`, not the built-in
   LibreSSL, whose older `.p12` format the server may not open). The two
   `-addext` lines stop the certificate from being usable to issue other
   certificates. Run this on an encrypted disk, since `rm` does not wipe the
   key file. Keep `org.p12` and its password in the team's password manager,
   and delete `org.p12.b64` once it is pasted into the backend's variables.

1. Add these variables to the **backend** service only: the Python API that
   answers `/api/sign/*` (Railway variables today, or the secrets of whatever
   host runs the backend after a move, such as Cloudflare). Never to the
   frontend build or Pages project, the repo, email or chat.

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
