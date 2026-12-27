/** The "what changed in the wording" list on the Compare PDFs page. */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { Util } from 'pdfjs-dist';
import { downloadFile } from '../utils/helpers.js';
import {
  changesToCsv,
  diffWords,
  joinWords,
  type Change,
  type Word,
} from '../utils/text-diff.js';

let changes: Change[] = [];
let picked: Change | null = null;
let listener: (change: Change) => void = () => {};
let run = 0;

const $ = (id: string) => document.getElementById(id)!;
const MAX_ROWS = 500;

const ruler = document.createElement('canvas').getContext('2d');

/** Share of a run's width taken by its first `n` characters. */
function share(text: string, n: number): number {
  const all = ruler?.measureText(text).width;
  return all
    ? ruler!.measureText(text.slice(0, n)).width / all
    : n / text.length;
}

async function readWords(doc: PDFDocumentProxy): Promise<Word[]> {
  const words: Word[] = [];
  for (let page = 1; page <= doc.numPages; page++) {
    const p = await doc.getPage(page);
    const view = p.getViewport({ scale: 1 });
    const { items } = await p.getTextContent();
    // Text runs can split one word, so only a space or a gap ends it.
    let open: Word | null = null;
    let lastX = 0;
    let lastY = 0;
    for (const item of items) {
      if (!('str' in item)) continue;
      const m = Util.transform(view.transform, item.transform);
      const size = Math.hypot(m[2], m[3]) || 1;
      const flat = Math.abs(m[1]) < 0.01 && m[0] > 0;
      const joined =
        open !== null &&
        flat &&
        Math.abs(m[5] - lastY) < size * 0.3 &&
        Math.abs(m[4] - lastX) < size * 0.15;
      if (!joined) open = null;
      for (const part of item.str.matchAll(/\s+|\S+/g)) {
        if (!part[0].trim()) {
          open = null;
          continue;
        }
        const from = share(item.str, part.index);
        const to = share(item.str, part.index + part[0].length);
        const x = m[4] + (flat ? from * item.width : 0);
        const w = flat ? (to - from) * item.width : size;
        if (open) {
          open.text += part[0];
          open.box.w = x + w - open.box.x;
        } else {
          open = {
            text: part[0],
            page,
            box: { x, y: m[5] - size, w, h: size * 1.25 },
          };
          words.push(open);
        }
      }
      lastX = m[4] + item.width;
      lastY = m[5];
      if (item.hasEOL) open = null;
    }
  }
  return words;
}

export function onPick(fn: (change: Change) => void): void {
  listener = fn;
  $('changes-csv').addEventListener('click', () =>
    downloadFile(
      // The mark tells Excel the file is UTF-8.
      new Blob(['\ufeff' + changesToCsv(changes)], { type: 'text/csv' }),
      'changes.csv'
    )
  );
}

export function clearPick(): void {
  picked = null;
  document
    .querySelector('#changes-list [aria-current]')
    ?.removeAttribute('aria-current');
}

export function clearChanges(): void {
  run++;
  changes = [];
  picked = null;
  $('changes-list').replaceChildren();
  $('changes-csv').classList.add('hidden');
  $('changes-title').textContent = 'Reading both files...';
  $('changes-note').textContent = '';
}

export function pagesShown(current: number): [number, number] {
  return picked ? [picked.pageBefore, picked.pageAfter] : [current, current];
}

function row(change: Change): HTMLLIElement {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className =
    'w-full text-left grid grid-cols-[6rem_1fr] gap-3 py-2 px-2 text-sm border-t border-gray-700 hover:bg-gray-800 aria-[current]:bg-gray-700';
  const where = document.createElement('span');
  where.className = 'text-gray-400';
  where.textContent =
    change.pageBefore === change.pageAfter
      ? `Page ${change.pageAfter}`
      : `Page ${change.pageBefore} to ${change.pageAfter}`;
  const what = document.createElement('span');
  what.className = 'min-w-0 break-words';
  if (change.before.length) {
    const del = document.createElement('del');
    del.className = 'text-red-300 mr-2';
    del.textContent = joinWords(change.before);
    what.append(del);
  }
  if (change.after.length) {
    const ins = document.createElement('ins');
    ins.className = 'text-green-300 no-underline';
    ins.textContent = joinWords(change.after);
    what.append(ins);
  }
  button.append(where, what);
  button.addEventListener('click', () => {
    clearPick();
    picked = change;
    button.setAttribute('aria-current', 'true');
    listener(change);
  });
  li.append(button);
  return li;
}

export async function findChanges(
  before: PDFDocumentProxy,
  after: PDFDocumentProxy
): Promise<void> {
  const mine = ++run;
  const title = $('changes-title');
  const note = $('changes-note');
  try {
    const [a, b] = await Promise.all([readWords(before), readWords(after)]);
    if (mine !== run) return;
    if (!a.length || !b.length) {
      title.textContent = 'No wording to compare';
      note.textContent =
        'At least one file has no selectable text. If it is a scan, run it through OCR PDF first. You can still compare the pages by eye below.';
      return;
    }
    changes = diffWords(a, b);
    const n = changes.length;
    title.textContent = n
      ? `${n} ${n === 1 ? 'change' : 'changes'} in the wording`
      : 'The wording is identical';
    note.textContent = n
      ? 'Pick one to see it on the page. Red was in the first file, green is in the second.'
      : 'Use Overlay to look for changes in drawings, pictures or layout.';
    if (n > MAX_ROWS)
      note.textContent += ` Showing the first ${MAX_ROWS}. The saved list has all of them.`;
    $('changes-list').replaceChildren(...changes.slice(0, MAX_ROWS).map(row));
    $('changes-csv').classList.toggle('hidden', !n);
  } catch (e) {
    if (mine !== run) return;
    console.error(e);
    title.textContent = 'The wording could not be compared';
    note.textContent = 'You can still compare the pages by eye below.';
  }
}

/** Tints this page's changes, and scrolls to the picked one. */
export function markChanges(
  canvas: HTMLCanvasElement,
  side: 'before' | 'after',
  page: number,
  scale: number,
  panel: HTMLElement
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  const colors =
    side === 'before' ? ['#ffc9c9', '#ff7b7b'] : ['#bdf0cb', '#5fd685'];
  for (const change of changes) {
    ctx.fillStyle = colors[change === picked ? 1 : 0];
    for (const { page: on, box } of change[side])
      if (on === page)
        ctx.fillRect(
          box.x * scale - 1,
          box.y * scale,
          box.w * scale + 2,
          box.h * scale
        );
  }
  ctx.restore();
  const first = picked?.[side][0];
  if (first && first.page === page)
    panel.scrollTop = Math.max(
      0,
      first.box.y * scale * (canvas.clientHeight / canvas.height || 1) - 120
    );
}
