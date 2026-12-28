/**
 * Client for the Champions Group organisation signature.
 *
 * The certificate and its private key live only on the server
 * (CHAMPDF_ORG_SIGN_P12_B64). This page sends the PDF and box positions, the
 * server signs and returns the file. Admins and super admins only.
 */

import { SIGN_API_BASE } from './sign-api.js';
import {
  clerkEnabled,
  getClerkSessionToken,
} from '../components/clerk-auth.js';
import { apiFetch, API_STATUS_TIMEOUT_MS } from './api-fetch.js';

export interface OrgSignStatus {
  configured: boolean;
  can_sign: boolean;
  required_role: string;
  role: string;
  display_name: string | null;
  error: string | null;
  certificate: {
    subject: string;
    organization: string | null;
    not_after: string;
    expired: boolean;
    self_signed: boolean;
  } | null;
}

export interface OrgPlacement {
  page: number; // 1-based
  x: number; // PDF points, origin bottom-left
  y: number;
  width: number;
  height: number;
}

async function authHeaders(): Promise<Record<string, string> | null> {
  try {
    const admin = sessionStorage.getItem('champdf:sign:admin-token');
    if (admin) return { 'X-Admin-Token': admin };
  } catch {
    /* storage blocked */
  }
  if (!clerkEnabled()) return null;
  const t = await getClerkSessionToken();
  return t ? { Authorization: `Bearer ${t}` } : null;
}

/** null when signed out, the backend is unreachable, or the user may not sign. */
export async function getOrgSignStatus(): Promise<OrgSignStatus | null> {
  const headers = await authHeaders();
  if (!headers) return null;
  try {
    const res = await apiFetch(
      `${SIGN_API_BASE}/api/sign/org-sign/status`,
      {
        headers,
        credentials: 'omit',
      },
      API_STATUS_TIMEOUT_MS
    );
    if (!res.ok) return null;
    return (await res.json()) as OrgSignStatus;
  } catch {
    return null;
  }
}

export async function signAsOrg(
  pdf: Uint8Array,
  filename: string,
  placements: OrgPlacement[],
  opts: { reason?: string; location?: string } = {}
): Promise<Uint8Array> {
  const headers = await authHeaders();
  if (!headers)
    throw new Error(
      'Sign in with an admin account to use the Champions Group signature.'
    );
  const form = new FormData();
  form.append(
    'file',
    new Blob([pdf as BlobPart], { type: 'application/pdf' }),
    filename
  );
  form.append('placements', JSON.stringify(placements));
  if (opts.reason) form.append('reason', opts.reason);
  if (opts.location) form.append('location', opts.location);
  const res = await apiFetch(`${SIGN_API_BASE}/api/sign/org-sign`, {
    method: 'POST',
    headers,
    body: form,
    credentials: 'omit',
  });
  if (!res.ok) {
    let msg = `Signing failed (${res.status})`;
    try {
      const body = await res.json();
      if (typeof body?.detail === 'string') msg = body.detail;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  return new Uint8Array(await res.arrayBuffer());
}
