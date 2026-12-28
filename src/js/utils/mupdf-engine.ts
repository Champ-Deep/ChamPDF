/**
 * mupdf-engine — a drop-in replacement for `@bentopdf/pymupdf-wasm` backed by
 * Artifex's official `mupdf` (mupdf.js) WASM build.
 *
 * Why: the old engine ran MuPDF *inside Pyodide* (a full CPython-in-WASM),
 * which was ~54MB of assets, booted a Python VM before any PDF work, and
 * crashed on load ("No module named 'encodings'"). mupdf.js is the same MuPDF
 * engine compiled straight to WASM (~10MB, no Python), so rendering/text/
 * redaction fidelity is identical while load + reliability improve massively.
 *
 * This module mirrors the subset of the old `PyMuPDF` API the tools use, so a
 * tool migrates by only changing its import. mupdf (and pdf-lib, used to
 * assemble image/text PDFs) are lazy-imported: the wasm is fetched the first
 * time a tool actually runs, never at page load.
 *
 * Table detection (findTables) is intentionally NOT here — MuPDF core has no
 * table finder (it was a PyMuPDF Python-layer feature). Those tools call the
 * backend /api/extract-tables (server-side PyMuPDF) instead.
 */

type Mupdf = typeof import('mupdf');
let _mupdf: Mupdf | null = null;
let _loading: Promise<Mupdf> | null = null;

export const LOCKED_PDF_MESSAGE =
  'This PDF is password-protected. Unlock it first with the Decrypt PDF tool, then try again.';

/** Without the password mupdf reads empty text and writes a broken copy. */
export function assertUnlocked(doc: { needsPassword(): boolean }): void {
  if (doc.needsPassword()) throw new Error(LOCKED_PDF_MESSAGE);
}

async function loadMupdf(): Promise<Mupdf> {
  if (_mupdf) return _mupdf;
  if (!_loading) _loading = import('mupdf').then((m) => (_mupdf = m));
  return _loading;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface Color {
  r: number;
  g: number;
  b: number;
}
export interface SaveOptions {
  garbage?: number;
  deflate?: boolean;
  clean?: boolean;
}
export interface ExtractedImage {
  data: Uint8Array;
  ext: string;
}

async function toBytes(
  src: Blob | ArrayBuffer | Uint8Array
): Promise<Uint8Array> {
  if (src instanceof Uint8Array) return src;
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  return new Uint8Array(await src.arrayBuffer());
}

function saveOptsToString(o?: SaveOptions): string {
  const parts = [`garbage=${o?.garbage ?? 3}`];
  if (o?.deflate !== false) parts.push('compress=yes');
  if (o?.clean) parts.push('sanitize=yes');
  return parts.join(',');
}

/** Render every page of an opened mupdf document to a fresh image-only PDF. */
async function renderDocToImagePdf(
  m: Mupdf,
  doc: any,
  dpi: number
): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib');
  const out = await PDFDocument.create();
  const scale = dpi / 72;
  const n = doc.countPages();
  for (let i = 0; i < n; i++) {
    const page = doc.loadPage(i);
    const pix = page.toPixmap(
      m.Matrix.scale(scale, scale),
      m.ColorSpace.DeviceRGB,
      false
    );
    const png = pix.asPNG();
    pix.destroy?.();
    page.destroy?.();
    const img = await out.embedPng(png);
    const p = out.addPage([img.width, img.height]);
    p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  return out.save();
}

class MuPage {
  private _imageCache: ExtractedImage[] | null = null;

  constructor(
    private m: Mupdf,
    public readonly _page: any
  ) {}

  getSize(): { width: number; height: number } {
    const [x0, y0, x1, y1] = this._page.getBounds();
    return { width: x1 - x0, height: y1 - y0 };
  }

  getRotation(): number {
    return typeof this._page.getRotation === 'function'
      ? this._page.getRotation()
      : 0;
  }

  setRotation(angle: number): void {
    if (typeof this._page.setRotation === 'function')
      this._page.setRotation(angle);
  }

  getText(format: 'text' | 'json' = 'text'): string {
    const st = this._page.toStructuredText('preserve-whitespace');
    try {
      return format === 'json' ? st.asJSON() : st.asText();
    } finally {
      st.destroy?.();
    }
  }

  toSvg(): string {
    const buf = new this.m.Buffer();
    const writer = new this.m.DocumentWriter(buf, 'svg', '');
    const dev = writer.beginPage(this._page.getBounds());
    this._page.run(dev, this.m.Matrix.identity);
    writer.endPage();
    writer.close();
    dev.destroy?.();
    return buf.asString();
  }

  /** Embedded images on the page, extracted as PNG. */
  getImages(): { xref: number }[] {
    if (!this._imageCache) {
      const cache: ExtractedImage[] = [];
      const st = this._page.toStructuredText('preserve-images');
      st.walk({
        onImageBlock: (_bbox: any, _transform: any, image: any) => {
          try {
            const pix = image.toPixmap();
            cache.push({ data: pix.asPNG(), ext: 'png' });
            pix.destroy?.();
          } catch {
            /* skip undecodable image */
          }
        },
      });
      st.destroy?.();
      this._imageCache = cache;
    }
    return this._imageCache.map((_, i) => ({ xref: i }));
  }

  extractImage(xref: number): ExtractedImage | null {
    return this._imageCache?.[xref] ?? null;
  }

  addRedaction(rect: Rect, _text?: string, _fill?: Color): void {
    const annot = this._page.createAnnotation('Redact');
    annot.setRect([rect.x0, rect.y0, rect.x1, rect.y1]);
    annot.update();
  }

  applyRedactions(): void {
    this._page.applyRedactions();
  }
}

class MuDocument {
  constructor(
    private m: Mupdf,
    public readonly _doc: any
  ) {}

  get pageCount(): number {
    return this._doc.countPages();
  }
  getPageCount(): number {
    return this._doc.countPages();
  }

  getPage(index: number): MuPage {
    return new MuPage(this.m, this._doc.loadPage(index));
  }

  save(options?: SaveOptions): Uint8Array {
    return this._doc.saveToBuffer(saveOptsToString(options)).asUint8Array();
  }

  // Optional content (layers). mupdf.js only exposes enable/disable by index,
  // so add, delete and nesting edit /OCProperties directly (PDF 1.7, 8.11.4).
  // Layers are identified by the xref of their OCG dictionary.

  private ocProperties(create: boolean): any {
    const root = this._doc.getTrailer().get('Root');
    let props = root.get('OCProperties');
    if (props.isNull()) {
      if (!create) return null;
      props = this._doc.newDictionary();
      root.put('OCProperties', props);
    }
    if (props.get('OCGs').isNull()) props.put('OCGs', this._doc.newArray());
    if (props.get('D').isNull()) props.put('D', this._doc.newDictionary());
    const d = props.get('D');
    for (const key of ['Order', 'ON', 'OFF'])
      if (d.get(key).isNull()) d.put(key, this._doc.newArray());
    return props;
  }

  /** Copy of `arr` without refs to `xref` (and without arrays left empty). */
  private withoutRef(arr: any, xref: number): any {
    const out = this._doc.newArray();
    arr.forEach((item: any) => {
      if (item.isArray()) {
        const sub = this.withoutRef(item, xref);
        if (sub.length) out.push(sub);
      } else if (!(item.isIndirect() && item.asIndirect() === xref)) {
        out.push(item);
      }
    });
    return out;
  }

  getLayerConfig(): {
    number: number;
    xref: number;
    text: string;
    on: boolean;
    locked: boolean;
    depth: number;
    parentXref: number;
    displayOrder: number;
  }[] {
    const props = this.ocProperties(false);
    if (!props) return [];
    const d = props.get('D');
    const refs = (arr: any) => {
      const s = new Set<number>();
      if (arr.isArray())
        arr.forEach((o: any) => o.isIndirect() && s.add(o.asIndirect()));
      return s;
    };
    const on = refs(d.get('ON'));
    const off = refs(d.get('OFF'));
    const locked = refs(d.get('Locked'));
    const baseOff = d.get('BaseState').isName()
      ? d.get('BaseState').asName() === 'OFF'
      : false;
    const placed = new Map<number, { depth: number; parent: number }>();
    const walk = (arr: any, depth: number, parent: number) => {
      let last = parent;
      arr.forEach((item: any) => {
        if (item.isArray()) walk(item, depth + 1, last);
        else if (item.isIndirect() && !placed.has(item.asIndirect())) {
          last = item.asIndirect();
          placed.set(last, { depth, parent });
        }
      });
    };
    walk(d.get('Order'), 0, 0);
    const ocgs: number[] = [];
    props.get('OCGs').forEach((o: any) => {
      if (o.isIndirect()) ocgs.push(o.asIndirect());
    });
    const ordered = [
      ...[...placed.keys()].filter((x) => ocgs.includes(x)),
      ...ocgs.filter((x) => !placed.has(x)),
    ];
    return ordered.map((xref, i) => {
      const name = this._doc.newIndirect(xref).resolve().get('Name');
      return {
        number: xref,
        xref,
        text: name.isString() ? name.asString() : `Layer ${xref}`,
        on: baseOff ? on.has(xref) : !off.has(xref),
        locked: locked.has(xref),
        depth: placed.get(xref)?.depth ?? 0,
        parentXref: placed.get(xref)?.parent ?? 0,
        displayOrder: i,
      };
    });
  }

  setLayerVisibility(xref: number, visible: boolean): void {
    const d = this.ocProperties(true).get('D');
    d.put('ON', this.withoutRef(d.get('ON'), xref));
    d.put('OFF', this.withoutRef(d.get('OFF'), xref));
    d.get(visible ? 'ON' : 'OFF').push(this._doc.newIndirect(xref));
  }

  addOCG(name: string): number {
    return this.addOCGWithParent(name, 0);
  }

  /** New layer, nested under `parentXref` in the viewer's list (0 = top). */
  addOCGWithParent(name: string, parentXref: number): number {
    const props = this.ocProperties(true);
    const ocg = this._doc.newDictionary();
    ocg.put('Type', this._doc.newName('OCG'));
    ocg.put('Name', this._doc.newString(name));
    const ref = this._doc.addObject(ocg);
    props.get('OCGs').push(ref);
    const d = props.get('D');
    d.get('ON').push(ref);
    if (!parentXref) {
      d.get('Order').push(ref);
      return ref.asIndirect();
    }
    // Children of a layer are the array right after it in /Order.
    const insertChild = (arr: any): any => {
      const out = this._doc.newArray();
      let done = false;
      for (let i = 0; i < arr.length; i++) {
        const item = arr.get(i);
        if (item.isArray()) {
          out.push(insertChild(item));
          continue;
        }
        out.push(item);
        if (!done && item.isIndirect() && item.asIndirect() === parentXref) {
          done = true;
          const next = i + 1 < arr.length ? arr.get(i + 1) : null;
          if (next && next.isArray()) {
            const kids = insertChild(next);
            kids.push(ref);
            out.push(kids);
            i++;
          } else {
            const kids = this._doc.newArray();
            kids.push(ref);
            out.push(kids);
          }
        }
      }
      return out;
    };
    d.put('Order', insertChild(d.get('Order')));
    return ref.asIndirect();
  }

  /** /Order without `xref`; its children (the array after it) move up to its place. */
  private orderWithout(arr: any, xref: number): any {
    const out = this._doc.newArray();
    for (let i = 0; i < arr.length; i++) {
      const item = arr.get(i);
      if (item.isArray()) {
        const sub = this.orderWithout(item, xref);
        if (sub.length) out.push(sub);
      } else if (item.isIndirect() && item.asIndirect() === xref) {
        const next = i + 1 < arr.length ? arr.get(i + 1) : null;
        if (next && next.isArray()) {
          this.orderWithout(next, xref).forEach((c: any) => out.push(c));
          i++;
        }
      } else {
        out.push(item);
      }
    }
    return out;
  }

  /** Drop `xref` from one optional content configuration dictionary. */
  private configWithout(cfg: any, xref: number): void {
    if (cfg.get('Order').isArray())
      cfg.put('Order', this.orderWithout(cfg.get('Order'), xref));
    for (const key of ['ON', 'OFF', 'Locked', 'RBGroups'])
      if (cfg.get(key).isArray())
        cfg.put(key, this.withoutRef(cfg.get(key), xref));
    if (cfg.get('AS').isArray())
      cfg.get('AS').forEach((usage: any) => {
        if (usage.get('OCGs').isArray())
          usage.put('OCGs', this.withoutRef(usage.get('OCGs'), xref));
      });
  }

  /**
   * Remove a layer. Its child layers move up to its place in the list.
   * Content drawn inside it stays on the page and is no longer switchable.
   * Page /Properties entries naming the OCG stay, because the page content
   * still refers to them by name; OCMDs stop listing it.
   */
  deleteOCG(xref: number): void {
    const props = this.ocProperties(false);
    if (!props) return;
    props.put('OCGs', this.withoutRef(props.get('OCGs'), xref));
    this.configWithout(props.get('D'), xref);
    if (props.get('Configs').isArray())
      props.get('Configs').forEach((cfg: any) => this.configWithout(cfg, xref));
    for (let i = 0; i < this._doc.countPages(); i++) {
      const res = this._doc.findPage(i).get('Resources').get('Properties');
      if (!res.isDictionary()) continue;
      res.forEach((p: any) => {
        const ocgs = p.get('OCGs');
        if (!p.get('Type').isName() || p.get('Type').asName() !== 'OCMD')
          return;
        if (ocgs.isArray()) p.put('OCGs', this.withoutRef(ocgs, xref));
        else if (ocgs.isIndirect() && ocgs.asIndirect() === xref)
          p.delete('OCGs');
      });
    }
  }

  close(): void {
    try {
      this._doc.destroy?.();
    } catch {
      /* already freed */
    }
  }
}

export class PyMuPDF {
  // Options are accepted for API compatibility but unused: mupdf.js locates its
  // own wasm through the bundler, so there is no manual asset path to get wrong.
  constructor(_opts?: unknown) {}

  async load(): Promise<void> {
    await loadMupdf();
  }

  /** Open a PDF for reading/editing. */
  async open(src: Blob | ArrayBuffer | Uint8Array): Promise<MuDocument> {
    const m = await loadMupdf();
    const doc = m.PDFDocument.openDocument(
      await toBytes(src),
      'application/pdf'
    );
    assertUnlocked(doc);
    return new MuDocument(m, doc);
  }

  /** Extract all text from a PDF as plain text. */
  async pdfToText(file: Blob): Promise<string> {
    const doc = await this.open(file);
    try {
      const out: string[] = [];
      for (let i = 0; i < doc.getPageCount(); i++)
        out.push(doc.getPage(i).getText('text'));
      return out.join('\n');
    } finally {
      doc.close();
    }
  }

  /**
   * Basic Markdown extraction. MuPDF core has no rich markdown exporter
   * (PyMuPDF's was a Python add-on), so this emits paragraph-separated text —
   * good enough for LLM ingestion; layout-heavy tables are best via the backend.
   */
  async pdfToMarkdown(
    file: Blob,
    _opts?: { includeImages?: boolean }
  ): Promise<string> {
    const doc = await this.open(file);
    try {
      const parts: string[] = [];
      for (let i = 0; i < doc.getPageCount(); i++) {
        parts.push(`<!-- page ${i + 1} -->`);
        parts.push(doc.getPage(i).getText('text').trim());
      }
      return parts.join('\n\n');
    } finally {
      doc.close();
    }
  }

  /**
   * One LlamaIndex-style document per page ({ text, metadata }), the shape
   * the old PyMuPDF4LLM `to_llamaindex` export gave Prepare PDF for AI.
   */
  async pdfToLlamaIndex(
    file: Blob & { name?: string }
  ): Promise<{ text: string; metadata: Record<string, string | number> }[]> {
    const doc = await this.open(file);
    try {
      const total = doc.getPageCount();
      const docs = [];
      for (let i = 0; i < total; i++) {
        docs.push({
          text: doc.getPage(i).getText('text').trim(),
          metadata: {
            file_name: file.name ?? 'document.pdf',
            page: i + 1,
            total_pages: total,
          },
        });
      }
      return docs;
    } finally {
      doc.close();
    }
  }

  /** Recompress / garbage-collect a PDF to shrink it. */
  async compressPdf(
    file: Blob,
    opts?: {
      save?: { garbage?: number; deflate?: boolean; clean?: boolean };
    }
  ): Promise<{ blob: Blob; compressedSize: number }> {
    const doc = await this.open(file);
    try {
      const bytes = doc.save({
        garbage: opts?.save?.garbage ?? 4,
        deflate: opts?.save?.deflate ?? true,
        clean: opts?.save?.clean ?? true,
      });
      return {
        blob: new Blob([bytes as BlobPart], { type: 'application/pdf' }),
        compressedSize: bytes.length,
      };
    } finally {
      doc.close();
    }
  }

  /** Rasterize a PDF: render each page to an image and rebuild as an image PDF. */
  async rasterizePdf(file: Blob, opts?: { dpi?: number }): Promise<Blob> {
    const m = await loadMupdf();
    const doc = m.Document.openDocument(await toBytes(file), 'application/pdf');
    assertUnlocked(doc);
    const bytes = await renderDocToImagePdf(m, doc, opts?.dpi ?? 150);
    return new Blob([bytes as BlobPart], { type: 'application/pdf' });
  }

  /**
   * Open ANY MuPDF-supported format (epub, xps, cbz, fb2, mobi, svg…) and write
   * it out as a PDF. `filetype`/filename drives format auto-detection.
   */
  async convertToPdf(
    src: Blob & { name?: string },
    opts?: { filetype?: string }
  ): Promise<Blob> {
    const m = await loadMupdf();
    const magic = opts?.filetype || (src as any).name || 'document';
    const bytes = await toBytes(src);
    if (!bytes.length) throw new Error('This file is empty.');
    // MuPDF reads any bytes as an empty FB2 book and writes a blank page.
    if (
      /fb2$/i.test(String(magic)) &&
      !new TextDecoder()
        .decode(bytes.subarray(0, 4096))
        .includes('<FictionBook')
    ) {
      throw new Error('This file is not a valid FB2 book.');
    }
    let doc;
    try {
      doc = m.Document.openDocument(bytes, magic);
    } catch (e) {
      // The published mupdf.js build ships without some handlers (XPS).
      if (/cannot find document handler/.test(String(e))) {
        const ext = String(magic).split('.').pop()?.toUpperCase();
        throw new Error(
          `${ext} files cannot be converted in the browser yet: the PDF engine in this app does not include an ${ext} reader.`,
          { cause: e }
        );
      }
      throw e;
    }
    const buf = new m.Buffer();
    const writer = new m.DocumentWriter(buf, 'pdf', '');
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      const dev = writer.beginPage(page.getBounds());
      page.run(dev, m.Matrix.identity);
      writer.endPage();
      dev.destroy?.();
      page.destroy?.();
    }
    writer.close();
    return new Blob([buf.asUint8Array() as BlobPart], {
      type: 'application/pdf',
    });
  }

  /**
   * Lay out an HTML string on pages of the given size and write a PDF.
   * Attachments are embedded as PDF file attachments.
   */
  async htmlToPdf(
    html: string,
    opts?: {
      pageSize?: 'a4' | 'letter' | 'legal';
      margins?: { top: number; right: number; bottom: number; left: number };
      attachments?: { filename: string; content: Uint8Array }[];
    }
  ): Promise<Blob> {
    const m = await loadMupdf();
    const [w, h] = { a4: [595, 842], letter: [612, 792], legal: [612, 1008] }[
      opts?.pageSize ?? 'a4'
    ];
    const mg = opts?.margins ?? { top: 50, right: 50, bottom: 50, left: 50 };
    const page = `<style>@page{margin:${mg.top}pt ${mg.right}pt ${mg.bottom}pt ${mg.left}pt}</style>`;
    const src = m.Document.openDocument(
      new TextEncoder().encode(page + html),
      'text/html'
    );
    src.layout(w, h, 11);
    const buf = new m.Buffer();
    const writer = new m.DocumentWriter(buf, 'pdf', '');
    for (let i = 0; i < src.countPages(); i++) {
      const p = src.loadPage(i);
      const dev = writer.beginPage(p.getBounds());
      p.run(dev, m.Matrix.identity);
      writer.endPage();
      dev.destroy?.();
      p.destroy?.();
    }
    writer.close();
    let bytes = buf.asUint8Array();
    if (opts?.attachments?.length) {
      const pdf = m.PDFDocument.openDocument(
        bytes,
        'application/pdf'
      ) as InstanceType<Mupdf['PDFDocument']>;
      const now = new Date();
      for (const a of opts.attachments) {
        const spec = pdf.addEmbeddedFile(
          a.filename,
          'application/octet-stream',
          a.content,
          now,
          now
        );
        pdf.insertEmbeddedFile(a.filename, spec);
      }
      bytes = pdf.saveToBuffer('compress').asUint8Array();
    }
    return new Blob([bytes as BlobPart], { type: 'application/pdf' });
  }

  /**
   * Build a PDF from one or more images (png/jpg/webp/psd/gif/bmp/tiff…). Each
   * image is decoded by MuPDF, rendered, and placed on its own page.
   */
  async imagesToPdf(files: (Blob & { name?: string })[]): Promise<Blob> {
    const m = await loadMupdf();
    const { PDFDocument } = await import('pdf-lib');
    const out = await PDFDocument.create();
    for (const f of files) {
      const magic = (f as any).name || 'image.png';
      const doc = m.Document.openDocument(await toBytes(f), magic);
      const page = doc.loadPage(0);
      const pix = page.toPixmap(
        m.Matrix.identity,
        m.ColorSpace.DeviceRGB,
        false
      );
      const png = pix.asPNG();
      pix.destroy?.();
      const img = await out.embedPng(png);
      const p = out.addPage([img.width, img.height]);
      p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
    }
    return new Blob([(await out.save()) as BlobPart], {
      type: 'application/pdf',
    });
  }

  /** Single-image variant of imagesToPdf. */
  async imageToPdf(
    file: Blob & { name?: string },
    _opts?: { imageType?: string }
  ): Promise<Blob> {
    return this.imagesToPdf([file]);
  }

  /** Lay plain text out into a simple multi-page PDF. */
  async textToPdf(
    text: string,
    opts?: {
      fontSize?: number;
      pageSize?: 'a4' | 'letter' | 'legal' | 'a3' | 'a5';
      fontName?: 'helv' | 'tiro' | 'cour' | 'times';
      textColor?: { r: number; g: number; b: number } | string;
      margins?: number;
    }
  ): Promise<Blob> {
    const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
    const doc = await PDFDocument.create();

    const FONTS: Record<
      string,
      (typeof StandardFonts)[keyof typeof StandardFonts]
    > = {
      helv: StandardFonts.Helvetica,
      tiro: StandardFonts.TimesRoman,
      times: StandardFonts.TimesRoman,
      cour: StandardFonts.Courier,
    };
    const font = await doc.embedFont(
      FONTS[opts?.fontName ?? 'cour'] ?? StandardFonts.Courier
    );

    const PAGE_SIZES: Record<string, [number, number]> = {
      a4: [595, 842],
      letter: [612, 792],
      legal: [612, 1008],
      a3: [842, 1191],
      a5: [420, 595],
    };
    const [pw, ph] = PAGE_SIZES[opts?.pageSize ?? 'a4'] ?? PAGE_SIZES.a4;

    const size = opts?.fontSize ?? 11;
    const margin = opts?.margins ?? 48;
    const color =
      typeof opts?.textColor === 'object' && opts.textColor
        ? rgb(
            opts.textColor.r / 255,
            opts.textColor.g / 255,
            opts.textColor.b / 255
          )
        : rgb(0, 0, 0);

    const avgCharWidth = font.widthOfTextAtSize('M', size);
    const maxChars = Math.max(1, Math.floor((pw - margin * 2) / avgCharWidth));
    const lineH = size * 1.4;
    const wrapped: string[] = [];
    for (const raw of text.split(/\r?\n/)) {
      if (raw.length <= maxChars) {
        wrapped.push(raw);
        continue;
      }
      for (let i = 0; i < raw.length; i += maxChars)
        wrapped.push(raw.slice(i, i + maxChars));
    }

    let page = doc.addPage([pw, ph]);
    let y = ph - margin;
    for (const line of wrapped) {
      if (y < margin) {
        page = doc.addPage([pw, ph]);
        y = ph - margin;
      }
      page.drawText(line, { x: margin, y, size, font, color });
      y -= lineH;
    }
    return new Blob([(await doc.save()) as BlobPart], {
      type: 'application/pdf',
    });
  }

  /**
   * Detect and correct page skew via a projection-profile heuristic: render
   * each candidate rotation angle's horizontal-row darkness variance and pick
   * the angle that maximizes it (text lines align into sharp dark bands when
   * deskewed). Coarse pass (1deg steps) then fine pass (0.1deg) around the
   * best candidate.
   */
  async deskewPdf(
    file: Blob,
    opts?: { threshold?: number; dpi?: number; maxAngle?: number }
  ): Promise<{ pdf: Blob; result: DeskewResult }> {
    const m = await loadMupdf();
    const srcDoc = await this.open(file);
    // openDocument's overloads type this as the base Document; it's actually
    // a PDFDocument for a PDF input (matches every other _doc/_page use of
    // `any` in this file for the same reason — the .d.ts doesn't narrow it).
    const outDoc: any = m.PDFDocument.openDocument(
      await toBytes(file),
      'application/pdf'
    );
    const threshold = opts?.threshold ?? 0.5;
    const dpi = Math.min(opts?.dpi ?? 150, 150); // cap: skew detection doesn't need high-res
    const maxAngle = opts?.maxAngle ?? 5;

    const angles: number[] = [];
    const corrected: boolean[] = [];
    let correctedPages = 0;
    const n = srcDoc.getPageCount();

    for (let i = 0; i < n; i++) {
      // angle = the correction rotation applied to straighten the page
      // (e.g. a page baked with +7deg skew detects/reports as -7deg here).
      const angle = detectSkewAngle(m, srcDoc.getPage(i)._page, dpi, maxAngle);
      angles.push(angle);
      const shouldCorrect = Math.abs(angle) >= threshold;
      corrected.push(shouldCorrect);
      if (shouldCorrect) {
        correctedPages++;
        rotatePageContent(m, outDoc, i, angle);
      }
    }

    const bytes = outDoc.saveToBuffer(saveOptsToString({})).asUint8Array();
    srcDoc.close();
    return {
      pdf: new Blob([bytes as BlobPart], { type: 'application/pdf' }),
      result: { totalPages: n, correctedPages, angles, corrected },
    };
  }
}

export interface DeskewResult {
  totalPages: number;
  correctedPages: number;
  angles: number[];
  corrected: boolean[];
}

/** Row-darkness-variance projection profile: sharpest at the true deskew angle. */
function rowVariance(
  m: Mupdf,
  page: any,
  dpi: number,
  angleDeg: number
): number {
  const scale = dpi / 72;
  const rot = m.Matrix.rotate(angleDeg);
  const mat = m.Matrix.concat(m.Matrix.scale(scale, scale), rot);
  const pix = page.toPixmap(mat, m.ColorSpace.DeviceGray, false);
  const w = pix.getWidth();
  const h = pix.getHeight();
  const stride = pix.getStride();
  const px = pix.getPixels();
  const rowSums = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const base = y * stride;
    for (let x = 0; x < w; x++) sum += 255 - px[base + x];
    rowSums[y] = sum;
  }
  pix.destroy?.();
  let mean = 0;
  for (let y = 0; y < h; y++) mean += rowSums[y];
  mean /= h;
  let variance = 0;
  for (let y = 0; y < h; y++) variance += (rowSums[y] - mean) ** 2;
  return variance / h;
}

function detectSkewAngle(
  m: Mupdf,
  page: any,
  dpi: number,
  maxAngle: number
): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let a = -maxAngle; a <= maxAngle; a += 1) {
    const score = rowVariance(m, page, dpi, a);
    if (score > bestScore) {
      bestScore = score;
      best = a;
    }
  }
  let fineBest = best;
  let fineScore = bestScore;
  for (let a = best - 0.9; a <= best + 0.9; a += 0.1) {
    const score = rowVariance(m, page, dpi, a);
    if (score > fineScore) {
      fineScore = score;
      fineBest = a;
    }
  }
  return Math.round(fineBest * 10) / 10;
}

/** Rewrite page `index` of `outDoc` in place, rotated by `-angleDeg` to correct skew. */
function rotatePageContent(
  m: Mupdf,
  outDoc: any,
  index: number,
  angleDeg: number
): void {
  const page = outDoc.loadPage(index);
  const bounds = page.getBounds();
  const w = bounds[2] - bounds[0];
  const h = bounds[3] - bounds[1];
  const buf = new m.Buffer();
  const writer = new m.DocumentWriter(buf, 'pdf', '');
  // `angleDeg` is the same rotation that maximized row-variance during
  // detection (detectSkewAngle), i.e. the CTM rotation that renders the page
  // straight — so the correction applies it directly, not negated.
  const toOrigin = m.Matrix.translate(-w / 2, -h / 2);
  const rotate = m.Matrix.rotate(angleDeg);
  const back = m.Matrix.translate(w / 2, h / 2);
  const mat = m.Matrix.concat(m.Matrix.concat(toOrigin, rotate), back);
  const dev = writer.beginPage(bounds);
  page.run(dev, mat);
  writer.endPage();
  writer.close();
  dev.destroy?.();
  // PDFDocument has no insertPdf; graft the rewritten page from a throwaway
  // PDFDocument (DocumentWriter only emits Document, not PDFDocument) into
  // outDoc at `index`, replacing the original.
  const rotated = m.PDFDocument.openDocument(
    buf.asUint8Array(),
    'application/pdf'
  );
  outDoc.deletePage(index);
  outDoc.graftPage(index, rotated, 0);
}

export type { MuDocument, MuPage };
