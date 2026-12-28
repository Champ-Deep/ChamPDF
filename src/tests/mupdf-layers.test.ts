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

describe('mupdf-engine deleteOCG keeps a valid structure', () => {
  it('hoists children, cleans every reference, and qpdf --check passes', async () => {
    const engine = new PyMuPDF();
    const doc = await engine.open(await blankPdf());
    const a = doc.addOCG('Alpha');
    const child = doc.addOCGWithParent('Alpha child', a);
    const grand = doc.addOCGWithParent('Alpha grandchild', child);
    const b = doc.addOCG('Beta');
    // References a viewer keeps elsewhere: radio groups, usage, alt config, OCMD.
    const raw = (doc as any)._doc as mupdf.PDFDocument;
    const props = raw.getTrailer().get('Root').get('OCProperties');
    const ref = (x: number) => raw.newIndirect(x);
    const arr = (...xs: any[]) => {
      const o = raw.newArray();
      xs.forEach((x) => o.push(x));
      return o;
    };
    const d = props.get('D');
    d.put('RBGroups', arr(arr(ref(a), ref(b))));
    const usage = raw.newDictionary();
    usage.put('OCGs', arr(ref(a), ref(b)));
    d.put('AS', arr(usage));
    const alt = raw.newDictionary();
    alt.put('Order', arr(ref(a), arr(ref(child)), ref(b)));
    alt.put('OFF', arr(ref(a)));
    props.put('Configs', arr(alt));
    const ocmd = raw.newDictionary();
    ocmd.put('Type', raw.newName('OCMD'));
    ocmd.put('OCGs', arr(ref(a), ref(b)));
    const res = raw.findPage(0).get('Resources');
    const p = raw.newDictionary();
    p.put('MC0', raw.addObject(ocmd));
    res.put('Properties', p);

    doc.deleteOCG(a);
    const saved = doc.save();
    const again = await engine.open(saved);
    expect(again.getLayerConfig().map((l) => [l.text, l.depth])).toEqual([
      ['Alpha child', 0],
      ['Alpha grandchild', 1],
      ['Beta', 0],
    ]);

    const out = mupdf.PDFDocument.openDocument(
      saved,
      'application/pdf'
    ) as mupdf.PDFDocument;
    const op = out.getTrailer().get('Root').get('OCProperties');
    const shape = (o: any): unknown =>
      o.isArray()
        ? Array.from({ length: o.length }, (_, i) => shape(o.get(i)))
        : o.resolve().get('Name').asString();
    expect(shape(op.get('D').get('Order'))).toEqual([
      'Alpha child',
      ['Alpha grandchild'],
      'Beta',
    ]);
    expect(shape(op.get('D').get('RBGroups'))).toEqual([['Beta']]);
    expect(shape(op.get('D').get('AS').get(0).get('OCGs'))).toEqual(['Beta']);
    const cfg = op.get('Configs').get(0);
    expect(shape(cfg.get('Order'))).toEqual(['Alpha child', 'Beta']);
    expect(cfg.get('OFF').length).toBe(0);
    const mc = out.findPage(0).get('Resources').get('Properties').get('MC0');
    expect(shape(mc.get('OCGs'))).toEqual(['Beta']);

    // Second reader: qpdf's own structure check.
    const createModule = (await import('@neslinesli93/qpdf-wasm')).default;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const qpdf: any = await (createModule as any)({
      locateFile: () =>
        new URL(
          '../../node_modules/@neslinesli93/qpdf-wasm/dist/qpdf.wasm',
          import.meta.url
        ).pathname,
      print: () => {},
      printErr: () => {},
    });
    qpdf.FS.writeFile('/in.pdf', saved);
    expect(qpdf.callMain(['--check', '/in.pdf'])).toBe(0);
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
