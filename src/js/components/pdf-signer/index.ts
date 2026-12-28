/**
 * PDF Signer - Main orchestrator for DocuSign-like PDF signing experience
 *
 * Combines:
 * - PDFRenderer: Renders PDF pages to canvas
 * - AnnotationLayer: Manages draggable overlays
 * - SignerToolbar: Left sidebar with tools
 */

import { PDFRenderer } from './pdf-renderer.js';
import { AnnotationLayer } from './annotation-layer.js';
import { SignerToolbar, type AnnotationType } from './toolbar.js';
import type {
  Annotation,
  SignerState,
  PageDimensions,
  TextStyle,
} from './types.js';
import { PDFDocument } from 'pdf-lib';
import { drawTextBox, getTextStyle } from './text-style.js';
import { removeImageBackground } from './image-background.js';
import { downloadFile } from '../../utils/helpers.js';
import {
  addMarksIncrementally,
  countDigitalSignatures,
  type StampMark,
} from '../../utils/pdf-incremental.js';
import { signAsOrg, type OrgPlacement } from '../../utils/org-sign.js';

const SIZE_KEY = 'champdf_signer_sizes_v1';
type SizeMemory = Partial<Record<string, { width: number; height: number }>>;
function readSizes(): SizeMemory {
  try {
    return JSON.parse(localStorage.getItem(SIZE_KEY) || '{}') as SizeMemory;
  } catch {
    return {};
  }
}
function rememberSize(kind: string, width: number, height: number) {
  try {
    localStorage.setItem(
      SIZE_KEY,
      JSON.stringify({ ...readSizes(), [kind]: { width, height } })
    );
  } catch {
    /* storage blocked: sizes just aren't remembered */
  }
}
async function imageAspect(url: string): Promise<number | null> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img.naturalWidth && img.naturalHeight
      ? img.naturalWidth / img.naturalHeight
      : null;
  } catch {
    return null;
  }
}
const hexToRgb = (hex = '#000000'): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

export class PDFSigner {
  private state: SignerState = {
    pdfDoc: null,
    currentPage: 1,
    totalPages: 0,
    scale: 1.0,
    annotations: [],
    selectedAnnotation: null,
  };

  private renderer: PDFRenderer;
  private annotationLayer: AnnotationLayer;
  private toolbar: SignerToolbar;
  private file: File | null = null;
  private canvasContainer: HTMLElement;
  private annotationContainer: HTMLElement;
  private pageContainer: HTMLElement | null = null;
  private scrollContainer: HTMLElement | null = null;
  private onPageChange?: (current: number, total: number) => void;
  private onZoomChange?: (scale: number) => void;
  private events = new AbortController();
  private imageProcessing = false;
  /** Digital signatures already in the loaded file (0 = unsigned). */
  private existingSignatures = 0;
  private pageSizes: { width: number; height: number }[] = [];
  /** Name drawn on Champions Group boxes; set when the user may sign as the group. */
  orgSignName: string | null = null;

  constructor(
    canvasContainer: HTMLElement,
    annotationContainer: HTMLElement,
    toolbarContainer: HTMLElement,
    options?: {
      onPageChange?: (current: number, total: number) => void;
      onZoomChange?: (scale: number) => void;
    }
  ) {
    this.canvasContainer = canvasContainer;
    this.annotationContainer = annotationContainer;
    this.pageContainer = canvasContainer.parentElement;
    this.scrollContainer = document.getElementById('pdf-scroll-container');
    this.onPageChange = options?.onPageChange;
    this.onZoomChange = options?.onZoomChange;

    this.renderer = new PDFRenderer(canvasContainer);

    this.annotationLayer = new AnnotationLayer(
      annotationContainer,
      (annotation) => this.updateAnnotation(annotation),
      (id) => {
        this.state.selectedAnnotation = id;
        this.toolbar.setSelection(
          this.state.annotations.find((a) => a.id === id) || null
        );
      }
    );

    this.toolbar = new SignerToolbar(toolbarContainer, {
      onAddAnnotation: (type, data) => this.addAnnotation(type, data),
      onDeleteSelected: () => this.deleteSelected(),
      onDuplicateSelected: () => this.duplicateSelected(),
      onCopySelectedToPages: (pages) => this.copySelectedToPages(pages),
      onUpdateTextStyle: (style) => this.updateSelectedTextStyle(style),
      onRemoveImageBackground: (tolerance) =>
        this.removeSelectedImageBackground(tolerance),
      onRestoreImageBackground: () => this.restoreSelectedImageBackground(),
    });

    this.annotationLayer.onDelete = (id) => {
      this.state.selectedAnnotation = id;
      this.deleteSelected();
    };
    // Remember the size people settle on, per field kind. For images the
    // height is re-derived from each image's own proportions when placed.
    this.annotationLayer.onResize = (a) =>
      rememberSize(a.data.imageUrl ? 'signature' : a.type, a.width, a.height);

    this.setupDropZone();
    this.setupKeyboardShortcuts();
  }

  /** Enable the company signature for users the server allows. */
  setOrgSign(status: import('../../utils/org-sign.js').OrgSignStatus | null) {
    this.orgSignName = status?.can_sign
      ? status.display_name || 'Champions Group'
      : null;
    this.toolbar.setOrgSign(status);
  }

  /** How many digital signatures the loaded PDF already carries. */
  get signatureCount(): number {
    return this.existingSignatures;
  }

  /** Fields the user has placed in this session (signatures, text, dates...). */
  get fieldCount(): number {
    return this.state.annotations.length;
  }

  async loadPDF(file: File) {
    this.file = file;
    const bytes = new Uint8Array(await file.arrayBuffer());
    this.existingSignatures = countDigitalSignatures(bytes);
    try {
      const doc = await PDFDocument.load(bytes, {
        updateMetadata: false,
        ignoreEncryption: true,
      });
      this.pageSizes = doc.getPages().map((p) => p.getSize());
    } catch {
      this.pageSizes = [];
    }
    this.toolbar.setSignedCount(this.existingSignatures);
    const { totalPages } = await this.renderer.loadPDF(file);
    this.state.totalPages = totalPages;
    this.state.currentPage = 1;
    this.state.annotations = [];
    await this.renderCurrentPage();
    this.notifyPageChange();
  }

  private async renderCurrentPage() {
    const dims = await this.renderer.renderPage(this.state.currentPage);
    if (!dims) return; // a newer page flip took over

    // Sync annotation container size with canvas
    this.syncAnnotationLayerSize(dims);

    // Clear and re-render annotations for this page
    this.annotationLayer.clear();
    this.annotationLayer.setScale(this.state.scale);
    this.state.annotations
      .filter((a) => a.page === this.state.currentPage)
      .forEach((a) => this.annotationLayer.addAnnotation(a));

    // Update selection state
    this.toolbar.setSelection(null);
    this.state.selectedAnnotation = null;
  }

  private syncAnnotationLayerSize(dims: PageDimensions) {
    // The annotation overlay uses absolute inset-0 within pdf-page-container
    // We just need to ensure the page container is sized correctly
    if (this.pageContainer) {
      this.pageContainer.style.width = `${dims.width}px`;
      this.pageContainer.style.height = `${dims.height}px`;
    }
  }

  private setupDropZone() {
    const container = this.annotationContainer;

    container.addEventListener(
      'dragover',
      (e) => {
        e.preventDefault();
        container.classList.add('ring-2', 'ring-orange-500', 'ring-inset');
      },
      { signal: this.events.signal }
    );

    container.addEventListener(
      'dragleave',
      (e) => {
        // Only remove highlight if leaving the container entirely
        const rect = container.getBoundingClientRect();
        const x = e.clientX;
        const y = e.clientY;
        if (
          x < rect.left ||
          x > rect.right ||
          y < rect.top ||
          y > rect.bottom
        ) {
          container.classList.remove('ring-2', 'ring-orange-500', 'ring-inset');
        }
      },
      { signal: this.events.signal }
    );

    container.addEventListener(
      'drop',
      (e) => {
        e.preventDefault();
        container.classList.remove('ring-2', 'ring-orange-500', 'ring-inset');

        const dataStr = (e as DragEvent).dataTransfer?.getData(
          'application/json'
        );
        if (dataStr) {
          try {
            const data = JSON.parse(dataStr);
            const rect = container.getBoundingClientRect();
            const x = ((e.clientX - rect.left) / rect.width) * 100;
            const y = ((e.clientY - rect.top) / rect.height) * 100;

            this.addAnnotation(data.type, { imageUrl: data.imageUrl }, x, y);
          } catch (err) {
            console.error('Failed to parse drop data:', err);
          }
        }
      },
      { signal: this.events.signal }
    );
  }

  private async addAnnotation(
    type: AnnotationType,
    data?: { imageUrl?: string },
    x?: number,
    y?: number
  ) {
    // If no position provided, calculate visible viewport center
    if (x === undefined || y === undefined) {
      const viewportCenter = this.getVisibleViewportCenter();
      x = viewportCenter.x;
      y = viewportCenter.y;
    }

    // Default sizes; the size people last settled on wins.
    let width = 20;
    let height = 8;

    if (type === 'checkbox') {
      width = 3;
      height = 3;
    } else if (type === 'date') {
      width = 15;
      height = 4;
    } else if (type === 'text') {
      width = 25;
      height = 12;
    } else if (type === 'initials') {
      width = 10;
      height = 6;
    } else if (type === 'digital') {
      const pg = this.pageSizes[this.state.currentPage - 1];
      width = pg ? (180 / pg.width) * 100 : 30;
      height = pg ? (62 / pg.height) * 100 : 8;
    }
    const remembered = readSizes()[data?.imageUrl ? 'signature' : type];
    if (remembered && type !== 'digital') {
      width = remembered.width;
      height = remembered.height;
    }

    // Fit the box to the image so there is no empty margin around a signature.
    if (data?.imageUrl && this.pageContainer) {
      const img = new Image();
      img.src = data.imageUrl;
      try {
        await img.decode();
        const page = this.pageContainer.getBoundingClientRect();
        if (img.naturalWidth && page.width && page.height)
          height =
            (((width / 100) * page.width * img.naturalHeight) /
              img.naturalWidth /
              page.height) *
            100;
      } catch {
        // keep the default box if the image cannot be decoded
      }
    }

    const annotation: Annotation = {
      id: crypto.randomUUID(),
      type,
      page: this.state.currentPage,
      x: Math.max(0, Math.min(100 - width, x - width / 2)),
      y: Math.max(0, Math.min(100 - height, y - height / 2)),
      width,
      height,
      data: {
        imageUrl: data?.imageUrl,
        text:
          type === 'date'
            ? new Date().toLocaleDateString()
            : type === 'digital'
              ? this.orgSignName || 'Champions Group'
              : undefined,
        checked: type === 'checkbox' ? false : undefined,
        ...(type === 'text' ? getTextStyle({}) : {}),
      },
    };

    this.state.annotations.push(annotation);
    this.annotationLayer.addAnnotation(annotation);
    this.annotationLayer.select(annotation.id);

    if (data?.imageUrl) {
      // Fit the box to the image's own proportions so it never sits in a
      // stretched frame. Runs after placement so adding stays instant.
      const placedWidth = annotation.width;
      const placedHeight = annotation.height;
      void imageAspect(data.imageUrl).then((ratio) => {
        const pg = this.pageSizes[annotation.page - 1];
        if (!ratio || !pg || !this.state.annotations.includes(annotation))
          return;
        if (
          annotation.width !== placedWidth ||
          annotation.height !== placedHeight
        )
          return; // already resized by hand
        const centerY = annotation.y + annotation.height / 2;
        annotation.height = Math.min(
          90,
          (annotation.width * pg.width) / ratio / pg.height
        );
        annotation.y = Math.max(
          0,
          Math.min(100 - annotation.height, centerY - annotation.height / 2)
        );
        if (annotation.page === this.state.currentPage)
          this.annotationLayer.refresh(annotation);
      });
    }
  }

  private getVisibleViewportCenter(): { x: number; y: number } {
    if (!this.scrollContainer || !this.pageContainer) {
      return { x: 50, y: 50 };
    }

    const containerRect = this.pageContainer.getBoundingClientRect();
    const scrollRect = this.scrollContainer.getBoundingClientRect();

    // Calculate the visible portion of the PDF
    const visibleTop = Math.max(0, scrollRect.top - containerRect.top);
    const visibleBottom = Math.min(
      containerRect.height,
      scrollRect.bottom - containerRect.top
    );
    const visibleLeft = Math.max(0, scrollRect.left - containerRect.left);
    const visibleRight = Math.min(
      containerRect.width,
      scrollRect.right - containerRect.left
    );

    // Center of visible area as percentage
    const centerX =
      ((visibleLeft + visibleRight) / 2 / containerRect.width) * 100;
    const centerY =
      ((visibleTop + visibleBottom) / 2 / containerRect.height) * 100;

    // Clamp to valid range
    return {
      x: Math.max(10, Math.min(90, centerX)),
      y: Math.max(10, Math.min(90, centerY)),
    };
  }

  private updateAnnotation(updated: Annotation) {
    const idx = this.state.annotations.findIndex((a) => a.id === updated.id);
    if (idx !== -1) {
      this.state.annotations[idx] = updated;
    }
  }

  deleteSelected() {
    if (this.state.selectedAnnotation) {
      this.state.annotations = this.state.annotations.filter(
        (a) => a.id !== this.state.selectedAnnotation
      );
      this.annotationLayer.removeAnnotation(this.state.selectedAnnotation);
      this.state.selectedAnnotation = null;
      this.toolbar.setSelection(null);
    }
  }

  /** Copy the selected field a little below/right of itself on the same page. */
  duplicateSelected() {
    const a = this.state.annotations.find(
      (x) => x.id === this.state.selectedAnnotation
    );
    if (!a) return;
    const copy: Annotation = {
      ...a,
      id: crypto.randomUUID(),
      x: Math.min(100 - a.width, a.x + 2),
      y: Math.min(100 - a.height, a.y + 2),
      data: { ...a.data },
    };
    this.state.annotations.push(copy);
    this.annotationLayer.addAnnotation(copy);
    this.annotationLayer.select(copy.id);
  }

  /**
   * Put the selected field at the same spot on other pages ("all", or a list
   * like [19, 23]). Pages that already have an identical copy are skipped.
   */
  copySelectedToPages(pages: number[] | 'all'): number {
    const a = this.state.annotations.find(
      (x) => x.id === this.state.selectedAnnotation
    );
    if (!a) return 0;
    const targets = (
      pages === 'all'
        ? Array.from({ length: this.state.totalPages }, (_, i) => i + 1)
        : pages
    ).filter((p) => p >= 1 && p <= this.state.totalPages && p !== a.page);
    let added = 0;
    for (const page of targets) {
      const dup = this.state.annotations.some(
        (x) =>
          x.page === page &&
          x.type === a.type &&
          x.data.imageUrl === a.data.imageUrl &&
          Math.abs(x.x - a.x) < 0.5 &&
          Math.abs(x.y - a.y) < 0.5
      );
      if (dup) continue;
      this.state.annotations.push({
        ...a,
        id: crypto.randomUUID(),
        page,
        data: { ...a.data },
      });
      added++;
    }
    return added;
  }

  private setupKeyboardShortcuts() {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Only handle if not typing in an input
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.state.selectedAnnotation) {
          e.preventDefault();
          this.deleteSelected();
        }
      } else if (e.key === 'Escape') {
        this.annotationLayer.select(null);
        this.toolbar.setSelection(null);
      } else if (e.key.startsWith('Arrow') && this.state.selectedAnnotation) {
        const a = this.state.annotations.find(
          (x) => x.id === this.state.selectedAnnotation
        );
        if (!a) return;
        e.preventDefault();
        const step = e.shiftKey ? 2 : 0.25;
        if (e.key === 'ArrowLeft') a.x = Math.max(0, a.x - step);
        if (e.key === 'ArrowRight') a.x = Math.min(100 - a.width, a.x + step);
        if (e.key === 'ArrowUp') a.y = Math.max(0, a.y - step);
        if (e.key === 'ArrowDown') a.y = Math.min(100 - a.height, a.y + step);
        this.annotationLayer.refresh(a);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
        if (this.state.selectedAnnotation) {
          e.preventDefault();
          this.duplicateSelected();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, {
      signal: this.events.signal,
    });
  }

  async goToPage(page: number) {
    if (
      page >= 1 &&
      page <= this.state.totalPages &&
      page !== this.state.currentPage
    ) {
      this.state.currentPage = page;
      await this.renderCurrentPage();
      this.notifyPageChange();
    }
  }

  async nextPage() {
    if (this.state.currentPage < this.state.totalPages) {
      await this.goToPage(this.state.currentPage + 1);
    }
  }

  async prevPage() {
    if (this.state.currentPage > 1) {
      await this.goToPage(this.state.currentPage - 1);
    }
  }

  // Zoom methods
  async setZoom(scale: number) {
    this.state.scale = Math.max(0.5, Math.min(3, scale));
    this.renderer.setScale(this.state.scale);
    await this.renderCurrentPage();
    this.onZoomChange?.(this.state.scale);
  }

  async zoomIn() {
    await this.setZoom(this.state.scale + 0.25);
  }

  async zoomOut() {
    await this.setZoom(this.state.scale - 0.25);
  }

  async fitToWidth(containerWidth: number) {
    const pdfWidth = this.renderer.getOriginalPageWidth();
    if (pdfWidth > 0) {
      const scale = (containerWidth - 48) / pdfWidth; // 48px for padding
      await this.setZoom(scale);
    }
  }

  getZoom(): number {
    return this.state.scale;
  }

  private notifyPageChange() {
    this.onPageChange?.(this.state.currentPage, this.state.totalPages);
  }

  async savePDF(
    opts: { reason?: string; location?: string } = {}
  ): Promise<void> {
    if (this.imageProcessing)
      throw new Error(
        'Wait for image background cleanup to finish before saving.'
      );
    if (!this.file) {
      throw new Error('No PDF file loaded');
    }

    const original = new Uint8Array(await this.file.arrayBuffer());
    const marks = this.state.annotations.filter((a) => a.type !== 'digital');
    const digital = this.state.annotations.filter((a) => a.type === 'digital');

    let bytes: Uint8Array;
    if (!marks.length) {
      bytes = original;
    } else if (this.existingSignatures > 0) {
      // Never rewrite a signed file: add the marks as a new revision.
      bytes = await addMarksIncrementally(
        original,
        await this.toStampMarks(marks)
      );
    } else {
      bytes = await this.flattenMarks(original, marks);
    }

    if (digital.length) {
      const placements: OrgPlacement[] = digital.map((a) => {
        const { width: pw, height: ph } = this.pageSizes[a.page - 1] ?? {
          width: 612,
          height: 792,
        };
        const w = (a.width / 100) * pw;
        const h = (a.height / 100) * ph;
        return {
          page: a.page,
          x: (a.x / 100) * pw,
          y: ph - (a.y / 100) * ph - h,
          width: w,
          height: h,
        };
      });
      bytes = await signAsOrg(bytes, this.file.name, placements, opts);
    }

    const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
    const base = this.file.name.replace(/^signed_/i, '');
    downloadFile(blob, `signed_${base}`);
  }

  /** PDF-space rectangle for an annotation (origin bottom-left). */
  private rectFor(a: Annotation) {
    const { width: pw, height: ph } = this.pageSizes[a.page - 1] ?? {
      width: 612,
      height: 792,
    };
    const w = (a.width / 100) * pw;
    const h = (a.height / 100) * ph;
    return {
      x: (a.x / 100) * pw,
      y: ph - (a.y / 100) * ph - h,
      width: w,
      height: h,
    };
  }

  private async imageBytes(
    url: string
  ): Promise<{ bytes: Uint8Array; jpeg: boolean }> {
    const response = await fetch(url);
    const mime = response.headers.get('content-type') || '';
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      jpeg: mime.includes('jpeg') || mime.includes('jpg'),
    };
  }

  private async toStampMarks(list: Annotation[]): Promise<StampMark[]> {
    const out: StampMark[] = [];
    for (const a of list) {
      const r = { page: a.page, ...this.rectFor(a) };
      if (
        (a.type === 'signature' || a.type === 'initials') &&
        a.data.imageUrl
      ) {
        out.push({
          ...r,
          kind: 'image',
          image: await this.imageBytes(a.data.imageUrl),
          label: 'Signature',
        });
      } else if (a.type === 'checkbox') {
        if (a.data.checked)
          out.push({ ...r, kind: 'check', label: 'Checkbox' });
      } else if (a.data.text) {
        const style = getTextStyle(a.data);
        out.push({
          ...r,
          kind: 'text',
          text: a.data.text,
          fontSize: a.type === 'text' ? style.fontSize : undefined,
          color: a.type === 'text' ? hexToRgb(style.color) : undefined,
          label: a.type === 'date' ? 'Date' : 'Text',
        });
      }
    }
    return out;
  }

  /** Unsigned files: draw the marks into the page content (original behaviour). */
  private async flattenMarks(
    original: Uint8Array,
    list: Annotation[]
  ): Promise<Uint8Array> {
    const pdfDoc = await PDFDocument.load(original);
    const pages = pdfDoc.getPages();

    for (const annotation of list) {
      if (annotation.page < 1 || annotation.page > pages.length) continue;

      const page = pages[annotation.page - 1];
      const { width: pageWidth, height: pageHeight } = page.getSize();

      const x = (annotation.x / 100) * pageWidth;
      const w = (annotation.width / 100) * pageWidth;
      const h = (annotation.height / 100) * pageHeight;
      // PDF coordinates start from bottom-left, so we need to flip Y
      const y = pageHeight - (annotation.y / 100) * pageHeight - h;

      if (
        (annotation.type === 'signature' || annotation.type === 'initials') &&
        annotation.data.imageUrl
      ) {
        try {
          const { bytes: imageBytes, jpeg } = await this.imageBytes(
            annotation.data.imageUrl
          );
          const image = jpeg
            ? await pdfDoc.embedJpg(imageBytes)
            : await pdfDoc.embedPng(imageBytes);
          const fitted = image.scaleToFit(w, h);
          page.drawImage(image, {
            x: x + (w - fitted.width) / 2,
            y: y + (h - fitted.height) / 2,
            ...fitted,
          });
        } catch (err) {
          console.error('Failed to embed signature image:', err);
          throw new Error(
            'Unable to save a signature image. Restore it or upload it again before saving.',
            { cause: err }
          );
        }
      } else if (annotation.type === 'initials' && annotation.data.text) {
        page.drawText(annotation.data.text, {
          x: x + w * 0.1,
          y: y + h * 0.3,
          size: Math.min(w, h) * 0.4,
        });
      } else if (annotation.type === 'text') {
        await drawTextBox(pdfDoc, page, annotation);
      } else if (annotation.type === 'date') {
        const text = annotation.data.text || '';
        if (text) {
          const fontSize = Math.min(12, Math.max(8, h * 0.8));
          page.drawText(text, {
            x: x + 2,
            y: y + (h - fontSize) / 2,
            size: fontSize,
            maxWidth: w - 4,
            wordBreaks: [' '],
            lineHeight: fontSize * 1.2,
          });
        }
      } else if (annotation.type === 'checkbox' && annotation.data.checked) {
        page.drawLine({
          start: { x: x + w * 0.2, y: y + h * 0.5 },
          end: { x: x + w * 0.4, y: y + h * 0.25 },
          thickness: 1.5,
        });
        page.drawLine({
          start: { x: x + w * 0.4, y: y + h * 0.25 },
          end: { x: x + w * 0.8, y: y + h * 0.8 },
          thickness: 1.5,
        });
      }
    }
    return pdfDoc.save();
  }

  getPageInfo() {
    return {
      current: this.state.currentPage,
      total: this.state.totalPages,
    };
  }

  getAnnotations(): Annotation[] {
    return [...this.state.annotations];
  }

  hasAnnotations(): boolean {
    return this.state.annotations.length > 0;
  }

  async refreshToolbar() {
    await this.toolbar.refresh();
  }

  private updateSelectedTextStyle(style: Partial<TextStyle>) {
    const annotation = this.state.annotations.find(
      (a) => a.id === this.state.selectedAnnotation
    );
    if (!annotation || annotation.type !== 'text') return;
    Object.assign(
      annotation.data,
      getTextStyle({ ...annotation.data, ...style })
    );
    this.annotationLayer.updateTextStyle(annotation);
    this.toolbar.setSelection(annotation);
  }

  private async removeSelectedImageBackground(tolerance: number) {
    const annotation = this.state.annotations.find(
      (a) => a.id === this.state.selectedAnnotation
    );
    if (!annotation?.data.imageUrl) return;
    const original =
      annotation.data.originalImageUrl || annotation.data.imageUrl;
    this.imageProcessing = true;
    let processed: string;
    try {
      processed = await removeImageBackground(original, tolerance);
    } finally {
      this.imageProcessing = false;
    }
    // Selection, page or document may have changed while the image decoded.
    if (!this.state.annotations.includes(annotation)) return;
    annotation.data.originalImageUrl = original;
    annotation.data.imageUrl = processed;
    this.annotationLayer.updateAnnotationContent(annotation);
    if (this.state.selectedAnnotation === annotation.id)
      this.toolbar.setSelection(annotation);
  }

  private restoreSelectedImageBackground() {
    const annotation = this.state.annotations.find(
      (a) => a.id === this.state.selectedAnnotation
    );
    if (!annotation?.data.originalImageUrl) return;
    annotation.data.imageUrl = annotation.data.originalImageUrl;
    delete annotation.data.originalImageUrl;
    this.annotationLayer.updateAnnotationContent(annotation);
    this.toolbar.setSelection(annotation);
  }

  destroy() {
    this.events.abort();
    this.annotationLayer.destroy();
    this.state.annotations = [];
    this.state.selectedAnnotation = null;
    this.file = null;
    this.toolbar.destroy();
  }
}

export type { Annotation, SignerState, PageDimensions } from './types.js';
