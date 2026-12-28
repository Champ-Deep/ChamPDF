/**
 * Signature Library Modal Initialization
 * Handles the global signature library modal functionality
 */

import { createIcons, icons } from 'lucide';
import { escapeHtml } from './helpers.js';
import './signature-controls.css';
import modalMarkup from '../../partials/signature-library-modal.html?raw';
import { renderSignatureCanvas } from './signature-canvas.js';
import {
  getSignatures,
  getSignatureImage,
  deleteSignature,
  saveSignature,
  getAllSignaturesWithImages,
  type SavedSignature,
} from './signature-storage.js';

// Import signature fonts for the create panel
import '@fontsource/dancing-script';
import '@fontsource/great-vibes';
import '@fontsource/cedarville-cursive';
import '@fontsource/kalam';

interface SignatureStyle {
  id: string;
  name: string;
  fontFamily: string;
  description: string;
}

const SIGNATURE_STYLES: SignatureStyle[] = [
  {
    id: 'dancing',
    name: 'Elegant',
    fontFamily: 'Dancing Script',
    description: 'Flowing cursive style',
  },
  {
    id: 'vibes',
    name: 'Stylish',
    fontFamily: 'Great Vibes',
    description: 'Decorative calligraphy',
  },
  {
    id: 'cedarville',
    name: 'Natural',
    fontFamily: 'Cedarville Cursive',
    description: 'Authentic handwriting',
  },
  {
    id: 'kalam',
    name: 'Casual',
    fontFamily: 'Kalam',
    description: 'Relaxed handwriting',
  },
];

const CANVAS_WIDTH = 600;
const CANVAS_HEIGHT = 200;
const DEVICE_PIXEL_RATIO = 3;

interface CreateState {
  name: string;
  selectedStyle: string;
  color: string;
  // 'type' renders the name in a script font; 'draw' keeps what was drawn.
  mode: 'type' | 'draw';
  hasInk: boolean;
}

const createState: CreateState = {
  name: '',
  selectedStyle: 'dancing',
  color: '#1a365d',
  mode: 'type',
  hasInk: false,
};

let selectedSignatureId: string | null = null;
let returnFocus: HTMLElement | null = null;
let onSelectCallback: ((imageUrl: string) => void) | null = null;

export function initSignatureLibraryModal() {
  if (!document.getElementById('signature-library-modal')) {
    document.body.insertAdjacentHTML('beforeend', modalMarkup);
  }
  const modal = document.getElementById('signature-library-modal')!;
  if (modal.dataset.initialized) return;
  modal.dataset.initialized = 'true';

  const openBtn = document.getElementById('open-signatures-btn');
  const openBtnMobile = document.getElementById('open-signatures-btn-mobile');
  const closeBtn = document.getElementById('close-signature-library');
  const backdrop = document.getElementById('signature-library-backdrop');
  const cancelBtn = document.getElementById('signature-library-cancel');
  const useBtn = document.getElementById('signature-library-use');
  const tabSaved = document.getElementById('tab-saved-signatures');
  const tabCreate = document.getElementById('tab-create-signature');

  // Open modal
  openBtn?.addEventListener('click', () => openSignatureLibrary());
  openBtnMobile?.addEventListener('click', () => openSignatureLibrary());

  // Close modal handlers
  const closeModal = () => {
    modal.classList.add('hidden');
    returnFocus?.focus();
    selectedSignatureId = null;
    updateUseButtonState();
  };

  closeBtn?.addEventListener('click', closeModal);
  backdrop?.addEventListener('click', closeModal);
  cancelBtn?.addEventListener('click', closeModal);

  // Use selected signature
  useBtn?.addEventListener('click', async () => {
    if (
      !document
        .getElementById('create-signature-panel')
        ?.classList.contains('hidden')
    ) {
      (useBtn as HTMLButtonElement).disabled = true;
      document.getElementById('signature-library-error')!.textContent = '';
      try {
        await saveNewSignature();
      } catch {
        document.getElementById('signature-library-error')!.textContent =
          'Signature could not be saved on this device. Check browser storage and try again.';
      } finally {
        updateCreateButtonState();
      }
      return;
    }
    if (selectedSignatureId && onSelectCallback) {
      const blob = await getSignatureImage(selectedSignatureId);
      if (blob) {
        const imageUrl = URL.createObjectURL(blob);
        onSelectCallback(imageUrl);
      }
    }
    closeModal();
  });

  document.addEventListener('keydown', (event) => {
    if (modal.classList.contains('hidden')) return;
    if (event.key === 'Escape') closeModal();
    if (event.key === 'Tab') {
      const controls = [
        ...modal.querySelectorAll<HTMLElement>('button:not(:disabled), input'),
      ].filter((el) => el.getClientRects().length);
      const first = controls[0],
        last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  });

  // Tab switching
  tabSaved?.addEventListener('click', () => switchToTab('saved'));
  tabCreate?.addEventListener('click', () => switchToTab('create'));

  // Initialize create panel
  initCreatePanel();
}

export function openSignatureLibrary(
  callback?: (imageUrl: string) => void,
  opts: { tab?: 'saved' | 'create' } = {}
): void {
  initSignatureLibraryModal();
  const modal = document.getElementById('signature-library-modal')!;

  onSelectCallback = callback || null;
  document.getElementById('signature-library-error')!.textContent = '';
  selectedSignatureId = null;

  returnFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  modal.classList.remove('hidden');
  document.getElementById('close-signature-library')?.focus();
  // "Create New" opens on Create; with nothing saved yet there is nothing to pick.
  switchToTab(opts.tab ?? (getSignatures().length ? 'saved' : 'create'));
  renderSignaturesList();
  createIcons({ icons });
}

function switchToTab(tab: 'saved' | 'create') {
  const tabSaved = document.getElementById('tab-saved-signatures');
  const tabCreate = document.getElementById('tab-create-signature');
  const panelSaved = document.getElementById('saved-signatures-panel');
  const panelCreate = document.getElementById('create-signature-panel');
  const useBtn = document.getElementById('signature-library-use');

  if (tab === 'saved') {
    tabSaved?.classList.add(
      'text-orange-500',
      'border-b-2',
      'border-orange-500'
    );
    tabSaved?.classList.remove('text-gray-400');
    tabCreate?.classList.remove(
      'text-orange-500',
      'border-b-2',
      'border-orange-500'
    );
    tabCreate?.classList.add('text-gray-400');
    panelSaved?.classList.remove('hidden');
    panelCreate?.classList.add('hidden');
    if (useBtn) useBtn.textContent = 'Use Selected';
    updateUseButtonState();
  } else {
    tabCreate?.classList.add(
      'text-orange-500',
      'border-b-2',
      'border-orange-500'
    );
    tabCreate?.classList.remove('text-gray-400');
    tabSaved?.classList.remove(
      'text-orange-500',
      'border-b-2',
      'border-orange-500'
    );
    tabSaved?.classList.add('text-gray-400');
    panelCreate?.classList.remove('hidden');
    panelSaved?.classList.add('hidden');
    if (useBtn) useBtn.textContent = 'Save Signature';
    updateCreateButtonState();
  }
}

async function renderSignaturesList() {
  const grid = document.getElementById('signatures-grid');
  const noSigMsg = document.getElementById('no-signatures-msg');

  if (!grid) return;

  grid.innerHTML = '';
  selectedSignatureId = null;
  updateUseButtonState();

  const signaturesWithImages = await getAllSignaturesWithImages();

  if (signaturesWithImages.length === 0) {
    noSigMsg?.classList.remove('hidden');
    return;
  }

  noSigMsg?.classList.add('hidden');

  for (const { signature, imageUrl } of signaturesWithImages) {
    const card = document.createElement('div');
    card.className =
      'signature-card bg-gray-700 rounded-lg p-3 cursor-pointer hover:bg-gray-600 transition-colors relative group';
    card.dataset.signatureId = signature.id;

    card.innerHTML = `
      <button type="button" class="select-signature-btn w-full text-left" aria-label="Select ${escapeHtml(signature.name)}">
        <img src="${imageUrl}" alt="" width="1800" height="600" class="w-full h-16 object-contain mb-2 pointer-events-none">
        <span class="block text-sm text-white truncate pr-10">${escapeHtml(signature.name)}</span>
        <span class="block text-xs text-gray-300">${new Date(signature.createdAt).toLocaleDateString()}</span>
      </button>
      ${signature.isDefault ? '<span class="absolute top-2 right-2 text-xs bg-orange-600 text-white px-1.5 py-0.5 rounded">Default</span>' : ''}
      <button class="delete-signature-btn absolute bottom-2 right-2 transition-opacity p-1 hover:bg-red-600 rounded" title="Delete">
        <i data-lucide="trash-2" class="w-4 h-4 text-red-400 hover:text-white"></i>
      </button>
    `;

    // Select signature on click
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.delete-signature-btn')) return;

      document.querySelectorAll('.signature-card').forEach((c) => {
        c.classList.remove('ring-2', 'ring-orange-500');
      });
      card.classList.add('ring-2', 'ring-orange-500');
      selectedSignatureId = signature.id;
      updateUseButtonState();
    });

    // Delete button
    const deleteBtn = card.querySelector('.delete-signature-btn');
    deleteBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (confirm(`Delete signature "${signature.name}"?`)) {
        await deleteSignature(signature.id);
        URL.revokeObjectURL(imageUrl);
        renderSignaturesList();
      }
    });

    grid.appendChild(card);
  }

  createIcons({ icons });
}

function updateUseButtonState() {
  const useBtn = document.getElementById(
    'signature-library-use'
  ) as HTMLButtonElement;
  if (useBtn && useBtn.textContent === 'Use Selected') {
    useBtn.disabled = !selectedSignatureId;
  }
}

function updateCreateButtonState() {
  const useBtn = document.getElementById(
    'signature-library-use'
  ) as HTMLButtonElement;
  if (useBtn && useBtn.textContent === 'Save Signature') {
    useBtn.disabled =
      createState.mode === 'draw'
        ? !createState.hasInk
        : createState.name.trim().length === 0;
  }
}

function initCreatePanel() {
  const panel = document.getElementById('create-signature-panel');
  if (!panel) return;

  // Build create panel HTML
  panel.innerHTML = `
    <div class="space-y-4">
      <div class="flex gap-2" role="group" aria-label="How to make the signature">
        <button type="button" id="sig-mode-type" aria-pressed="true" class="sig-mode-btn flex-1 min-h-11 rounded-lg border-2 border-orange-500 bg-gray-700 text-white text-sm">Type</button>
        <button type="button" id="sig-mode-draw" aria-pressed="false" class="sig-mode-btn flex-1 min-h-11 rounded-lg border-2 border-gray-600 bg-gray-800 text-gray-300 text-sm">Draw</button>
      </div>

      <!-- Draw -->
      <div id="sig-draw-fields" class="hidden space-y-2">
        <label for="sig-draw-canvas" class="block text-sm font-medium text-gray-300">Draw your signature</label>
        <canvas id="sig-draw-canvas" tabindex="0" aria-label="Signature drawing area" class="w-full rounded-lg bg-white" style="height: 160px; touch-action: none; cursor: crosshair;"></canvas>
        <div class="flex items-center justify-between gap-3">
          <input type="text" id="sig-draw-name" placeholder="Name for this signature (optional)" class="flex-1 px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-orange-500">
          <button type="button" id="sig-draw-clear" class="min-h-11 px-3 text-sm text-gray-300 hover:text-white">Clear</button>
        </div>
      </div>

      <div id="sig-type-fields" class="space-y-4">
      <!-- Name Input -->
      <div>
        <label for="sig-name-input" class="block text-sm font-medium text-gray-300 mb-2">Your Name</label>
        <input
          type="text"
          id="sig-name-input"
          placeholder="Enter your full name"
          class="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded-lg text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
        >
      </div>

      <!-- Style Selection -->
      <div>
        <label class="block text-sm font-medium text-gray-300 mb-2">Choose Style</label>
        <div id="sig-styles-grid" class="grid grid-cols-2 gap-3">
          <!-- Populated dynamically -->
        </div>
      </div>

      </div>

      <!-- Color Selection -->
      <div>
        <label class="block text-sm font-medium text-gray-300 mb-2">Signature Color</label>
        <div class="flex gap-3">
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#000000" style="background-color: #000000" title="Black"></button>
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#1a365d" style="background-color: #1a365d" title="Navy Blue"></button>
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#dc2626" style="background-color: #dc2626" title="Red"></button>
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#16a34a" style="background-color: #16a34a" title="Green"></button>
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#7c2d12" style="background-color: #7c2d12" title="Brown"></button>
          <button class="sig-color-btn w-10 h-10 rounded-full border-2 border-gray-600" data-color="#7c3aed" style="background-color: #7c3aed" title="Purple"></button>
        </div>
      </div>

      <!-- Preview -->
      <div id="sig-preview-wrap">
        <label class="block text-sm font-medium text-gray-300 mb-2">Preview</label>
        <div class="bg-gray-900 rounded-lg p-4">
          <canvas id="sig-preview-canvas" class="w-full" style="height: 80px;"></canvas>
        </div>
      </div>
    </div>
  `;

  // Setup style selection
  const stylesGrid = document.getElementById('sig-styles-grid');
  if (stylesGrid) {
    SIGNATURE_STYLES.forEach((style) => {
      const styleBtn = document.createElement('button');
      styleBtn.className = `sig-style-btn p-3 rounded-lg border-2 text-left transition-colors ${
        createState.selectedStyle === style.id
          ? 'border-orange-500 bg-gray-700'
          : 'border-gray-600 bg-gray-800 hover:border-gray-500'
      }`;
      styleBtn.dataset.styleId = style.id;
      styleBtn.innerHTML = `
        <span class="block text-white text-lg" style="font-family: '${style.fontFamily}', cursive;">${style.name}</span>
        <span class="block text-xs text-gray-400">${style.description}</span>
      `;
      styleBtn.addEventListener('click', () => {
        createState.selectedStyle = style.id;
        updateStyleSelection();
        renderPreview();
      });
      stylesGrid.appendChild(styleBtn);
    });
  }

  // Setup name input
  const nameInput = document.getElementById(
    'sig-name-input'
  ) as HTMLInputElement;
  nameInput?.addEventListener('input', (e) => {
    createState.name = (e.target as HTMLInputElement).value;
    renderPreview();
    updateCreateButtonState();
  });

  // Setup color selection
  const colorBtns = panel.querySelectorAll('.sig-color-btn');
  colorBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      createState.color = (btn as HTMLElement).dataset.color || '#1a365d';
      updateColorSelection();
      renderPreview();
    });
  });

  panel
    .querySelector('#sig-mode-type')
    ?.addEventListener('click', () => setCreateMode('type'));
  panel
    .querySelector('#sig-mode-draw')
    ?.addEventListener('click', () => setCreateMode('draw'));
  initDrawPad();

  // Initial render
  updateStyleSelection();
  updateColorSelection();
  renderPreview();
}

function setCreateMode(mode: 'type' | 'draw') {
  createState.mode = mode;
  for (const [id, on] of [
    ['sig-mode-type', mode === 'type'],
    ['sig-mode-draw', mode === 'draw'],
  ] as const) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('border-orange-500', on);
    btn.classList.toggle('bg-gray-700', on);
    btn.classList.toggle('text-white', on);
    btn.classList.toggle('border-gray-600', !on);
    btn.classList.toggle('bg-gray-800', !on);
    btn.classList.toggle('text-gray-300', !on);
  }
  document
    .getElementById('sig-type-fields')
    ?.classList.toggle('hidden', mode !== 'type');
  document
    .getElementById('sig-preview-wrap')
    ?.classList.toggle('hidden', mode !== 'type');
  document
    .getElementById('sig-draw-fields')
    ?.classList.toggle('hidden', mode !== 'draw');
  if (mode === 'draw') sizeDrawCanvas();
  updateCreateButtonState();
}

/** The drawing canvas keeps its bitmap at 3x so the saved PNG stays sharp. */
function sizeDrawCanvas() {
  const canvas = document.getElementById(
    'sig-draw-canvas'
  ) as HTMLCanvasElement | null;
  if (!canvas) return;
  if (canvas.width !== CANVAS_WIDTH * DEVICE_PIXEL_RATIO) {
    canvas.width = CANVAS_WIDTH * DEVICE_PIXEL_RATIO;
    canvas.height = CANVAS_HEIGHT * DEVICE_PIXEL_RATIO;
  }
}

function clearDrawing() {
  const canvas = document.getElementById(
    'sig-draw-canvas'
  ) as HTMLCanvasElement | null;
  canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  createState.hasInk = false;
  updateCreateButtonState();
}

function initDrawPad() {
  const canvas = document.getElementById(
    'sig-draw-canvas'
  ) as HTMLCanvasElement | null;
  if (!canvas) return;
  let drawing = false;
  let last: { x: number; y: number } | null = null;

  const point = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / (r.width || 1)) * canvas.width,
      y: ((e.clientY - r.top) / (r.height || 1)) * canvas.height,
    };
  };
  const stroke = (
    from: { x: number; y: number },
    to: { x: number; y: number }
  ) => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.strokeStyle = createState.color;
    ctx.lineWidth = 3 * DEVICE_PIXEL_RATIO;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  };

  canvas.addEventListener('pointerdown', (e) => {
    sizeDrawCanvas();
    drawing = true;
    last = point(e);
    canvas.setPointerCapture?.(e.pointerId);
    stroke(last, { x: last.x + 0.1, y: last.y + 0.1 });
    if (!createState.hasInk) {
      createState.hasInk = true;
      updateCreateButtonState();
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing || !last) return;
    const p = point(e);
    stroke(last, p);
    last = p;
  });
  const end = () => {
    drawing = false;
    last = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', end);
  document
    .getElementById('sig-draw-clear')
    ?.addEventListener('click', clearDrawing);
}

function updateStyleSelection() {
  const styleBtns = document.querySelectorAll('.sig-style-btn');
  styleBtns.forEach((btn) => {
    const styleId = (btn as HTMLElement).dataset.styleId;
    if (styleId === createState.selectedStyle) {
      btn.classList.remove('border-gray-600', 'bg-gray-800');
      btn.classList.add('border-orange-500', 'bg-gray-700');
    } else {
      btn.classList.add('border-gray-600', 'bg-gray-800');
      btn.classList.remove('border-orange-500', 'bg-gray-700');
    }
  });
}

function updateColorSelection() {
  const colorBtns = document.querySelectorAll('.sig-color-btn');
  colorBtns.forEach((btn) => {
    const color = (btn as HTMLElement).dataset.color;
    if (color === createState.color) {
      btn.classList.remove('border-gray-600');
      btn.classList.add('border-orange-500', 'ring-2', 'ring-orange-500');
    } else {
      btn.classList.add('border-gray-600');
      btn.classList.remove('border-orange-500', 'ring-2', 'ring-orange-500');
    }
  });
}

function renderPreview() {
  const canvas = document.getElementById(
    'sig-preview-canvas'
  ) as HTMLCanvasElement;
  if (!canvas) return;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const style = SIGNATURE_STYLES.find(
    (s) => s.id === createState.selectedStyle
  );
  if (!style) return;

  // Set canvas resolution
  canvas.width = CANVAS_WIDTH * DEVICE_PIXEL_RATIO;
  canvas.height = CANVAS_HEIGHT * DEVICE_PIXEL_RATIO;
  ctx.scale(DEVICE_PIXEL_RATIO, DEVICE_PIXEL_RATIO);

  // Clear canvas
  ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

  const displayName = createState.name || 'Your Name';
  const fontSize = 48;

  ctx.font = `${fontSize}px "${style.fontFamily}", cursive`;
  ctx.fillStyle = createState.color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  ctx.fillText(displayName, CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2);
}

/**
 * Trims the empty space around a drawing, so a placed signature fills its
 * box instead of sitting small in a wide, mostly blank image.
 */
function cropToInk(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const ctx = canvas.getContext('2d');
  if (!ctx || !canvas.width || !canvas.height) return canvas;
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height)?.data;
  if (!data) return canvas;
  let minX = width,
    minY = height,
    maxX = -1,
    maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return canvas;
  const pad = 6 * DEVICE_PIXEL_RATIO;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad);
  maxY = Math.min(height - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out
    .getContext('2d')
    ?.drawImage(
      canvas,
      minX,
      minY,
      out.width,
      out.height,
      0,
      0,
      out.width,
      out.height
    );
  return out;
}

async function saveNewSignature() {
  let blob: Blob;
  let name: string;
  let styleId: string;
  if (createState.mode === 'draw') {
    if (!createState.hasInk) return;
    const canvas = cropToInk(
      document.getElementById('sig-draw-canvas') as HTMLCanvasElement
    );
    blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to create blob'))),
        'image/png',
        1.0
      );
    });
    name =
      (
        document.getElementById('sig-draw-name') as HTMLInputElement | null
      )?.value.trim() || 'Drawn signature';
    styleId = 'drawn';
  } else {
    if (!createState.name.trim()) return;

    const style = SIGNATURE_STYLES.find(
      (s) => s.id === createState.selectedStyle
    );
    if (!style) return;

    await document.fonts.load(`48px "${style.fontFamily}"`);

    // Generate PNG blob
    const exportCanvas = document.createElement('canvas');
    renderSignatureCanvas(
      exportCanvas,
      createState.name,
      style.fontFamily,
      createState.color
    );

    blob = await new Promise<Blob>((resolve, reject) => {
      exportCanvas.toBlob(
        (b) => {
          if (b) resolve(b);
          else reject(new Error('Failed to create blob'));
        },
        'image/png',
        1.0
      );
    });
    name = createState.name;
    styleId = createState.selectedStyle;
  }

  const signatures = getSignatures();
  const signature: SavedSignature = {
    id: crypto.randomUUID(),
    name,
    style: styleId,
    color: createState.color,
    createdAt: Date.now(),
    isDefault: signatures.length === 0,
  };

  await saveSignature(signature, blob);

  // Reset form
  createState.name = '';
  const nameInput = document.getElementById(
    'sig-name-input'
  ) as HTMLInputElement;
  if (nameInput) nameInput.value = '';
  const drawName = document.getElementById(
    'sig-draw-name'
  ) as HTMLInputElement | null;
  if (drawName) drawName.value = '';
  clearDrawing();
  renderPreview();

  // Opened from the signing editor: place the new signature straight away.
  if (onSelectCallback) {
    onSelectCallback(URL.createObjectURL(blob));
    document.getElementById('close-signature-library')?.click();
    return;
  }

  // Switch to saved tab and refresh
  switchToTab('saved');
  await renderSignaturesList();
}
