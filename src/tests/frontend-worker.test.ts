// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../../cloudflare/frontend-worker.js';

const env = { BACKEND_ORIGIN: 'https://api.example.test' };

afterEach(() => vi.unstubAllGlobals());

describe('frontend worker /api proxy', () => {
  it('forwards path, query, body and nginx-equivalent headers', async () => {
    const seen: Request[] = [];
    vi.stubGlobal('fetch', async (r: Request) => {
      seen.push(r);
      return new Response('ok', { status: 201 });
    });
    const res = await worker.fetch(
      new Request('https://www.champdf.com/api/ocr-pdf?x=1', {
        method: 'POST',
        body: 'pdf-bytes',
        headers: { 'CF-Connecting-IP': '1.2.3.4' },
      }),
      env
    );
    expect(res.status).toBe(201);
    expect(seen[0].url).toBe('https://api.example.test/api/ocr-pdf?x=1');
    expect(seen[0].method).toBe('POST');
    expect(await seen[0].text()).toBe('pdf-bytes');
    expect(seen[0].headers.get('X-Forwarded-For')).toBe('1.2.3.4');
    expect(seen[0].headers.get('X-Forwarded-Host')).toBe('www.champdf.com');
    expect(seen[0].headers.get('X-Forwarded-Proto')).toBe('https');
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe(
      'require-corp'
    );
  });

  it('returns 502 when the backend is unreachable and 500 without BACKEND_ORIGIN', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('down');
    });
    const req = () => new Request('https://www.champdf.com/api/capabilities');
    expect((await worker.fetch(req(), env)).status).toBe(502);
    expect((await worker.fetch(req(), {})).status).toBe(500);
  });

  it('serves the LibreOffice gzip files from R2 with manual encoding', async () => {
    const WASM = { get: vi.fn(async () => ({ body: 'gz' })) };
    const res = await worker.fetch(
      new Request('https://www.champdf.com/libreoffice-wasm/soffice.wasm.gz'),
      { ...env, WASM }
    );
    expect(WASM.get).toHaveBeenCalledWith('soffice.wasm.gz');
    expect(res.headers.get('Content-Encoding')).toBe('gzip');
    expect(res.headers.get('Content-Type')).toBe('application/wasm');
  });

  it('prefers the API service binding over BACKEND_ORIGIN', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const seen: Request[] = [];
    const API = {
      fetch: async (r: Request) => {
        seen.push(r);
        return new Response('{"ok":true}', { status: 200 });
      },
    };
    const res = await worker.fetch(
      new Request('https://www.champdf.com/api/capabilities?a=1'),
      { API }
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(new URL(seen[0].url).pathname + new URL(seen[0].url).search).toBe(
      '/api/capabilities?a=1'
    );
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('sends /docs and /openapi.json to the backend and /s/<token> to the signing page', async () => {
    const API = { fetch: vi.fn(async () => new Response('api')) };
    const ASSETS = {
      fetch: vi.fn(async (r: Request) => new Response(new URL(r.url).pathname)),
    };
    expect(
      await (
        await worker.fetch(new Request('https://www.champdf.com/docs'), {
          API,
          ASSETS,
        })
      ).text()
    ).toBe('api');
    expect(
      await (
        await worker.fetch(new Request('https://www.champdf.com/openapi.json'), {
          API,
          ASSETS,
        })
      ).text()
    ).toBe('api');
    expect(
      await (
        await worker.fetch(new Request('https://www.champdf.com/s/abc123'), {
          API,
          ASSETS,
        })
      ).text()
    ).toBe('/sign-document');
    expect(API.fetch).toHaveBeenCalledTimes(2);
  });

  it('redirects the apex to www with a 301, keeping path and query', async () => {
    const res = await worker.fetch(
      new Request('https://champdf.com/merge-pdf?x=1'),
      {}
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe(
      'https://www.champdf.com/merge-pdf?x=1'
    );
  });

  it('serves /tool.html with 200 from the clean asset path', async () => {
    const ASSETS = {
      fetch: vi.fn(async (r: Request) =>
        new URL(r.url).pathname === '/merge-pdf'
          ? new Response('page', { status: 200 })
          : new Response('', { status: 307 })
      ),
    };
    const res = await worker.fetch(
      new Request('https://www.champdf.com/merge-pdf.html'),
      { ASSETS }
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('page');
  });
});
