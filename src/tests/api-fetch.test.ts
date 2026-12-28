// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiFetch, bodyBytes } from '../js/utils/api-fetch';

// A dead backend must end in a readable error, never an endless spinner.
describe('apiFetch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects with a clear message when the server never answers', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal!.reason)
          )
        )
    );
    await expect(apiFetch('/api/x', {}, 50)).rejects.toThrow(
      'did not answer within 0 seconds'
    );
  });

  it('gives an upload time on top of the limit and says when the upload was too slow', async () => {
    const hang = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal!.reason)
        )
      );
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang as typeof fetch);
    const real = AbortSignal.timeout.bind(AbortSignal);
    let asked = 0;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      asked = ms;
      return real(20);
    });
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(2 * 1024 * 1024)]));
    expect(bodyBytes(body)).toBe(2 * 1024 * 1024);
    await expect(
      apiFetch('/api/x', { method: 'POST', body }, 1000)
    ).rejects.toThrow('The upload took too long: 2.0 MB');
    expect(asked).toBe(1000 + 32_000); // 2 MB at 64 KB/s
    await expect(
      apiFetch('/api/x', { method: 'POST', body: 'small' }, 1000)
    ).rejects.toThrow('did not answer');
  });

  it('turns a network failure into a readable error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('Failed to fetch')
    );
    await expect(apiFetch('/api/x')).rejects.toThrow(
      'Could not reach the ChamPDF server'
    );
  });

  it('returns the response when the server answers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    const res = await apiFetch('/api/x');
    expect(await res.text()).toBe('ok');
  });
});
