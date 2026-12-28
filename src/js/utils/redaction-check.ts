/**
 * Finds text that looks redacted but is still in the file: words under an
 * opaque box, words in the same colour as the box behind them, a scan's
 * invisible text layer under a dark box, and redaction marks nobody applied.
 *
 * It replays each page's drawing commands in order, so "under" means painted
 * earlier, not just overlapping. It cannot see text under a picture, or a box
 * that is part of a scanned image.
 */

type Mupdf = typeof import('mupdf');
type Matrix = [number, number, number, number, number, number];
export type Bounds = [number, number, number, number];

export interface Finding {
  /** 0-based. */
  page: number;
  rect: Bounds;
  text: string;
  kind: 'covered' | 'unapplied';
}

export interface ScanResult {
  findings: Finding[];
  pageCount: number;
  signed: boolean;
}

interface Glyph {
  char: string;
  order: number;
  /** Points at 0.1em and 0.5em above the baseline, mid-character. */
  low: [number, number];
  high: [number, number];
  size: number;
  start: [number, number];
  end: [number, number];
  color: number[] | null;
}

interface Fill {
  rect: Bounds;
  order: number;
  color: number[];
}

const at = (m: Matrix, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

const inside = (r: Bounds, p: [number, number]): boolean =>
  p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3];

const overlap = (a: Bounds, b: Bounds): Bounds => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];

/** Axis-aligned rectangles in a path. Other shapes are skipped. */
function rectsOf(path: any, ctm: Matrix): Bounds[] {
  const subs: [number, number][][] = [];
  const add = (x: number, y: number) =>
    subs[subs.length - 1]?.push(at(ctm, x, y));
  let curved = false;
  path.walk({
    moveTo: (x: number, y: number) => {
      subs.push([]);
      add(x, y);
    },
    lineTo: add,
    curveTo: () => {
      curved = true;
    },
    closePath: () => {},
  });
  if (curved) return [];
  const out: Bounds[] = [];
  for (const pts of subs) {
    if (pts.length < 4) continue;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const r: Bounds = [
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
    ];
    const near = (v: number, w: number) => Math.abs(v - w) < 0.5;
    const square = pts.every(
      ([x, y]) =>
        (near(x, r[0]) || near(x, r[2])) && (near(y, r[1]) || near(y, r[3]))
    );
    if (square && r[2] - r[0] > 2 && r[3] - r[1] > 2) out.push(r);
  }
  return out;
}

function readPage(m: Mupdf, page: any): { glyphs: Glyph[]; fills: Fill[] } {
  const glyphs: Glyph[] = [];
  const fills: Fill[] = [];
  const bounds = page.getBounds() as Bounds;
  const clips: Bounds[] = [bounds];
  // Highlights multiply over text and do not hide it.
  const groups: boolean[] = [];
  let masks = 0;
  let order = 0;

  const rgb = (cs: any, color: number[]): number[] => {
    try {
      return cs.isRGB?.()
        ? color
        : m.ColorSpace.DeviceRGB && cs.isGray?.()
          ? [color[0], color[0], color[0]]
          : cs.isCMYK?.()
            ? [0, 1, 2].map((i) => (1 - color[i]) * (1 - color[3]))
            : color;
    } catch {
      return color;
    }
  };
  const clip = () => clips[clips.length - 1];
  const push = (r?: Bounds) => clips.push(r ? overlap(clip(), r) : clip());

  const text = (t: any, ctm: Matrix, color: number[] | null) => {
    order++;
    t.walk({
      showGlyph: (font: any, trm: Matrix, gid: number, uni: number) => {
        if (uni <= 32 || gid < 0) return;
        const full = m.Matrix.concat(trm, ctm) as Matrix;
        const adv = font.advanceGlyph(gid, 0) || 0.5;
        glyphs.push({
          char: String.fromCodePoint(uni),
          order,
          low: at(full, adv / 2, 0.1),
          high: at(full, adv / 2, 0.5),
          size: Math.hypot(full[2], full[3]),
          start: at(full, 0, 0),
          end: at(full, adv, 0),
          color,
        });
      },
    });
  };

  const device = new m.Device({
    fillPath: (
      path: any,
      _evenOdd: boolean,
      ctm: Matrix,
      cs: any,
      color: number[],
      alpha: number
    ) => {
      order++;
      if (alpha < 0.95 || masks || groups.includes(false)) return;
      for (const r of rectsOf(path, ctm)) {
        const rect = overlap(r, clip());
        if (rect[2] > rect[0] && rect[3] > rect[1])
          fills.push({ rect, order, color: rgb(cs, color) });
      }
    },
    fillText: (t: any, ctm: Matrix, cs: any, color: number[]) =>
      text(t, ctm, rgb(cs, color)),
    ignoreText: (t: any, ctm: Matrix) => text(t, ctm, null),
    clipPath: (path: any, _e: boolean, ctm: Matrix) =>
      push(path.getBounds(null, ctm)),
    clipStrokePath: () => push(),
    clipText: () => push(),
    clipStrokeText: () => push(),
    clipImageMask: () => push(),
    popClip: () => {
      if (clips.length > 1) clips.pop();
    },
    beginMask: () => {
      masks++;
    },
    endMask: () => {
      masks--;
      push();
    },
    beginGroup: (
      _area: any,
      _cs: any,
      _iso: boolean,
      _knock: boolean,
      blend: string,
      alpha: number
    ) => {
      groups.push(blend === 'Normal' && alpha >= 0.95);
    },
    endGroup: () => {
      groups.pop();
    },
  } as any);
  try {
    page.run(device, m.Matrix.identity);
    device.close();
  } finally {
    device.destroy?.();
  }
  return { glyphs, fills };
}

function joinGlyphs(list: Glyph[]): string {
  let out = '';
  let last: Glyph | null = null;
  for (const g of list) {
    if (last) {
      const gap = Math.hypot(
        g.start[0] - last.end[0],
        g.start[1] - last.end[1]
      );
      if (gap > g.size * 0.15) out += ' ';
    }
    out += g.char;
    last = g;
  }
  return out;
}

const dark = (c: number[]) => Math.max(...c) < 0.3;
const same = (a: number[], b: number[]) =>
  a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 0.08);

function hides(f: Fill, g: Glyph): boolean {
  if (!inside(f.rect, g.low) || !inside(f.rect, g.high)) return false;
  if (!g.color) return dark(f.color);
  return f.order > g.order || same(f.color, g.color);
}

function scanDoc(m: Mupdf, doc: any): ScanResult {
  const findings: Finding[] = [];
  const pageCount = doc.countPages();
  for (let p = 0; p < pageCount; p++) {
    const page = doc.loadPage(p);
    const { glyphs, fills } = readPage(m, page);

    const byFill = new Map<Fill, Glyph[]>();
    for (const g of glyphs) {
      // The smallest box is the one drawn for this word.
      let best: Fill | null = null;
      let area = Infinity;
      for (const f of fills) {
        if (!hides(f, g)) continue;
        const size = (f.rect[2] - f.rect[0]) * (f.rect[3] - f.rect[1]);
        if (size < area) {
          best = f;
          area = size;
        }
      }
      if (!best) continue;
      const list = byFill.get(best);
      if (list) list.push(g);
      else byFill.set(best, [g]);
    }
    for (const [f, list] of byFill)
      findings.push({
        page: p,
        rect: f.rect,
        text: joinGlyphs(list),
        kind: 'covered',
      });

    for (const annot of page.getAnnotations()) {
      if (annot.getType() !== 'Redact') continue;
      const rect = annot.getBounds() as Bounds;
      const list = glyphs.filter(
        (g) => inside(rect, g.low) || inside(rect, g.high)
      );
      findings.push({
        page: p,
        rect,
        text: joinGlyphs(list),
        kind: 'unapplied',
      });
    }
    page.destroy?.();
  }
  findings.sort((a, b) => a.page - b.page || a.rect[1] - b.rect[1]);
  const flags = doc.getTrailer().get('Root', 'AcroForm', 'SigFlags');
  return {
    findings,
    pageCount,
    signed: flags.isNumber() && (flags.asNumber() & 1) === 1,
  };
}

function open(m: Mupdf, bytes: Uint8Array): any {
  const doc = m.PDFDocument.openDocument(bytes, 'application/pdf');
  if (doc.needsPassword()) {
    doc.destroy();
    throw new Error('LOCKED');
  }
  return doc;
}

export async function checkRedactions(bytes: Uint8Array): Promise<ScanResult> {
  const m = await import('mupdf');
  const doc = open(m, bytes);
  try {
    return scanDoc(m, doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Removes the text under every finding and rewrites the file, which also drops
 * earlier saved versions. Returns the new file with a fresh scan of it.
 */
export async function removeHidden(
  bytes: Uint8Array,
  findings: Finding[]
): Promise<{ bytes: Uint8Array; after: ScanResult }> {
  const m = await import('mupdf');
  const doc = open(m, bytes);
  let out: Uint8Array;
  try {
    for (const p of new Set(findings.map((f) => f.page))) {
      const page = doc.loadPage(p);
      const mine = findings.filter((f) => f.page === p);
      // Marks someone left unapplied get a black box; the text under an
      // existing box goes without repainting it, so a white box stays white.
      if (mine.some((f) => f.kind === 'unapplied')) page.applyRedactions(true);
      const covered = mine.filter((f) => f.kind === 'covered');
      for (const f of covered) {
        const a = page.createAnnotation('Redact');
        a.setRect(f.rect);
        a.update();
      }
      if (covered.length)
        page.applyRedactions(
          false,
          m.PDFPage.REDACT_IMAGE_PIXELS,
          m.PDFPage.REDACT_LINE_ART_NONE,
          m.PDFPage.REDACT_TEXT_REMOVE
        );
      page.destroy?.();
    }
    out = doc
      .saveToBuffer('garbage=4,compress=yes,sanitize=yes')
      .asUint8Array()
      .slice();
  } finally {
    doc.destroy();
  }
  return { bytes: out, after: await checkRedactions(out) };
}
