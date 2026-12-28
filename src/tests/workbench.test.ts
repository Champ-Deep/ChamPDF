import fs from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { nextTools } from '@/js/utils/workbench';

describe('workbench: tools offered as a next step', () => {
  it.each(nextTools.map((t) => [t.name, t.href.split('/').pop()!]))(
    '%s takes a PDF and loads the workbench',
    (_name, file) => {
      const html = fs.readFileSync(resolve('src/pages', file), 'utf8');
      const inputs = (html.match(/<input\b[^>]*>/g) ?? []).filter((i) =>
        /type="file"/.test(i)
      );
      expect(
        inputs.some((i) => !/accept=/.test(i) || /accept="[^"]*pdf/i.test(i))
      ).toBe(true);
      expect(html).toContain('/src/js/main.ts');
    }
  );
});
