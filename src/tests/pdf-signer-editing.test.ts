import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, PDFArray } from 'pdf-lib';
import { PDFSigner } from '../js/components/pdf-signer/index.js';
import { parsePageList } from '../js/components/pdf-signer/toolbar.js';

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }));
vi.mock('../js/utils/signature-storage.js', () => ({
  getAllSignaturesWithImages: vi.fn(async () => []),
  saveSignature: vi.fn(async () => {}),
}));
vi.mock('../js/utils/signature-library-init.js', () => ({
  openSignatureLibrary: vi.fn(),
}));
vi.mock('../js/utils/helpers.js', () => ({ downloadFile: vi.fn() }));
vi.mock('../js/utils/org-sign.js', () => ({
  signAsOrg: vi.fn(async (pdf: Uint8Array) => pdf),
  getOrgSignStatus: vi.fn(async () => null),
}));
vi.mock('../js/components/pdf-signer/pdf-renderer.js', () => ({
  PDFRenderer: class {
    async loadPDF() {
      return { totalPages: 3 };
    }
    async renderPage() {
      return { width: 600, height: 800 };
    }
    setScale() {}
  },
}));

function setup() {
  document.body.innerHTML =
    '<div><div id="canvas"></div><div id="overlay" style="position:relative"></div></div><div id="toolbar"></div>';
  const overlay = document.getElementById('overlay')!;
  overlay.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 600,
      height: 800,
      right: 600,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON() {},
    }) as DOMRect;
  return new PDFSigner(
    document.getElementById('canvas')!,
    overlay,
    document.getElementById('toolbar')!
  );
}

async function pdf(pages = 3, signed = false) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([600, 800]);
  let bytes = await d.save({ useObjectStreams: false });
  if (signed) {
    // A minimal signature value is enough to trip detection.
    const tail = new TextEncoder().encode('\n% /ByteRange [0 10 20 30]\n');
    const b = new Uint8Array(bytes.length + tail.length);
    b.set(bytes);
    b.set(tail, bytes.length);
    bytes = b;
  }
  return {
    name: 'contract.pdf',
    arrayBuffer: async () => bytes.buffer.slice(0),
  } as unknown as File;
}

async function ready(signer: PDFSigner, file: File) {
  await vi.waitFor(() =>
    expect(document.querySelector('.tool-btn[data-type="date"]')).not.toBeNull()
  );
  await signer.loadPDF(file);
}

function pointer(
  el: Element,
  type: string,
  x: number,
  y: number,
  extra: Record<string, unknown> = {}
) {
  const e = new MouseEvent(type, {
    bubbles: true,
    clientX: x,
    clientY: y,
    button: 0,
    ...extra,
  });
  Object.assign(e, { pointerId: 1 });
  el.dispatchEvent(e);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Element.prototype.setPointerCapture ??= function () {};
  Element.prototype.releasePointerCapture ??= function () {};
  Element.prototype.hasPointerCapture ??= function () {
    return true;
  };
});

describe('placing fields', () => {
  it('moves a field with pointer events (mouse, touch and pen)', async () => {
    const signer = setup();
    await ready(signer, await pdf());
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    const a = signer.getAnnotations()[0];
    const box = document.querySelector('.annotation-box')!;
    const x0 = a.x;
    pointer(box, 'pointerdown', 100, 100);
    pointer(box, 'pointermove', 160, 100);
    pointer(box, 'pointerup', 160, 100);
    expect(signer.getAnnotations()[0].x).toBeCloseTo(x0 + 10, 5);
  });

  it('nudges the selected field with the arrow keys', async () => {
    const signer = setup();
    await ready(signer, await pdf());
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    const y0 = signer.getAnnotations()[0].y;
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true })
    );
    expect(signer.getAnnotations()[0].y).toBeCloseTo(y0 + 2, 5);
  });

  it('has four corner handles and a remove button on every field', async () => {
    const signer = setup();
    await ready(signer, await pdf());
    (document.querySelector('[data-type="text"]') as HTMLElement).click();
    expect(
      document.querySelectorAll('.annotation-box .resize-handle')
    ).toHaveLength(4);
    (document.querySelector('.annot-delete') as HTMLElement).click();
    expect(signer.getAnnotations()).toHaveLength(0);
  });

  it('resizes from the top-left corner and keeps the opposite corner fixed', async () => {
    const signer = setup();
    await ready(signer, await pdf());
    (document.querySelector('[data-type="text"]') as HTMLElement).click();
    const a = { ...signer.getAnnotations()[0] };
    const nw = document.querySelector('.rh-nw')!;
    pointer(nw, 'pointerdown', 0, 0);
    pointer(nw, 'pointermove', -30, -40);
    pointer(nw, 'pointerup', -30, -40);
    const b = signer.getAnnotations()[0];
    expect(b.x + b.width).toBeCloseTo(a.x + a.width, 5);
    expect(b.y + b.height).toBeCloseTo(a.y + a.height, 5);
    expect(b.width).toBeGreaterThan(a.width);
  });

  it('remembers the size you resize a field to', async () => {
    const signer = setup();
    await ready(signer, await pdf());
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    const se = document.querySelector('.rh-se')!;
    pointer(se, 'pointerdown', 0, 0);
    pointer(se, 'pointermove', 60, 0);
    pointer(se, 'pointerup', 60, 0);
    const width = signer.getAnnotations()[0].width;
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    expect(signer.getAnnotations()[1].width).toBeCloseTo(width, 5);
  });

  it('duplicates and copies a field to the same spot on other pages', async () => {
    const signer = setup();
    await ready(signer, await pdf(3));
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    signer.duplicateSelected();
    expect(signer.getAnnotations()).toHaveLength(2);
    expect(signer.copySelectedToPages([2, 3, 9])).toBe(2);
    expect(signer.copySelectedToPages('all')).toBe(0); // already there
    const pages = signer
      .getAnnotations()
      .map((a) => a.page)
      .sort();
    expect(pages).toEqual([1, 1, 2, 3]);
  });

  it('parses page lists', () => {
    expect(parsePageList('19, 23')).toEqual([19, 23]);
    expect(parsePageList('2-4,1')).toEqual([1, 2, 3, 4]);
    expect(parsePageList('abc')).toEqual([]);
  });
});

describe('saving', () => {
  it('never rewrites an already signed PDF: the original bytes are kept and fields are appended', async () => {
    const signer = setup();
    const file = await pdf(2, true);
    await ready(signer, file);
    expect(signer.signatureCount).toBe(1);
    expect(
      document.getElementById('signed-notice')!.classList.contains('hidden')
    ).toBe(false);
    (document.querySelector('[data-type="date"]') as HTMLElement).click();
    await signer.savePDF();
    const { downloadFile } = await import('../js/utils/helpers.js');
    const blob = vi.mocked(downloadFile).mock.calls[0][0] as Blob;
    const out = new Uint8Array(await blob.arrayBuffer());
    const original = new Uint8Array(await file.arrayBuffer());
    expect(
      Buffer.from(out.subarray(0, original.length)).equals(
        Buffer.from(original)
      )
    ).toBe(true);
    const doc = await PDFDocument.load(out);
    expect(
      doc.getPages()[0].node.lookup(PDFName.of('Annots'), PDFArray).size()
    ).toBe(1);
  });

  it('sends company signature boxes to the server in PDF points', async () => {
    const signer = setup();
    await ready(signer, await pdf(2));
    signer.setOrgSign({
      configured: true,
      can_sign: true,
      required_role: 'admin',
      role: 'admin',
      display_name: 'Champions Group',
      error: null,
      certificate: null,
    });
    (document.getElementById('add-org-signature') as HTMLButtonElement).click();
    expect(signer.getAnnotations()[0].type).toBe('digital');
    await signer.savePDF();
    const { signAsOrg } = await import('../js/utils/org-sign.js');
    const placements = vi.mocked(signAsOrg).mock.calls[0][2];
    expect(placements).toHaveLength(1);
    expect(placements[0].page).toBe(1);
    expect(placements[0].width).toBeCloseTo(180, 0);
    expect(placements[0].height).toBeCloseTo(62, 0);
  });
});
