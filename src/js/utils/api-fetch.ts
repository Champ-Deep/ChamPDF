/**
 * fetch() for ChamPDF backend calls, with a time limit.
 *
 * A dead or hung backend (the November /api hang) otherwise leaves the
 * request pending forever and the page on an endless spinner. Timeouts and
 * network failures become an Error with a message a person can act on; the
 * callers' existing catch blocks show it.
 */
export const API_TIMEOUT_MS = 5 * 60_000; // uploads plus server-side processing
export const API_STATUS_TIMEOUT_MS = 20_000; // capabilities and status checks
export const API_VIDEO_TIMEOUT_MS = 20 * 60_000; // video processing and downloads

// fetch() cannot tell when the body has been sent, so the limit grows with
// the body instead: one extra second per 64 KB (a 512 kbit/s uplink).
const SLOW_UPLOAD_BYTES_PER_S = 64 * 1024;
const BIG_UPLOAD_BYTES = 1024 * 1024;

/** Bytes in a request body, as far as the browser knows before sending it. */
export function bodyBytes(body: BodyInit | null | undefined): number {
  if (!body) return 0;
  if (typeof body === 'string') return body.length;
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
    return body.byteLength;
  if (body instanceof FormData) {
    let n = 0;
    body.forEach((v) => (n += typeof v === 'string' ? v.length : v.size));
    return n;
  }
  return 0;
}

export async function apiFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = API_TIMEOUT_MS
): Promise<Response> {
  const size = bodyBytes(init.body);
  const limitMs =
    timeoutMs + Math.ceil((size / SLOW_UPLOAD_BYTES_PER_S) * 1000);
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(limitMs)])
    : AbortSignal.timeout(limitMs);
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      const secs = Math.round(limitMs / 1000);
      // shortcut: a big body that timed out is reported as a slow upload,
      // since fetch() gives no upload progress; use XHR if this misleads.
      if (size >= BIG_UPLOAD_BYTES) {
        throw new Error(
          `The upload took too long: ${(size / 1024 / 1024).toFixed(1)} MB did not finish within ${secs} seconds. Check your connection, or try a smaller file.`,
          { cause: err }
        );
      }
      throw new Error(
        `The ChamPDF server did not answer within ${secs} seconds. It may be down or busy. Please try again in a few minutes.`,
        { cause: err }
      );
    }
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Error(
      'Could not reach the ChamPDF server. Check your connection and try again.',
      { cause: err }
    );
  }
}
