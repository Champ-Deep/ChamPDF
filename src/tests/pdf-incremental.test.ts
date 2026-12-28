import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { PDFDocument, PDFName, PDFArray } from 'pdf-lib';
import {
  addMarksIncrementally,
  hasDigitalSignatures,
} from '../js/utils/pdf-incremental';

// 1x1 transparent PNG
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  ),
  (c) => c.charCodeAt(0)
);

async function build(objectStreams: boolean) {
  const d = await PDFDocument.create();
  d.addPage([612, 792]);
  d.addPage([612, 792]);
  return d.save({ useObjectStreams: objectStreams });
}

describe('incremental marks', () => {
  for (const os of [false, true]) {
    it(`appends without touching the original bytes (${os ? 'xref stream' : 'xref table'})`, async () => {
      const original = await build(os);
      const out = await addMarksIncrementally(original, [
        {
          page: 2,
          x: 300,
          y: 100,
          width: 150,
          height: 50,
          kind: 'image',
          image: { bytes: PNG, jpeg: false },
        },
        {
          page: 1,
          x: 72,
          y: 700,
          width: 120,
          height: 18,
          kind: 'text',
          text: '10/12/2026',
        },
        { page: 1, x: 72, y: 650, width: 12, height: 12, kind: 'check' },
      ]);
      expect(
        Buffer.from(out.subarray(0, original.length)).equals(
          Buffer.from(original)
        )
      ).toBe(true);
      const reread = await PDFDocument.load(out);
      const annots = (p: number) =>
        reread.getPages()[p].node.lookup(PDFName.of('Annots'), PDFArray);
      expect(annots(0).size()).toBe(2);
      expect(annots(1).size()).toBe(1);
    });
  }

  it('keeps real signed files byte-identical up to the old end (local fixtures)', async () => {
    for (const f of [
      '/tmp/inc/msa_signed.pdf',
      '/tmp/inc/xs_signed.pdf',
      '/tmp/inc/single.pdf',
    ]) {
      if (!existsSync(f)) continue;
      const original = new Uint8Array(readFileSync(f));
      expect(hasDigitalSignatures(original)).toBe(true);
      const out = await addMarksIncrementally(original, [
        {
          page: 1,
          x: 60,
          y: 60,
          width: 150,
          height: 50,
          kind: 'image',
          image: { bytes: PNG, jpeg: false },
        },
        {
          page: 1,
          x: 60,
          y: 30,
          width: 150,
          height: 16,
          kind: 'text',
          text: 'Approved',
        },
      ]);
      expect(
        Buffer.from(out.subarray(0, original.length)).equals(
          Buffer.from(original)
        )
      ).toBe(true);
      writeFileSync(f.replace('.pdf', '.marked.pdf'), out);
    }
  });
});
