// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import * as mupdf from 'mupdf';
import { PyMuPDF, LOCKED_PDF_MESSAGE } from '../js/utils/mupdf-engine';

async function blankPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  return doc.save();
}

describe('mupdf-engine layers (PDF Layers tool)', () => {
  it('lists, adds, nests, toggles and deletes layers, and saves them', async () => {
    const engine = new PyMuPDF();
    const doc = await engine.open(await blankPdf());
    expect(doc.getLayerConfig()).toEqual([]);

    const a = doc.addOCG('Alpha');
    const b = doc.addOCG('Beta');
    const child = doc.addOCGWithParent('Alpha child', a);
    doc.setLayerVisibility(b, false);

    let layers = doc.getLayerConfig();
    expect(layers.map((l) => [l.text, l.on, l.depth])).toEqual([
      ['Alpha', true, 0],
      ['Alpha child', true, 1],
      ['Beta', false, 0],
    ]);
    expect(layers.find((l) => l.xref === child)?.parentXref).toBe(a);

    doc.deleteOCG(a);
    const saved = doc.save();

    // Re-open the saved bytes, with our reader and with mupdf's own one.
    const again = await engine.open(saved);
    layers = again.getLayerConfig();
    expect(layers.map((l) => [l.text, l.on])).toEqual([
      ['Alpha child', true],
      ['Beta', false],
    ]);
    const raw = mupdf.PDFDocument.openDocument(
      saved,
      'application/pdf'
    ) as mupdf.PDFDocument;
    const names = Array.from({ length: raw.countLayers() }, (_, i) => [
      raw.getLayerName(i),
      raw.isLayerVisible(i),
    ]);
    expect(names).toEqual(
      expect.arrayContaining([
        ['Alpha child', true],
        ['Beta', false],
      ])
    );
    expect(names).toHaveLength(2);
  });
});

describe('mupdf-engine locked input', () => {
  it('refuses a password-protected PDF instead of writing a broken copy', async () => {
    const raw = mupdf.PDFDocument.openDocument(
      await blankPdf(),
      'application/pdf'
    ) as mupdf.PDFDocument;
    const locked = raw
      .saveToBuffer('encrypt=aes-256,user-password=smoke,owner-password=o')
      .asUint8Array();
    await expect(new PyMuPDF().open(locked)).rejects.toThrow(
      LOCKED_PDF_MESSAGE
    );
  });
});

describe('mupdf-engine htmlToPdf (Email to PDF)', () => {
  it('lays out HTML on the page size and embeds attachments', async () => {
    const blob = await new PyMuPDF().htmlToPdf(
      '<p>Hello from a test email</p>',
      {
        pageSize: 'letter',
        attachments: [
          { filename: 'note.txt', content: new TextEncoder().encode('hi') },
        ],
      }
    );
    const doc = mupdf.PDFDocument.openDocument(
      new Uint8Array(await blob.arrayBuffer()),
      'application/pdf'
    ) as mupdf.PDFDocument;
    expect(doc.loadPage(0).getBounds()).toEqual([0, 0, 612, 792]);
    expect(doc.loadPage(0).toStructuredText('').asText()).toContain(
      'Hello from a test email'
    );
    expect(Object.keys(doc.getEmbeddedFiles())).toEqual(['note.txt']);
  });
});
