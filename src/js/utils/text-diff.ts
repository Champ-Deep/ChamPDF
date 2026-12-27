/**
 * Word-level comparison of two documents. Pure functions, no DOM.
 *
 * Words that occur exactly once on both sides anchor the match (patience diff),
 * and the short stretches between anchors get an exact LCS. That keeps long
 * contracts fast without a quadratic table over the whole file.
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Word {
  text: string;
  /** 1-based page number. */
  page: number;
  /** Unscaled page units, top-left origin. */
  box: Box;
}

export type ChangeKind = 'added' | 'removed' | 'changed';

export interface Change {
  kind: ChangeKind;
  before: Word[];
  after: Word[];
  /** Where each side of the change sits, even when that side has no words. */
  pageBefore: number;
  pageAfter: number;
}

type Pair = [number, number];

const MAX_CELLS = 4_000_000;

function lcs(a: string[], b: string[], r: number[]): Pair[] {
  const [a0, a1, b0, b1] = r;
  const n = a1 - a0;
  const m = b1 - b0;
  // Too big to compare exactly: report the stretch as replaced.
  if (n * m > MAX_CELLS) return [];
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      t[i * w + j] =
        a[a0 + i] === b[b0 + j]
          ? t[(i + 1) * w + j + 1] + 1
          : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const out: Pair[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) out.push([a0 + i++, b0 + j++]);
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++;
    else j++;
  }
  return out;
}

/** Longest run of pairs that increases on both sides (pairs sorted by a). */
function increasing(pairs: Pair[]): Pair[] {
  const tails: number[] = [];
  const prev = new Array<number>(pairs.length).fill(-1);
  pairs.forEach(([, b], i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < b) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const out: Pair[] = [];
  for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = prev[k])
    out.push(pairs[k]);
  return out.reverse();
}

function anchors(a: string[], b: string[], r: number[]): Pair[] {
  const seen = new Map<string, [number, number, number, number]>();
  for (let i = r[0]; i < r[1]; i++) {
    const s = seen.get(a[i]);
    if (s) s[0]++;
    else seen.set(a[i], [1, i, 0, -1]);
  }
  for (let j = r[2]; j < r[3]; j++) {
    const s = seen.get(b[j]);
    if (s) {
      s[2]++;
      s[3] = j;
    }
  }
  const unique: Pair[] = [];
  for (const [ca, i, cb, j] of seen.values())
    if (ca === 1 && cb === 1) unique.push([i, j]);
  return increasing(unique);
}

/** Matching index pairs of the two word lists, in order. */
export function matchWords(a: string[], b: string[]): Pair[] {
  const out: Pair[] = [];
  const todo: number[][] = [[0, a.length, 0, b.length]];
  while (todo.length) {
    let [a0, a1, b0, b1] = todo.pop()!;
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) out.push([a0++, b0++]);
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1])
      out.push([--a1, --b1]);
    if (a0 === a1 || b0 === b1) continue;
    const range = [a0, a1, b0, b1];
    const found = anchors(a, b, range);
    if (!found.length) {
      for (const p of lcs(a, b, range)) out.push(p);
      continue;
    }
    let pa = a0;
    let pb = b0;
    for (const [i, j] of found) {
      out.push([i, j]);
      todo.push([pa, i, pb, j]);
      pa = i + 1;
      pb = j + 1;
    }
    todo.push([pa, a1, pb, b1]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

export function diffWords(before: Word[], after: Word[]): Change[] {
  const pairs = matchWords(
    before.map((w) => w.text),
    after.map((w) => w.text)
  );
  pairs.push([before.length, after.length]);
  const changes: Change[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of pairs) {
    if (pi > i || pj > j) {
      const x = before.slice(i, pi);
      const y = after.slice(j, pj);
      changes.push({
        kind: !x.length ? 'added' : !y.length ? 'removed' : 'changed',
        before: x,
        after: y,
        pageBefore: (x[0] ?? before[i] ?? before[i - 1])?.page ?? 1,
        pageAfter: (y[0] ?? after[j] ?? after[j - 1])?.page ?? 1,
      });
    }
    i = pi + 1;
    j = pj + 1;
  }
  return changes;
}

export const joinWords = (words: Word[]): string =>
  words.map((w) => w.text).join(' ');

/** Spreadsheet programs run cells that start with these, so quote them. */
const cell = (s: string): string =>
  `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;

export function changesToCsv(changes: Change[]): string {
  const rows = changes.map((c) =>
    [
      c.kind,
      String(c.pageBefore),
      String(c.pageAfter),
      joinWords(c.before),
      joinWords(c.after),
    ]
      .map(cell)
      .join(',')
  );
  return ['Change,Page before,Page after,Before,After', ...rows].join('\r\n');
}
