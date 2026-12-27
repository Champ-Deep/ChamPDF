import { createIcons, icons } from 'lucide';
import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile, formatBytes } from '../utils/helpers.js';
import {
  checkRedactions,
  removeHidden,
  type Finding,
} from '../utils/redaction-check.js';

const $ = (id: string) => document.getElementById(id)!;

let file: File | null = null;
let bytes: Uint8Array | null = null;
let findings: Finding[] = [];
let run = 0;

function el(tag: string, className: string, text = ''): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function showResult(title: string, detail: string, tone: 'good' | 'bad') {
  $('check-result').classList.remove('hidden');
  $('result-title').textContent = title;
  $('result-title').className =
    `text-xl font-bold mb-1 ${tone === 'good' ? 'text-green-400' : 'text-orange-400'}`;
  $('result-detail').textContent = detail;
}

function renderFindings() {
  const list = $('findings');
  list.replaceChildren();
  for (const f of findings) {
    const row = el(
      'li',
      'grid grid-cols-[5rem_1fr] gap-x-4 gap-y-1 py-3 border-t border-gray-700'
    );
    row.append(
      el('span', 'text-gray-400 text-sm', `Page ${f.page + 1}`),
      el(
        'span',
        'text-gray-200 text-sm break-words min-w-0 font-mono',
        f.text || 'No text here, but a picture may be underneath'
      ),
      el('span', ''),
      el(
        'span',
        'text-gray-400 text-xs',
        f.kind === 'unapplied'
          ? 'Marked for redaction, never applied'
          : 'Still readable under a box'
      )
    );
    list.append(row);
  }
  $('fix-button').classList.toggle('hidden', !findings.length);
}

function fail(e: unknown) {
  console.error(e);
  const locked = e instanceof Error && e.message === 'LOCKED';
  showAlert(
    locked ? 'Locked PDF' : 'Error',
    locked
      ? 'This PDF needs a password. Open it in Decrypt PDF first, then check the unlocked copy.'
      : 'This PDF could not be read. It may be damaged.'
  );
}

async function handleFile(next: File) {
  if (
    next.type !== 'application/pdf' &&
    !next.name.toLowerCase().endsWith('.pdf')
  ) {
    showAlert('Invalid File', 'Please select a PDF file.');
    return;
  }
  const mine = ++run;
  file = next;
  findings = [];
  $('check-result').classList.add('hidden');
  $('signed-note').classList.add('hidden');
  $('file-display-area').replaceChildren(
    el(
      'p',
      'bg-gray-700 p-3 rounded-lg text-sm text-gray-200 truncate',
      `${next.name} (${formatBytes(next.size)})`
    )
  );
  showLoader('Looking under the boxes...');
  try {
    const data = new Uint8Array(await next.arrayBuffer());
    const result = await checkRedactions(data);
    if (mine !== run) return;
    bytes = data;
    findings = result.findings;
    const n = findings.length;
    if (n) {
      showResult(
        n === 1 ? '1 redaction can be undone' : `${n} redactions can be undone`,
        'Anyone with this file can copy the text below.',
        'bad'
      );
    } else {
      showResult(
        'No readable text found under a box',
        `Checked ${result.pageCount} ${result.pageCount === 1 ? 'page' : 'pages'}. Text hidden under pictures, and boxes inside a scanned image, are not covered by this check.`,
        'good'
      );
    }
    $('signed-note').classList.toggle('hidden', !(n && result.signed));
    renderFindings();
  } catch (e) {
    if (mine === run) fail(e);
  } finally {
    if (mine === run) hideLoader();
  }
}

async function fix() {
  if (!bytes || !file || !findings.length) return;
  showLoader('Removing the hidden text...');
  try {
    const result = await removeHidden(bytes, findings);
    const left = result.after.findings.length;
    if (left) {
      showAlert(
        'Not fully removed',
        `${left} of the boxes still ${left === 1 ? 'has' : 'have'} readable text underneath, so nothing was saved. Try Rasterize PDF, which turns each page into a picture.`
      );
      return;
    }
    downloadFile(
      new Blob([result.bytes as BlobPart], { type: 'application/pdf' }),
      file.name.replace(/\.pdf$/i, '') + '-redacted.pdf'
    );
    findings = [];
    bytes = result.bytes;
    renderFindings();
    $('signed-note').classList.add('hidden');
    showResult(
      'Hidden text removed',
      'The new file was checked again, and nothing readable is left under a box. Look it over before you send it.',
      'good'
    );
  } catch (e) {
    fail(e);
  } finally {
    hideLoader();
  }
}

function init() {
  createIcons({ icons });
  const input = $('file-input') as HTMLInputElement;
  const zone = $('drop-zone');
  input.addEventListener('click', () => (input.value = ''));
  input.addEventListener('change', () => {
    if (input.files?.[0]) handleFile(input.files[0]);
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('bg-gray-700');
  });
  zone.addEventListener('dragleave', () =>
    zone.classList.remove('bg-gray-700')
  );
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('bg-gray-700');
    const dropped = e.dataTransfer?.files[0];
    if (dropped) handleFile(dropped);
  });
  $('fix-button').addEventListener('click', fix);
  $('back-to-tools').addEventListener('click', () => {
    window.location.href = import.meta.env.BASE_URL;
  });
}

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', init);
else init();
