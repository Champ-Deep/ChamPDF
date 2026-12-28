/**
 * Keeps one PDF moving through the tools without downloading and re-uploading.
 *
 * When a tool finishes, a bar offers to open the result in another tool. Each
 * result becomes a step you can go back to. Nothing is stored until you choose
 * to carry on; from then the steps live in this browser's IndexedDB, belong to
 * this tab, and never go to a server.
 */
import { categories } from '../config/tools.js';
import { downloadFile, formatBytes, OUTPUT_EVENT } from './helpers.js';

export interface Step {
  id?: number;
  session: string;
  label: string;
  name: string;
  blob: Blob;
  at: number;
}

const HASH = '#continue';
const MAX_AGE = 12 * 60 * 60 * 1000;
const MAX_STEPS = 12;
const SESSION_KEY = 'champdf-workbench';

/** Signing rooms and pages with nothing to hand over. */
const QUIET = new Set(['sign', 'sign-document', 'sign-admin', 'developers']);

/** Document tools that do not start from one PDF. */
const NOT_NEXT = new Set([
  'create-signature',
  'form-creator',
  'image-to-pdf',
  'sign-admin',
  'sign',
]);

const slug = (path: string) =>
  path
    .split('/')
    .pop()!
    .replace(/\.html$/, '');

export const nextTools = categories
  .flatMap((c) => c.tools)
  .filter(
    (tool, i, all) =>
      tool.pillar === 'documents' &&
      !/ to PDF$/.test(tool.name) &&
      !NOT_NEXT.has(slug(tool.href)) &&
      all.findIndex((other) => other.href === tool.href) === i
  );

const isPdf = (file: { type: string; name: string }) =>
  file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

// ---- storage -------------------------------------------------------------

let opening: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('champdf-workbench', 1);
    req.onupgradeneeded = () =>
      req.result.createObjectStore('steps', {
        keyPath: 'id',
        autoIncrement: true,
      });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opening;
}

async function store<T>(
  mode: IDBTransactionMode,
  work: (s: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  const tx = (await db()).transaction('steps', mode);
  const req = work(tx.objectStore('steps'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function session(create: boolean): string | null {
  let id = sessionStorage.getItem(SESSION_KEY);
  if (!id && create) {
    id = crypto.randomUUID?.() ?? String(Math.random());
    sessionStorage.setItem(SESSION_KEY, id);
  }
  return id;
}

async function loadSteps(): Promise<Step[]> {
  const mine = session(false);
  const all = ((await store('readonly', (s) => s.getAll())) ?? []) as Step[];
  const old = all.filter((s) => Date.now() - s.at > MAX_AGE);
  if (old.length)
    await store('readwrite', (s) => old.forEach((o) => s.delete(o.id!)));
  return all.filter((s) => s.session === mine && !old.includes(s));
}

const drop = (list: Step[]) =>
  store('readwrite', (s) => list.forEach((o) => o.id && s.delete(o.id)));

// ---- state ---------------------------------------------------------------

let steps: Step[] = [];
/** The step this page is working on. */
let current: Step | null = null;
/** A result that is not stored yet. */
let fresh: { label: string; name: string; blob: Blob } | null = null;
/** The file chosen by hand on this page, which becomes "Original". */
let chosen: File | null = null;
let feeding = false;
let view: 'bar' | 'tools' | 'steps' = 'bar';
let bar: HTMLElement;

const page = slug(location.pathname);

function pageLabel(): string {
  const tool = categories
    .flatMap((c) => c.tools)
    .find((x) => slug(x.href) === page);
  return tool?.name ?? 'Edited';
}

function pdfInput(): HTMLInputElement | null {
  const all = [
    ...document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
  ].filter((i) => !i.accept || /pdf/i.test(i.accept));
  return (
    all.find((i) => i.id === 'file-input') ??
    all.find((i) => i.id === 'file-input-1') ??
    all[0] ??
    null
  );
}

/** Puts a step into this page's own file picker, as if the user chose it. */
function feed(step: Step): boolean {
  const input = pdfInput();
  if (!input) return false;
  const data = new DataTransfer();
  data.items.add(new File([step.blob], step.name, { type: 'application/pdf' }));
  feeding = true;
  try {
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  } finally {
    feeding = false;
  }
  current = step;
  fresh = null;
  chosen = null;
  return true;
}

async function save(step: Omit<Step, 'session' | 'at'>): Promise<Step> {
  const full: Step = { ...step, session: session(true)!, at: Date.now() };
  full.id = (await store('readwrite', (s) => s.add(full))) as number;
  steps.push(full);
  return full;
}

async function keepFresh(): Promise<void> {
  if (!fresh) return;
  // A file picked by hand starts a new history.
  if (chosen || !current) {
    await drop(steps);
    steps = [];
    if (chosen)
      await save({ label: 'Original', name: chosen.name, blob: chosen });
  } else {
    // Carrying on from an earlier step replaces what came after it.
    const after = steps.slice(steps.indexOf(current) + 1);
    await drop(after);
    steps = steps.filter((s) => !after.includes(s));
  }
  current = await save(fresh);
  fresh = null;
  chosen = null;
  // Keep the original and the most recent steps.
  while (steps.length > MAX_STEPS) await drop(steps.splice(1, 1));
}

async function go(file: string): Promise<void> {
  try {
    await keepFresh();
    // Going on from an earlier step: that step is the one to load.
    if (current?.id)
      sessionStorage.setItem(`${SESSION_KEY}-at`, `${current.id}`);
  } catch (e) {
    console.error(e);
    say(
      'This browser has no room to keep the file. Use the copy you downloaded.'
    );
    return;
  }
  const url = new URL(`${file}.html${HASH}`, location.href);
  if (slug(url.pathname) === page) {
    history.replaceState(null, '', HASH);
    location.reload();
  } else location.href = url.href;
}

async function clear(): Promise<void> {
  const old = steps;
  steps = [];
  current = null;
  fresh = null;
  view = 'bar';
  render();
  sessionStorage.removeItem(`${SESSION_KEY}-at`);
  await drop(old).catch(console.error);
}

// ---- view ----------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = ''
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(
  text: string,
  onClick: () => void,
  main = false
): HTMLButtonElement {
  const b = el(
    'button',
    `min-h-11 px-4 rounded-md text-sm whitespace-nowrap transition-colors ${
      main
        ? 'bg-orange-600 hover:bg-orange-500 text-gray-900'
        : 'bg-gray-700 hover:bg-gray-600 text-gray-100'
    }`,
    text
  );
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function say(message: string) {
  bar.querySelector('[data-say]')!.textContent = message;
}

function toolsPanel(): HTMLElement {
  const panel = el('div', 'p-4 border-b border-gray-700');
  const search = el(
    'input',
    'w-full min-h-11 px-3 rounded-md bg-gray-900 border border-gray-600 text-gray-100 text-base'
  );
  search.type = 'search';
  search.placeholder = 'Find a tool';
  search.setAttribute('aria-label', 'Find a tool');
  const list = el(
    'div',
    'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-4 mt-3 max-h-[40vh] overflow-auto'
  );
  const fill = () => {
    const q = search.value.trim().toLowerCase();
    const hits = nextTools.filter(
      (x) =>
        slug(x.href) !== page &&
        `${x.name} ${x.subtitle} ${(x.keywords ?? []).join(' ')}`
          .toLowerCase()
          .includes(q)
    );
    list.replaceChildren(
      ...hits.map((x) => {
        const b = el(
          'button',
          'text-left min-h-11 px-2 rounded-md text-sm text-gray-200 hover:bg-gray-700',
          x.name
        );
        b.type = 'button';
        b.addEventListener('click', () => go(slug(x.href)));
        return b;
      })
    );
    if (!hits.length)
      list.append(
        el('p', 'text-sm text-gray-400 p-2', 'No tool matches that.')
      );
  };
  search.addEventListener('input', fill);
  fill();
  panel.append(search, list);
  requestAnimationFrame(() => search.focus());
  return panel;
}

function stepsPanel(): HTMLElement {
  const panel = el('div', 'p-4 border-b border-gray-700');
  const list = el('ol', 'max-h-[40vh] overflow-auto');
  steps.forEach((step, i) => {
    const row = el(
      'li',
      'flex flex-wrap items-center gap-3 py-2 border-b border-gray-700 last:border-0'
    );
    const text = el('div', 'flex-1 min-w-40');
    text.append(
      el('p', 'text-sm text-gray-100', `${i + 1}. ${step.label}`),
      el(
        'p',
        'text-xs text-gray-400 break-all',
        `${step.name}, ${formatBytes(step.blob.size)}`
      )
    );
    row.append(text);
    if (step === current)
      row.append(el('span', 'text-sm text-orange-400', 'You are here'));
    else if (pdfInput())
      row.append(
        button('Go back to this', () => {
          current = step;
          fresh = null;
          chosen = null;
          go(page);
        })
      );
    row.append(
      button('Download', () => {
        feeding = true;
        downloadFile(step.blob, step.name);
        feeding = false;
      })
    );
    list.append(row);
  });
  panel.append(
    list,
    el(
      'p',
      'text-xs text-gray-400 mt-3',
      'Steps stay in this browser and are never uploaded. Clear them when you finish on a shared computer.'
    )
  );
  return panel;
}

function render() {
  const file = fresh ?? current ?? steps[steps.length - 1];
  bar.hidden = !file;
  document.body.style.paddingBottom = file ? '6rem' : '';
  if (!file) return;
  bar.replaceChildren();
  if (view === 'tools') bar.append(toolsPanel());
  if (view === 'steps') bar.append(stepsPanel());

  const row = el('div', 'flex flex-wrap items-center gap-2 px-4 py-3');
  const text = el('div', 'flex-1 basis-48 min-w-0');
  text.append(
    el('p', 'text-sm text-gray-100 truncate', file.name),
    el(
      'p',
      'text-xs text-gray-400',
      fresh
        ? `${formatBytes(file.blob.size)}. Ready for the next step.`
        : `${formatBytes(file.blob.size)}. Your working file.`
    )
  );
  const status = el('p', 'text-xs text-orange-300');
  status.dataset.say = '';
  status.setAttribute('role', 'status');
  text.append(status);
  row.append(text);

  const toggle = (name: 'tools' | 'steps') => {
    view = view === name ? 'bar' : name;
    render();
  };
  if (!fresh && !current && pdfInput())
    row.append(button('Use it here', () => useHere()));
  if (steps.length) {
    const b = button(`Steps (${steps.length})`, () => toggle('steps'));
    b.setAttribute('aria-expanded', String(view === 'steps'));
    row.append(b);
  }
  const open = button('Open in another tool', () => toggle('tools'), true);
  open.setAttribute('aria-expanded', String(view === 'tools'));
  row.append(
    open,
    button(steps.length ? 'Clear' : 'Dismiss', () => clear())
  );
  bar.append(row);
}

function useHere() {
  const step = steps[steps.length - 1];
  if (step && feed(step)) render();
}

// ---- start ---------------------------------------------------------------

export async function initWorkbench(): Promise<void> {
  // `/s/<token>` is someone else's signing link.
  if (QUIET.has(page) || /\/s\/[^/]+$/.test(location.pathname)) return;
  if (!('indexedDB' in window)) return;

  bar = el(
    'section',
    'fixed bottom-0 inset-x-0 z-40 bg-gray-800 border-t border-gray-600 shadow-2xl'
  );
  bar.setAttribute('aria-label', 'Working file');
  bar.hidden = true;
  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && view !== 'bar') {
      view = 'bar';
      render();
    }
  });
  document.body.append(bar);
  document.addEventListener('pointerdown', (e) => {
    if (view !== 'bar' && !bar.contains(e.target as Node)) {
      view = 'bar';
      render();
    }
  });

  // Capture phase: some tools clear the picker as soon as they read it.
  const noteChoice = (files?: FileList | null) => {
    if (feeding || !files?.length) return;
    chosen = files.length === 1 && isPdf(files[0]) ? files[0] : null;
    current = null;
    fresh = null;
    render();
  };
  document.addEventListener(
    'change',
    (e) => {
      const input = e.target as HTMLInputElement;
      if (input.type === 'file' && input === pdfInput())
        noteChoice(input.files);
    },
    true
  );
  document.addEventListener(
    'drop',
    (e) => {
      if (!bar.contains(e.target as Node)) noteChoice(e.dataTransfer?.files);
    },
    true
  );
  window.addEventListener(OUTPUT_EVENT, (e) => {
    const { blob, filename } = (e as CustomEvent).detail;
    if (feeding || !isPdf({ type: blob.type, name: filename })) return;
    fresh = { label: pageLabel(), name: filename, blob };
    view = 'bar';
    render();
  });

  try {
    steps = await loadSteps();
  } catch (e) {
    console.warn('Workbench storage is unavailable', e);
    return;
  }
  if (location.hash === HASH && steps.length) {
    history.replaceState(null, '', location.pathname + location.search);
    const id = Number(sessionStorage.getItem(`${SESSION_KEY}-at`));
    const step = steps.find((s) => s.id === id) ?? steps[steps.length - 1];
    if (document.readyState !== 'complete')
      await new Promise((r) =>
        window.addEventListener('load', r, { once: true })
      );
    feed(step);
  }
  render();
}
