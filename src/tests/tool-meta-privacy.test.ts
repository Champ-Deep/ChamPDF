import { describe, expect, it } from 'vitest';
import { allTools, PRIVACY_META } from '../js/config/tool-meta.js';

const byFile = (file: string) =>
  allTools.find((t) => t.href.endsWith('/' + file) || t.href === file);

describe('tool privacy chips', () => {
  it('labels browser-only tools as running in the browser', () => {
    for (const file of [
      'merge-pdf.html',
      'compress-pdf.html',
      'split-pdf.html',
    ]) {
      const t = byFile(file);
      expect(t, file).toBeDefined();
      expect(t!.privacy, file).toBe('local');
    }
    expect(PRIVACY_META.local.label).toBe('In your browser');
  });

  it('labels tools that upload to the backend as on our servers', () => {
    for (const file of [
      'server-ocr-pdf.html',
      'pdf-to-excel.html',
      'remove-bg.html',
      'verify-pdf-signature.html',
    ]) {
      const t = byFile(file);
      expect(t, file).toBeDefined();
      expect(t!.privacy, file).toBe('server');
    }
    expect(PRIVACY_META.server.label).toBe('On our servers');
  });

  it('keeps most tools in the browser', () => {
    const local = allTools.filter((t) => t.privacy === 'local').length;
    expect(local).toBeGreaterThan(allTools.length / 2);
  });
});
