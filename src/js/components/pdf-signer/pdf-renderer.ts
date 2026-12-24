/**
 * PDF Renderer - Renders PDF pages to canvas using PDF.js
 */

import { getPDFDocument } from '../../utils/helpers.js';
import type { PageDimensions } from './types.js';

export class PDFRenderer {
  private pdfDoc: any = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private scale = 1.0;
  private currentPage = 1;
  private container: HTMLElement;
  private originalPageWidth = 0;
  private originalPageHeight = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdf.js RenderTask
  private renderTask: any = null;
  private renderSeq = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pdf-canvas block';
    this.ctx = this.canvas.getContext('2d')!;
    container.appendChild(this.canvas);
  }

  async loadPDF(file: File): Promise<{ totalPages: number }> {
    const arrayBuffer = await file.arrayBuffer();
    this.pdfDoc = await getPDFDocument({ data: arrayBuffer }).promise;
    return { totalPages: this.pdfDoc.numPages };
  }

  /**
   * Render a page. A newer call cancels an older one still drawing (fast page
   * flips used to throw "same canvas during multiple render() operations" and
   * leave a blank page). Returns null when superseded. Draws at the screen's
   * pixel density so signatures and small print stay sharp on retina screens.
   */
  async renderPage(pageNum: number): Promise<PageDimensions | null> {
    if (!this.pdfDoc) {
      throw new Error('PDF not loaded');
    }
    const seq = ++this.renderSeq;
    if (this.renderTask) {
      try {
        this.renderTask.cancel();
      } catch {
        /* already finished */
      }
    }

    const page = await this.pdfDoc.getPage(pageNum);
    if (seq !== this.renderSeq) return null;

    // Store original (unscaled) dimensions
    const originalViewport = page.getViewport({ scale: 1.0 });
    this.originalPageWidth = originalViewport.width;
    this.originalPageHeight = originalViewport.height;

    const viewport = page.getViewport({ scale: this.scale });
    const dpr = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
    this.canvas.width = Math.floor(viewport.width * dpr);
    this.canvas.height = Math.floor(viewport.height * dpr);
    this.canvas.style.width = `${viewport.width}px`;
    this.canvas.style.height = `${viewport.height}px`;

    this.renderTask = page.render({
      canvasContext: this.ctx,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    try {
      await this.renderTask.promise;
    } catch (err) {
      if ((err as { name?: string })?.name === 'RenderingCancelledException')
        return null;
      throw err;
    } finally {
      if (seq === this.renderSeq) this.renderTask = null;
    }
    if (seq !== this.renderSeq) return null;

    this.currentPage = pageNum;
    return { width: viewport.width, height: viewport.height };
  }

  getPageDimensions(): PageDimensions {
    return {
      width: parseFloat(this.canvas.style.width) || this.canvas.width,
      height: parseFloat(this.canvas.style.height) || this.canvas.height,
    };
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  setScale(scale: number) {
    this.scale = scale;
  }

  getScale(): number {
    return this.scale;
  }

  getCurrentPage(): number {
    return this.currentPage;
  }

  getOriginalPageWidth(): number {
    return this.originalPageWidth;
  }

  getOriginalPageHeight(): number {
    return this.originalPageHeight;
  }
}
