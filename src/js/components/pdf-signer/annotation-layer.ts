/**
 * Annotation Layer - Manages draggable/resizable annotation overlays
 */

import type { Annotation } from './types.js';
import { getTextStyle, TEXT_FONTS } from './text-style.js';

export class AnnotationLayer {
  private container: HTMLElement;
  private annotations: Map<string, HTMLElement> = new Map();
  private selectedId: string | null = null;
  private scale = 1;
  private events = new AbortController();
  private containerEvents = new AbortController();
  private onUpdate: (annotation: Annotation) => void;
  private onSelect: (id: string | null) => void;
  /** Set by the editor: remove a field from its × button. */
  onDelete?: (id: string) => void;
  /** Set by the editor: remember the size people settle on. */
  onResize?: (annotation: Annotation) => void;

  constructor(
    container: HTMLElement,
    onUpdate: (annotation: Annotation) => void,
    onSelect: (id: string | null) => void
  ) {
    this.container = container;
    this.onUpdate = onUpdate;
    this.onSelect = onSelect;
    this.setupContainerEvents();
  }

  private setupContainerEvents() {
    // Deselect when clicking container background
    this.container.addEventListener(
      'click',
      (e) => {
        if (e.target === this.container) {
          this.select(null);
        }
      },
      { signal: this.containerEvents.signal }
    );
  }

  addAnnotation(annotation: Annotation): HTMLElement {
    const el = document.createElement('div');
    el.id = `annotation-${annotation.id}`;
    el.className =
      'annotation-box absolute cursor-move border-2 border-transparent hover:border-orange-400 transition-colors';
    el.style.left = `${annotation.x}%`;
    el.style.top = `${annotation.y}%`;
    el.style.width = `${annotation.width}%`;
    el.style.height = `${annotation.height}%`;

    // Render content based on type
    this.renderAnnotationContent(el, annotation);

    this.makeDraggable(el, annotation);
    this.makeSelectable(el, annotation);
    this.addResizeHandles(el, annotation);

    this.container.appendChild(el);
    this.annotations.set(annotation.id, el);
    return el;
  }

  private renderAnnotationContent(el: HTMLElement, annotation: Annotation) {
    if (annotation.type === 'digital') {
      el.innerHTML = `
        <div class="w-full h-full flex flex-col justify-center gap-0.5 px-2 bg-emerald-50/90 border-2 border-dashed border-emerald-600 rounded text-emerald-900 overflow-hidden pointer-events-none">
          <span class="text-[11px] font-semibold leading-tight truncate"></span>
          <span class="text-[10px] leading-tight opacity-80">Digital signature. Applied on save.</span>
        </div>`;
      const label = el.querySelector('span');
      if (label) label.textContent = annotation.data.text || 'Champions Group';
      return;
    }
    if (annotation.type === 'signature' && annotation.data.imageUrl) {
      el.innerHTML = `<img src="${annotation.data.imageUrl}" class="w-full h-full object-contain pointer-events-none" alt="Signature">`;
    } else if (annotation.type === 'initials') {
      if (annotation.data.imageUrl) {
        el.innerHTML = `<img src="${annotation.data.imageUrl}" class="w-full h-full object-contain pointer-events-none" alt="Initials">`;
      } else {
        // Render initials as editable text input in signature style
        el.innerHTML = `
          <div class="w-full h-full flex items-center justify-center bg-white/90 border-2 border-indigo-400 rounded">
            <input type="text"

              placeholder="AB"
              maxlength="4"
              class="w-full h-full text-center text-2xl bg-transparent border-none outline-none text-indigo-800 pointer-events-auto uppercase"
              style="font-family: 'Dancing Script', cursive, serif;"
            >
          </div>
        `;
        // Handle input changes
        const input = el.querySelector('input');
        if (input) {
          input.value = annotation.data.text || '';
          input.setAttribute('aria-label', 'Initials');
        }
        input?.addEventListener('input', (e) => {
          annotation.data.text = (
            e.target as HTMLInputElement
          ).value.toUpperCase();
          this.onUpdate(annotation);
        });
        input?.addEventListener('click', (e) => e.stopPropagation());
        input?.addEventListener('mousedown', (e) => e.stopPropagation());
      }
    } else if (annotation.type === 'date') {
      el.innerHTML = `
        <div class="w-full h-full flex items-center justify-center bg-yellow-100/80 border border-yellow-400 rounded">
          <input type="text"

            class="w-full h-full text-center bg-transparent border-none outline-none text-gray-800 pointer-events-auto text-sm"
          >
        </div>
      `;
      const input = el.querySelector('input');
      if (input) {
        input.value = annotation.data.text ?? new Date().toLocaleDateString();
        input.setAttribute('aria-label', 'Date');
      }
      input?.addEventListener('input', (e) => {
        annotation.data.text = (e.target as HTMLInputElement).value;
        this.onUpdate(annotation);
      });
      input?.addEventListener('click', (e) => e.stopPropagation());
      input?.addEventListener('mousedown', (e) => e.stopPropagation());
    } else if (annotation.type === 'text') {
      el.innerHTML = `
        <div class="w-full h-full flex items-center bg-blue-100/80 border border-blue-400 rounded">
          <textarea
            placeholder="Type text here..."
            class="w-full h-full p-1 bg-transparent border-none outline-none text-gray-800 pointer-events-auto resize-none text-sm leading-tight"
            aria-label="Text box content"
          ></textarea>
        </div>
      `;
      const input = el.querySelector('textarea');
      if (input) {
        input.value = annotation.data.text || '';
        this.applyTextStyle(input, annotation);
        input.addEventListener('focus', () => this.select(annotation.id));
      }
      input?.addEventListener('input', (e) => {
        annotation.data.text = (e.target as HTMLTextAreaElement).value;
        this.onUpdate(annotation);
      });
      input?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.select(annotation.id);
      });
      input?.addEventListener('mousedown', (e) => e.stopPropagation());
    } else if (annotation.type === 'checkbox') {
      const checked = annotation.data.checked ? 'checked' : '';
      // We scale the checkbox relative to its container to make it match user sizing
      el.innerHTML = `
        <div class="w-full h-full flex items-center justify-center bg-white border border-gray-400 rounded">
          <input type="checkbox" ${checked} class="w-full h-full pointer-events-auto cursor-pointer m-0 p-0" style="min-width: 100%; min-height: 100%;">
        </div>
      `;
      // Handle checkbox changes
      const checkbox = el.querySelector('input');
      checkbox?.addEventListener('change', (e) => {
        annotation.data.checked = (e.target as HTMLInputElement).checked;
        this.onUpdate(annotation);
      });
      // Prevent drag conflicts when interacting with the checkbox
      checkbox?.addEventListener('mousedown', (e) => e.stopPropagation());
      checkbox?.addEventListener('click', (e) => e.stopPropagation());
    }
  }

  /** Mouse, touch and pen: one pointer path, captured so fast drags never drop. */
  private makeDraggable(el: HTMLElement, annotation: Annotation) {
    let start: { x: number; y: number; left: number; top: number } | null =
      null;
    el.style.touchAction = 'none';

    el.addEventListener('pointerdown', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.resize-handle, .annot-delete')) return;
      if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
      if (e.button !== 0) return;
      start = {
        x: e.clientX,
        y: e.clientY,
        left: annotation.x,
        top: annotation.y,
      };
      el.setPointerCapture(e.pointerId);
      el.classList.add('cursor-grabbing');
      this.select(annotation.id);
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (!start) return;
      const r = this.container.getBoundingClientRect();
      annotation.x = clamp(
        start.left + ((e.clientX - start.x) / r.width) * 100,
        0,
        100 - annotation.width
      );
      annotation.y = clamp(
        start.top + ((e.clientY - start.y) / r.height) * 100,
        0,
        100 - annotation.height
      );
      this.position(el, annotation);
    });
    const end = (e: PointerEvent) => {
      if (!start) return;
      start = null;
      if (el.hasPointerCapture(e.pointerId))
        el.releasePointerCapture(e.pointerId);
      el.classList.remove('cursor-grabbing');
      this.onUpdate(annotation);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  private position(el: HTMLElement, annotation: Annotation) {
    el.style.left = `${annotation.x}%`;
    el.style.top = `${annotation.y}%`;
    el.style.width = `${annotation.width}%`;
    el.style.height = `${annotation.height}%`;
  }

  /** Re-apply a model change (keyboard nudge, copy) to its element. */
  refresh(annotation: Annotation) {
    const el = this.annotations.get(annotation.id);
    if (el) this.position(el, annotation);
  }

  private makeSelectable(el: HTMLElement, annotation: Annotation) {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') return;
      e.stopPropagation();
      this.select(annotation.id);
    });
  }

  select(id: string | null) {
    // Deselect previous
    if (this.selectedId) {
      const prevEl = this.annotations.get(this.selectedId);
      prevEl?.classList.remove('ring-2', 'ring-orange-500', 'selected');
    }

    this.selectedId = id;

    // Select new
    if (id) {
      const el = this.annotations.get(id);
      el?.classList.add('ring-2', 'ring-orange-500', 'selected');
    }

    this.onSelect(id);
  }

  removeAnnotation(id: string) {
    const el = this.annotations.get(id);
    el?.remove();
    this.annotations.delete(id);
    if (this.selectedId === id) {
      this.selectedId = null;
      this.onSelect(null);
    }
  }

  /**
   * Four corner handles. Images (signatures, initials, logos) keep their
   * proportions unless Shift is held; text, dates and checkboxes resize freely.
   */
  private addResizeHandles(el: HTMLElement, annotation: Annotation) {
    ensureLayerStyles();
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'annot-delete';
    del.setAttribute('aria-label', 'Remove this field');
    del.textContent = '\u00d7';
    del.addEventListener('pointerdown', (e) => e.stopPropagation());
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onDelete?.(annotation.id);
    });
    el.appendChild(del);

    for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
      const handle = document.createElement('div');
      handle.className = `resize-handle rh-${corner}`;
      handle.style.touchAction = 'none';
      el.appendChild(handle);
      let start: { x: number; y: number; a: Annotation; ratio: number } | null =
        null;

      handle.addEventListener('pointerdown', (e) => {
        const r = this.container.getBoundingClientRect();
        start = {
          x: e.clientX,
          y: e.clientY,
          a: { ...annotation },
          // width/height ratio in screen pixels
          ratio:
            (annotation.width * r.width) /
            Math.max(1e-6, annotation.height * r.height),
        };
        handle.setPointerCapture(e.pointerId);
        e.stopPropagation();
        e.preventDefault();
      });
      handle.addEventListener('pointermove', (e) => {
        if (!start) return;
        const r = this.container.getBoundingClientRect();
        const dx = ((e.clientX - start.x) / r.width) * 100;
        const dy = ((e.clientY - start.y) / r.height) * 100;
        const s0 = start.a;
        const minW = annotation.type === 'checkbox' ? 1.5 : 4;
        const minH = annotation.type === 'checkbox' ? 1 : 2;
        let w = s0.width + (corner.includes('e') ? dx : -dx);
        let h = s0.height + (corner.includes('s') ? dy : -dy);
        const keepRatio = !!annotation.data.imageUrl && !e.shiftKey;
        if (keepRatio) {
          // Follow whichever axis moved further, then derive the other.
          const hFromW = (w * r.width) / start.ratio / r.height;
          const wFromH = (h * r.height * start.ratio) / r.width;
          if (
            Math.abs(w - s0.width) * r.width >=
            Math.abs(h - s0.height) * r.height
          )
            h = hFromW;
          else w = wFromH;
        }
        const right = s0.x + s0.width;
        const bottom = s0.y + s0.height;
        w = clamp(w, minW, corner.includes('w') ? right : 100 - s0.x);
        h = clamp(h, minH, corner.includes('n') ? bottom : 100 - s0.y);
        if (keepRatio) {
          // Re-apply the ratio after clamping so the page edge never distorts it.
          const hFit = (w * r.width) / start.ratio / r.height;
          if (hFit <= h + 1e-6) h = hFit;
          else w = (h * r.height * start.ratio) / r.width;
        }
        annotation.width = w;
        annotation.height = h;
        annotation.x = corner.includes('w') ? right - w : s0.x;
        annotation.y = corner.includes('n') ? bottom - h : s0.y;
        this.position(el, annotation);
      });
      const end = (e: PointerEvent) => {
        if (!start) return;
        start = null;
        if (handle.hasPointerCapture(e.pointerId))
          handle.releasePointerCapture(e.pointerId);
        this.onUpdate(annotation);
        this.onResize?.(annotation);
      };
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    }
  }

  updateAnnotationContent(annotation: Annotation) {
    const el = this.annotations.get(annotation.id);
    if (el) {
      // Clear existing content except the handles and delete button
      const keep = Array.from(
        el.querySelectorAll('.resize-handle, .annot-delete')
      );
      el.innerHTML = '';
      this.renderAnnotationContent(el, annotation);
      keep.forEach((k) => el.appendChild(k));
    }
  }

  clear() {
    this.events.abort();
    this.events = new AbortController();
    this.annotations.forEach((el) => el.remove());
    this.annotations.clear();
    this.selectedId = null;
  }

  getSelectedId(): string | null {
    return this.selectedId;
  }

  setScale(scale: number) {
    this.scale = scale;
  }

  destroy() {
    this.clear();
    this.containerEvents.abort();
  }

  private applyTextStyle(input: HTMLTextAreaElement, annotation: Annotation) {
    const style = getTextStyle(annotation.data);
    input.style.fontSize = `${style.fontSize * this.scale}px`;
    input.style.fontFamily = TEXT_FONTS[style.fontFamily].css;
    input.style.color = style.color;
    input.style.fontWeight = style.bold ? '700' : '400';
    input.style.fontStyle = style.italic ? 'italic' : 'normal';
    input.style.textAlign = style.align;
    input.style.lineHeight = '1.2';
    input.style.padding = `${2 * this.scale}px`;
    input.style.overflowWrap = 'anywhere';
    input.style.whiteSpace = 'pre-wrap';
  }

  updateTextStyle(annotation: Annotation) {
    const input = this.annotations
      .get(annotation.id)
      ?.querySelector('textarea');
    if (input) this.applyTextStyle(input, annotation);
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

let stylesAdded = false;
function ensureLayerStyles() {
  if (stylesAdded || typeof document === 'undefined') return;
  stylesAdded = true;
  const css = document.createElement('style');
  css.textContent = `
  .annotation-box .resize-handle{position:absolute;width:12px;height:12px;background:#f97316;border:2px solid #fff;border-radius:3px;box-shadow:0 0 0 1px rgba(0,0,0,.25);opacity:0;transition:opacity .15s;z-index:2}
  .annotation-box .resize-handle::after{content:"";position:absolute;inset:-10px}
  .annotation-box.selected .resize-handle,.annotation-box:hover .resize-handle{opacity:1}
  .annotation-box .rh-nw{left:-7px;top:-7px;cursor:nwse-resize}.annotation-box .rh-se{right:-7px;bottom:-7px;cursor:nwse-resize}
  .annotation-box .rh-ne{right:-7px;top:-7px;cursor:nesw-resize}.annotation-box .rh-sw{left:-7px;bottom:-7px;cursor:nesw-resize}
  .annotation-box .annot-delete{position:absolute;top:-30px;right:-6px;width:24px;height:24px;border-radius:12px;background:#1f2937;color:#fff;font:16px/22px system-ui;border:1px solid #4b5563;display:none;cursor:pointer;z-index:3}
  .annotation-box.selected .annot-delete{display:block}
  .annotation-box .annot-delete:hover{background:#b91c1c}
  .annotation-box.selected{outline:2px solid #f97316;outline-offset:1px}
  @media (pointer:coarse){.annotation-box .resize-handle{width:20px;height:20px;opacity:1}.annotation-box .rh-nw{left:-11px;top:-11px}.annotation-box .rh-se{right:-11px;bottom:-11px}.annotation-box .rh-ne{right:-11px;top:-11px}.annotation-box .rh-sw{left:-11px;bottom:-11px}}
  `;
  document.head.appendChild(css);
}
