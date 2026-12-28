// @vitest-environment node
import { BlendMode, PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as mupdf from 'mupdf';
import { describe, expect, it } from 'vitest';
import { checkRedactions, removeHidden } from '@/js/utils/redaction-check';

type Draw = (
  page: any,
  text: (s: string, x: number, y: number, color?: any) => void,
  box: (x: number, y: number, w: number, h: number, more?: any) => void
) => void;

async function pdf(draw: Draw, rotate = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  if (rotate) page.setRotation({ type: 'degrees', angle: rotate } as any);
  draw(
    page,
    (s, x, y, color = rgb(0, 0, 0)) =>
      page.drawText(s, { x, y, size: 12, font, color }),
    (x, y, width, height, more = {}) =>
      page.drawRectangle({ x, y, width, height, color: rgb(0, 0, 0), ...more })
  );
  return doc.save();
}

const textOf = (bytes: Uint8Array) =>
  mupdf.PDFDocument.openDocument(bytes, 'application/pdf')
    .loadPage(0)
    .toStructuredText('')
    .asText();

const found = async (bytes: Uint8Array) =>
  (await checkRedactions(bytes)).findings.map((f) => f.text);

describe('checkRedactions', () => {
  it('finds text under a black box and leaves the rest', async () => {
    const bytes = await pdf((_p, text, box) => {
      text('Name:', 20, 300);
      text('Jane Example', 80, 300);
      box(76, 294, 100, 20);
    });
    expect(await found(bytes)).toEqual(['Jane Example']);
  });

  it('works on a rotated page', async () => {
    const bytes = await pdf((_p, text, box) => {
      text('Jane Example', 80, 300);
      box(76, 294, 100, 20);
    }, 90);
    expect(await found(bytes)).toEqual(['Jane Example']);
  });

  it('finds black text drawn over a black box, and white-out', async () => {
    const bytes = await pdf((_p, text, box) => {
      box(76, 294, 100, 20);
      text('Same colour', 80, 300);
      text('Painted out', 80, 200);
      box(76, 194, 100, 20, { color: rgb(1, 1, 1) });
    });
    expect(await found(bytes)).toEqual(['Same colour', 'Painted out']);
  });

  it('ignores table headers, highlights, tints and strike-outs', async () => {
    const bytes = await pdf((_p, text, box) => {
      box(20, 340, 300, 24);
      text('Header', 30, 347, rgb(1, 1, 1));
      text('Highlighted', 30, 300);
      box(20, 294, 200, 20, {
        color: rgb(1, 1, 0),
        blendMode: BlendMode.Multiply,
      });
      text('Tinted', 30, 260);
      box(20, 254, 200, 20, { color: rgb(1, 0, 0), opacity: 0.3 });
      text('Struck', 30, 220);
      box(28, 223, 50, 1);
    });
    expect(await found(bytes)).toEqual([]);
  });

  it('refuses a locked file with a clear error', async () => {
    const doc = new mupdf.PDFDocument(
      await pdf((_p, text) => text('x', 20, 20))
    );
    const locked = doc
      .saveToBuffer('encrypt=aes-256,user-password=a,owner-password=b')
      .asUint8Array()
      .slice();
    await expect(checkRedactions(locked)).rejects.toThrow('LOCKED');
  });
});

describe('removeHidden', () => {
  it('deletes the covered text only, and a fresh scan is clean', async () => {
    const bytes = await pdf((_p, text, box) => {
      text('Name:', 20, 300);
      text('Jane Example', 80, 300);
      box(76, 294, 100, 20);
      text('Line below', 80, 270);
    });
    const { findings } = await checkRedactions(bytes);
    const out = await removeHidden(bytes, findings);
    expect(out.after.findings).toEqual([]);
    const left = textOf(out.bytes);
    expect(left).toContain('Name:');
    expect(left).toContain('Line below');
    expect(left).not.toContain('Jane');
    expect(left).not.toContain('Example');
  });

  it('applies redaction marks that were never applied', async () => {
    const doc = new mupdf.PDFDocument(
      await pdf((_p, text) => {
        text('Secret', 80, 300);
        text('Public', 80, 200);
      })
    );
    const mark = doc.loadPage(0).createAnnotation('Redact');
    mark.setRect([76, 84, 160, 108]);
    mark.update();
    const bytes = doc.saveToBuffer('').asUint8Array().slice();
    const { findings } = await checkRedactions(bytes);
    expect(findings.map((f) => [f.kind, f.text])).toEqual([
      ['unapplied', 'Secret'],
    ]);
    const out = await removeHidden(bytes, findings);
    expect(out.after.findings).toEqual([]);
    expect(textOf(out.bytes)).not.toContain('Secret');
    expect(textOf(out.bytes)).toContain('Public');
  });
});
