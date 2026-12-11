// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { gzipSync } from 'node:zlib';
import {
  fetchRuntimeAsBlobUrl,
  officeContainerProblem,
} from '../js/utils/libreoffice-loader';

// Issue #16: hosts that serve soffice.*.gz without Content-Encoding hand the
// runtime gzip bytes. The loader must decompress them itself.
describe('fetchRuntimeAsBlobUrl', () => {
  const payload = new TextEncoder().encode('\0asm runtime bytes');
  let made: Blob | undefined;

  afterEach(() => vi.restoreAllMocks());

  async function run(body: Uint8Array) {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(body as Uint8Array<ArrayBuffer>)
    );
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      made = b as Blob;
      return 'blob:test';
    });
    const url = await fetchRuntimeAsBlobUrl('/x.gz', 'application/wasm');
    return { url, bytes: new Uint8Array(await made!.arrayBuffer()) };
  }

  it('decompresses raw gzip bytes', async () => {
    const { url, bytes } = await run(new Uint8Array(gzipSync(payload)));
    expect(url).toBe('blob:test');
    expect(made!.type).toBe('application/wasm');
    expect(bytes).toEqual(payload);
  });

  it('passes through bytes the server already decoded', async () => {
    const { bytes } = await run(payload);
    expect(bytes).toEqual(payload);
  });

  it('fails with a clear message on HTTP errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('nope', { status: 404 })
    );
    await expect(fetchRuntimeAsBlobUrl('/x.gz', 'a/b')).rejects.toThrow(
      'HTTP 404'
    );
  });
});

describe('officeContainerProblem', () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]);
  const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);

  it('accepts a ZIP-based file and formats with no signature', () => {
    expect(officeContainerProblem('a.xlsx', zip)).toBeNull();
    expect(officeContainerProblem('a.csv', junk)).toBeNull();
  });

  it('rejects empty, corrupt ZIP-family and corrupt OLE files', () => {
    expect(officeContainerProblem('a.odt', new Uint8Array())).toMatch(/empty/);
    expect(officeContainerProblem('a.odp', junk)).toMatch(/not a valid \.odp/);
    expect(officeContainerProblem('a.xls', junk)).toMatch(/not a valid \.xls/);
  });
});
