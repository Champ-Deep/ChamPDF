import { describe, it, expect } from 'vitest';
import { categories } from '../js/config/tools';
import { rankTools, scoreTool } from '../js/utils/tool-search';

const seen = new Set<string>();
const tools = categories
  .flatMap((c) => c.tools)
  .filter((t) => !seen.has(t.href) && seen.add(t.href));
const search = (q: string) =>
  rankTools(
    tools,
    (t) => ({
      name: t.name,
      subtitle: t.subtitle,
      keywords: t.keywords ?? [],
      boost: t.searchBoost,
      hidden: t.searchHidden,
    }),
    q
  ).map((t) => t.name);

describe('hub tool search', () => {
  it('ranks the signing tools with Sign PDF first and drops admin/duplicates', () => {
    const r = search('sign');
    console.log('sign ->', r.join(' | '));
    expect(r[0]).toBe('Sign PDF');
    expect(r.slice(0, 4)).toEqual(
      expect.arrayContaining([
        'Sign PDF',
        'Digital Signature',
        'ChampPDF Sign',
        'Validate Signature',
      ])
    );
    expect(r).not.toContain('ChampPDF Sign Admin');
    expect(r).not.toContain('Verify Signature (Server)');
    expect(r).not.toContain('Create Signature');
    expect(r.length).toBeLessThanOrEqual(5);
  });
  it('matches word starts, not substrings', () => {
    expect(
      scoreTool(
        {
          name: 'Create Signature',
          subtitle: 'Design a reusable image',
          keywords: [],
        },
        'design'
      )
    ).toBe(15);
    expect(
      scoreTool(
        { name: 'Page Dimensions', subtitle: 'Resize pages', keywords: [] },
        'sign'
      )
    ).toBe(0);
  });
  it('still finds hidden tools when asked by name', () => {
    expect(search('sign admin')[0]).toBe('ChampPDF Sign Admin');
    expect(search('pades')).toContain('Compliance Sign (PAdES)');
  });
  it('routes certificate queries to Digital Signature', () => {
    expect(search('certificate')[0]).toBe('Digital Signature');
    expect(search('pfx')[0]).toBe('Digital Signature');
  });
  it('keeps ordinary searches working', () => {
    console.log('word ->', search('word').slice(0, 5).join(' | '));
    expect(search('merge')[0]).toMatch(/Merge/);
  });
});
