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

export async function apiFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = API_TIMEOUT_MS
): Promise<Response> {
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error(
        `The ChamPDF server did not answer within ${Math.round(timeoutMs / 1000)} seconds. It may be down or busy. Please try again in a few minutes.`,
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
