// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiFetch } from '../js/utils/api-fetch';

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
