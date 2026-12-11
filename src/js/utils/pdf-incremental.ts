/**
 * Incremental PDF updates with pdf-lib.
 *
 * pdf-lib's save() rewrites the whole file, which breaks every digital
 * signature already in it (each signature covers exact byte ranges of the
 * original). This module instead appends only the new and changed objects
 * after the original bytes, plus a cross-reference section that points back
 * to the previous one (/Prev). The signed bytes are untouched, so earlier
 * signatures stay valid and validators list the change as a later revision.
 *
 * Marks are added as Stamp annotations with their own appearance, which is
 * the change type approval signatures permit, rather than as new page
 * content.
 */

import {
  PDFDocument,
  PDFName,
  PDFArray,
  PDFDict,
  PDFRef,
  PDFNumber,
  PDFString,
  PDFHexString,
  PDFCrossRefStream,
  PDFObject,
  StandardFonts,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  drawObject,
  beginText,
  endText,
  setFontAndSize,
  setTextMatrix,
  showText,
  setFillingRgbColor,
  setStrokingRgbColor,
  setLineWidth,
  moveTo,
  lineTo,
  stroke,
  type PDFOperator,
  type PDFPage,
} from 'pdf-lib';

const latin1 = (bytes: Uint8Array, start = 0, end = bytes.length): string => {
  let s = '';
  for (let i = start; i < end; i += 0x8000)
    s += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, Math.min(end, i + 0x8000)))
    );
  return s;
};
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** True when the file contains at least one signature value (/ByteRange). */
export function hasDigitalSignatures(bytes: Uint8Array): boolean {
  return /\/ByteRange\s*\[/.test(latin1(bytes));
}

export function countDigitalSignatures(bytes: Uint8Array): number {
  return (latin1(bytes).match(/\/ByteRange\s*\[/g) || []).length;
}

function lastStartXref(bytes: Uint8Array): number {
  const tail = latin1(bytes, Math.max(0, bytes.length - 4096));
  const m = [...tail.matchAll(/startxref\s+(\d+)/g)].pop();
  if (!m) throw new Error('This PDF has no cross-reference pointer.');
  return Number(m[1]);
}

function previousIsXrefStream(bytes: Uint8Array, offset: number): boolean {
  return !/^\s*xref/.test(latin1(bytes, offset, offset + 16));
}

/**
 * The highest object number used anywhere in the file. pdf-lib does not
 * register cross-reference stream objects, so its largestObjectNumber can be
 * lower than a number already taken, and reusing one corrupts the file.
 */
export function highestObjectNumber(bytes: Uint8Array, known = 0): number {
  const text = latin1(bytes);
  let max = known;
  for (const m of text.matchAll(/(\d+)\s+\d+\s+obj\b/g))
    max = Math.max(max, Number(m[1]));
  for (const m of text.matchAll(/\/Size\s+(\d+)/g))
    max = Math.max(max, Number(m[1]) - 1);
  return max;
}

function serialize(ref: PDFRef, obj: PDFObject): Uint8Array {
  const head = ascii(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
  const body = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(body, 0);
  const tail = ascii('\nendobj\n');
  const out = new Uint8Array(head.length + body.length + tail.length);
  out.set(head, 0);
  out.set(body, head.length);
  out.set(tail, head.length + body.length);
  return out;
}

/**
 * Append every object numbered above `largestBefore`, plus `changed`, as an
 * incremental update of `original`. `doc` must have been loaded from
 * `original` and only extended, never re-numbered.
 */
export async function saveIncremental(
  original: Uint8Array,
  doc: PDFDocument,
  largestBefore: number,
  changed: PDFRef[]
): Promise<Uint8Array> {
  if (doc.context.trailerInfo.Encrypt)
    throw new Error('Encrypted PDFs cannot be updated incrementally.');
  await doc.flush();

  const prev = lastStartXref(original);
  const useStream = previousIsXrefStream(original, prev);
  const wanted = new Map<number, PDFRef>();
  for (const [ref] of doc.context.enumerateIndirectObjects())
    if (ref.objectNumber > largestBefore) wanted.set(ref.objectNumber, ref);
  for (const ref of changed) wanted.set(ref.objectNumber, ref);

  const chunks: Uint8Array[] = [ascii('\n')];
  let offset = original.length + 1;
  const entries: { ref: PDFRef; offset: number }[] = [];
  for (const ref of [...wanted.values()].sort(
    (a, b) => a.objectNumber - b.objectNumber
  )) {
    const obj = doc.context.lookup(ref);
    if (!obj) continue;
    const bytes = serialize(ref, obj);
    entries.push({ ref, offset });
    chunks.push(bytes);
    offset += bytes.length;
  }

  const t = doc.context.trailerInfo;
  const size = Math.max(doc.context.largestObjectNumber, largestBefore) + 1;
  let xrefStart = offset;

  if (useStream) {
    // The file already uses cross-reference streams: append one as well.
    const xrefRef = PDFRef.of(size);
    const dict = doc.context.obj({}) as PDFDict;
    dict.set(PDFName.of('Size'), PDFNumber.of(size + 1));
    dict.set(PDFName.of('Prev'), PDFNumber.of(prev));
    if (t.Root) dict.set(PDFName.of('Root'), t.Root);
    if (t.Info) dict.set(PDFName.of('Info'), t.Info);
    if (t.ID) dict.set(PDFName.of('ID'), t.ID);
    const xs = PDFCrossRefStream.create(dict, false);
    for (const e of entries) xs.addUncompressedEntry(e.ref, e.offset);
    xs.addUncompressedEntry(xrefRef, offset);
    const bytes = serialize(xrefRef, xs);
    xrefStart = offset;
    chunks.push(bytes);
  } else {
    // Classic table: one subsection per run of consecutive object numbers.
    let table = 'xref\n';
    let i = 0;
    while (i < entries.length) {
      let j = i;
      while (
        j + 1 < entries.length &&
        entries[j + 1].ref.objectNumber === entries[j].ref.objectNumber + 1
      )
        j++;
      table += `${entries[i].ref.objectNumber} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++)
        table += `${String(entries[k].offset).padStart(10, '0')} ${String(entries[k].ref.generationNumber).padStart(5, '0')} n\r\n`;
      i = j + 1;
    }
    const trailer = doc.context.obj({}) as PDFDict;
    trailer.set(PDFName.of('Size'), PDFNumber.of(size));
    trailer.set(PDFName.of('Prev'), PDFNumber.of(prev));
    if (t.Root) trailer.set(PDFName.of('Root'), t.Root);
    if (t.Info) trailer.set(PDFName.of('Info'), t.Info);
    if (t.ID) trailer.set(PDFName.of('ID'), t.ID);
    chunks.push(ascii(table + 'trailer\n' + trailer.toString() + '\n'));
  }
  chunks.push(ascii(`startxref\n${xrefStart}\n%%EOF\n`));

  const total = original.length + chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  out.set(original, 0);
  let p = original.length;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

export interface StampMark {
  page: number; // 1-based
  x: number; // PDF points, origin bottom-left
  y: number;
  width: number;
  height: number;
  kind: 'image' | 'text' | 'check';
  image?: { bytes: Uint8Array; jpeg: boolean };
  text?: string;
  fontSize?: number;
  color?: [number, number, number];
  label?: string;
}

/**
 * Add marks to an already signed PDF as Stamp annotations, written as an
 * incremental update so existing signatures remain valid.
 */
export async function addMarksIncrementally(
  original: Uint8Array,
  marks: StampMark[]
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(original, { updateMetadata: false });
  const largestBefore = highestObjectNumber(
    original,
    doc.context.largestObjectNumber
  );
  doc.context.largestObjectNumber = largestBefore;
  const pages = doc.getPages();
  const changed = new Map<number, PDFRef>();
  let font: Awaited<ReturnType<PDFDocument['embedFont']>> | null = null;

  for (const m of marks) {
    const page = pages[m.page - 1];
    if (!page) continue;
    const ops: PDFOperator[] = [pushGraphicsState()];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdf-lib literal dict
    const resources: Record<string, any> = {};
    if (m.kind === 'image' && m.image) {
      const img = m.image.jpeg
        ? await doc.embedJpg(m.image.bytes)
        : await doc.embedPng(m.image.bytes);
      const fit = img.scaleToFit(m.width, m.height);
      ops.push(
        concatTransformationMatrix(
          fit.width,
          0,
          0,
          fit.height,
          (m.width - fit.width) / 2,
          (m.height - fit.height) / 2
        ),
        drawObject('Im0')
      );
      resources.XObject = { Im0: img.ref };
    } else if (m.kind === 'text' && m.text) {
      font ??= await doc.embedFont(StandardFonts.Helvetica);
      const size = m.fontSize ?? Math.min(12, Math.max(6, m.height * 0.7));
      const [r, g, b] = m.color ?? [0, 0, 0];
      ops.push(
        setFillingRgbColor(r, g, b),
        beginText(),
        setFontAndSize('F0', size)
      );
      const lines = m.text.split('\n');
      lines.forEach((line, i) => {
        ops.push(
          setTextMatrix(
            1,
            0,
            0,
            1,
            2,
            m.height -
              size * (i + 1) -
              (lines.length === 1 ? (m.height - size) / 2 - size * 0.2 : 2)
          )
        );
        ops.push(showText(font!.encodeText(line)));
      });
      ops.push(endText());
      resources.Font = { F0: font.ref };
    } else if (m.kind === 'check') {
      ops.push(
        setStrokingRgbColor(0, 0, 0),
        setLineWidth(1.5),
        moveTo(m.width * 0.2, m.height * 0.5),
        lineTo(m.width * 0.4, m.height * 0.25),
        lineTo(m.width * 0.8, m.height * 0.8),
        stroke()
      );
    }
    ops.push(popGraphicsState());
    const ap = doc.context.formXObject(ops, {
      BBox: [0, 0, m.width, m.height],
      Resources: resources as never,
    });
    const apRef = doc.context.register(ap);
    const annot = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Stamp',
      Rect: [m.x, m.y, m.x + m.width, m.y + m.height],
      F: 4,
      P: page.ref,
      NM: PDFString.of(`champdf-${crypto.randomUUID()}`),
      M: PDFString.fromDate(new Date()),
      Contents: PDFString.of(m.label ?? 'Signature'),
      AP: { N: apRef },
    });
    const annotRef = doc.context.register(annot);
    attachAnnot(page, annotRef, changed);
  }
  return saveIncremental(original, doc, largestBefore, [...changed.values()]);
}

function attachAnnot(
  page: PDFPage,
  annotRef: PDFRef,
  changed: Map<number, PDFRef>
) {
  const raw = page.node.get(PDFName.of('Annots'));
  if (raw instanceof PDFRef) {
    const arr = page.doc.context.lookup(raw, PDFArray);
    arr.push(annotRef);
    changed.set(raw.objectNumber, raw);
  } else if (raw instanceof PDFArray) {
    raw.push(annotRef);
    changed.set(page.ref.objectNumber, page.ref);
  } else {
    page.node.set(PDFName.of('Annots'), page.doc.context.obj([annotRef]));
    changed.set(page.ref.objectNumber, page.ref);
  }
}

// Re-exported for tests.
export { PDFHexString };
