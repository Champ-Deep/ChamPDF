# ChamPDF: move fully onto Cloudflare

Goal: front end and back end both on Cloudflare. Nothing on Railway, no Vercel.

## Where things run today (checked 11 Dec 2026)

| Piece | Where | Evidence |
| --- | --- | --- |
| champdf.com | Railway (frontend + nginx + its own backend service) | apex A record 153.52.255.104 (not proxied), www CNAME fuvp7rng.up.railway.app; Railway deploy statuses on main |
| cham-pdf.vercel.app | Vercel project `cham-pdf`, rewrites /api to the VPS backend | vercel.json, Vercel status on main |
| VPS backend | Coolify on Deepify, champdf-api.64.227.154.215.sslip.io | docs/DEPLOYMENT.md, /health answers healthy |
| Hosted MCP | Railway service `champdf-mcp` | railway.toml |
| Cloudflare | DNS for champdf.com (Cloudflare nameservers), R2 bucket `champdf-wasm`. No ChamPDF Worker. | dashboard listing |

## Target

```
champdf.com ──> Worker "champdf"  (static site from dist + /api, /docs, /openapi.json proxy, /s/<token>)
                   │ service binding API (no public hop)
                   ▼
                Worker "champdf-api" ──> Durable Object ──> Container (backend/Dockerfile, standard-4)
                   │                                          │ outbound handlers
                   ├── D1 champdf-prod (API keys, usage)  <───┘
                   ├── R2 champdf-files-prod (scratch)
                   └── /api/sign/* ──> SIGN_ORIGIN (see "Sign" below)
```

Preview is the same shape with `champdf-preview`, `champdf-api-preview`, D1 `champdf-preview`, R2 `champdf-files-preview`.
The backend Workers have `workers_dev: false` and no routes, so they are reachable only through the site Worker
(`ACCESS_MODE: binding-only`, enforced by `cloudflare/containers/scripts/check-config.mjs`).

Created in the Cloudflare account on 11 Dec 2026: D1 `champdf-preview`, D1 `champdf-prod`, R2 `champdf-files-preview`,
R2 `champdf-files-prod`. All empty; migrations run from the deploy workflow.

## One-time setup (owner)

1. Workers Paid plan on the Cloudflare account (Containers are not on the free plan). Billing: $5 a month base,
   plus Containers usage while instances run. Instances sleep after 10 idle minutes.
2. A Cloudflare API token (My Profile > API Tokens > Create) with: Workers Scripts edit, Workers Containers edit,
   D1 edit, Workers R2 Storage edit, Account Settings read. Add it in GitHub, repo Settings > Secrets and variables >
   Actions, as `CLOUDFLARE_API_TOKEN`, and the account id as `CLOUDFLARE_ACCOUNT_ID`.
3. Provider keys on the backend Worker, copied from the Coolify app's environment, once per env
   (run in `cloudflare/containers`, value pasted at the prompt):
   `npx wrangler secret put GROQ_API_KEY --env preview` and the same for whichever of these are set today:
   `GEMINI_API_KEY`, `REPLICATE_API_TOKEN`, `VIDEO_GPU_PROVIDER`, `OPENROUTER_API_KEY`, `CLERK_ISSUER`,
   `CLERK_JWKS_URL`, `CLERK_SECRET_KEY`, `CHAMPDF_API_KEY_EMAIL_DOMAINS`, `ALLOWED_ORIGINS`, `TREG_*`,
   `CHAMPDF_ORG_SIGN_*`, `CHAMPBEAM_API_*`. The full list is `PASSTHROUGH` in `cloudflare/containers/src/index.ts`.
   Unset ones simply show as off in `/api/capabilities`.

## Preview

Push to any `cloudflare/**` branch, or run Actions > Cloudflare deploy with env=preview. The workflow:
tests and config gate, D1 migrations, backend deploy (image built from backend/Dockerfile), internal tokens,
site build and deploy, LibreOffice runtime to R2, then two smoke runs against the preview URL:

- `scripts/smoke/api_smoke.py`: home page, capabilities, OpenAPI, key issued in D1 and seen on every instance,
  PDF to text, PDF info, merge, Office to PDF, OCR, background removal, PAdES sign and verify, e-signature status,
  revoked key refused.
- `scripts/smoke/tool_smoke.py`: every tool page in headless Chromium with valid, empty, corrupt, password and
  large files.

Both results are uploaded as the `smoke-preview-<sha>` artifact.

## Sign (e-signature) storage

Sign writes legal records and its store needs multi-statement transactions that D1 does not offer
(cloudflare/containers/REPORT.md). Until that store is ported, the Worker forwards `/api/sign/*` to `SIGN_ORIGIN`,
set to the Coolify backend. That keeps Sign off Railway. Moving Sign onto Cloudflare too means porting
`backend/sign/store.py` and `service.py` to Durable Object storage (card P2-SIGN).

Before cutover, check whether the Railway backend holds Sign documents (`/app/data/sign` on its volume). If it does,
copy them to the Coolify backend's volume first, or signer links sent from champdf.com stop resolving.

## Cutover (each step needs the owner's yes)

1. Preview smoke passes and the owner has clicked through the preview.
2. Merge the polish work and this branch to main (or deploy production from this branch).
3. Freeze key issuance on whichever backend issues keys today, export keys with
   `cloudflare/containers/scripts/export-keys.py`, import into D1 `champdf-prod`, compare
   (cloudflare/containers/DEPLOY.md section 5).
4. Actions > Cloudflare deploy > env=production. This deploys Workers `champdf-api` and `champdf`, no domain yet.
5. Workers & Pages > champdf > Settings > Domains & Routes > add custom domains `champdf.com` and `www.champdf.com`.
   Cloudflare replaces the apex A record and the www CNAME to Railway. TTL is 300 s, so traffic moves within minutes.
6. Point the hosted MCP and any API clients at `https://champdf.com` (llms.txt already tells clients to read the base URL there).
7. Watch for a day: `/api/capabilities`, Workers logs, Containers metrics.
8. Remove the old hosts:
   - Vercel: project `cham-pdf` > Settings > Advanced > Delete Project, then GitHub > Settings > Applications >
     Vercel > remove access to this repo.
   - Railway: delete the ChamPDF project (services ChamPDF, champdf-backend, champdf-mcp) after copying any volume
     data you want to keep.
   - Repo: delete `vercel.json`, `railway.toml`, `docker-compose.railway.yml`, `Dockerfile.frontend`,
     `backend/Dockerfile.railway`, `nginx.railway.conf.template` in one commit.
   - Coolify: keep the ChamPDF app only while it serves Sign (`SIGN_ORIGIN`).

## Rollback

Remove the custom domains from the `champdf` Worker and restore the two DNS records (apex A 153.52.255.104,
www CNAME fuvp7rng.up.railway.app) while Railway still exists. Keys issued on D1 after cutover are not copied back.
