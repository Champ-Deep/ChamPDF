import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }));
vi.mock('@fontsource/dancing-script', () => ({}));
vi.mock('@fontsource/great-vibes', () => ({}));
vi.mock('@fontsource/cedarville-cursive', () => ({}));
vi.mock('@fontsource/kalam', () => ({}));
vi.mock('../js/utils/signature-controls.css', () => ({}));

const saved: { id: string; name: string; style: string }[] = [];
vi.mock('../js/utils/signature-storage.js', () => ({
  getSignatures: vi.fn(() => saved),
  getAllSignaturesWithImages: vi.fn(async () => []),
  getSignatureImage: vi.fn(async () => new Blob(['x'], { type: 'image/png' })),
  saveSignature: vi.fn(
    async (sig: { id: string; name: string; style: string }) => {
      saved.push(sig);
    }
  ),
  deleteSignature: vi.fn(async () => {}),
}));

// jsdom has no canvas: a stub context records strokes, toBlob returns a PNG-typed blob.
const ctx = new Proxy(
  {},
  { get: (_t, k) => (k === 'canvas' ? undefined : () => undefined) }
) as unknown as CanvasRenderingContext2D;
HTMLCanvasElement.prototype.getContext = vi.fn(() => ctx) as never;
HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
  cb(new Blob(['png'], { type: 'image/png' }));
};
URL.createObjectURL = vi.fn(() => 'blob:sig');

const { openSignatureLibrary } =
  await import('../js/utils/signature-library-init.js');

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('signature library', () => {
  beforeEach(() => {
    saved.length = 0;
    document.body.innerHTML = '';
  });

  it('opens on Create when nothing is saved, and when asked to', async () => {
    openSignatureLibrary();
    expect($('create-signature-panel').classList.contains('hidden')).toBe(
      false
    );
    expect($('signature-library-use').textContent).toBe('Save Signature');

    saved.push({ id: 'a', name: 'A', style: 'dancing' });
    $('close-signature-library').click();
    openSignatureLibrary();
    expect($('saved-signatures-panel').classList.contains('hidden')).toBe(
      false
    );
    $('close-signature-library').click();
    openSignatureLibrary(undefined, { tab: 'create' });
    expect($('create-signature-panel').classList.contains('hidden')).toBe(
      false
    );
  });

  it('saves a drawn signature and places it in the editor right away', async () => {
    const onPick = vi.fn();
    openSignatureLibrary(onPick, { tab: 'create' });
    const use = $<HTMLButtonElement>('signature-library-use');

    $('sig-mode-draw').click();
    expect($('sig-draw-fields').classList.contains('hidden')).toBe(false);
    expect(use.disabled).toBe(true); // nothing drawn yet

    const pad = $<HTMLCanvasElement>('sig-draw-canvas');
    pad.dispatchEvent(
      new PointerEvent('pointerdown', { clientX: 10, clientY: 10 })
    );
    pad.dispatchEvent(
      new PointerEvent('pointermove', { clientX: 40, clientY: 20 })
    );
    pad.dispatchEvent(new PointerEvent('pointerup'));
    expect(use.disabled).toBe(false);

    use.click();
    await flush();
    await flush();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'Drawn signature', style: 'drawn' });
    expect(onPick).toHaveBeenCalledWith('blob:sig');
    expect($('signature-library-modal').classList.contains('hidden')).toBe(
      true
    );
  });
});
