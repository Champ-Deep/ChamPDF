import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_FILES } from '../js/config/tool-meta';

// A tool page is "On our servers" when its page script calls the backend.
// This keeps the homepage chips honest: browser-only tools must not claim a server.
const PAGES = join(__dirname, '../pages');
const callsBackend = (code: string) =>
  /apiFetch\(|API_BASE_URL|['"`]\/api\/|server-tables|org-sign|sign-api/.test(
    code
  );

function pageCallsBackend(file: string): boolean {
  const html = readFileSync(join(PAGES, file), 'utf8');
  const scripts = [
    ...html.matchAll(/<script[^>]+src="\/?(src\/js\/[^"]+\.ts)"/g),
  ].map((m) => m[1]);
  return scripts.some((s) => {
    try {
      return callsBackend(readFileSync(join(__dirname, '../..', s), 'utf8'));
    } catch {
      return false;
    }
  });
}

describe('privacy chips', () => {
  it('every page in SERVER_FILES calls the backend', () => {
    for (const f of SERVER_FILES) expect(pageCallsBackend(f), f).toBe(true);
  });
  it('no other tool page calls the backend (except AI, GPU and Sign console pages)', () => {
    const exempt = new Set([
      'edit-banana.html',
      'video-rebrander.html',
      'video-background-remover.html',
      'sign-admin.html',
      'sign-document.html',
      'sign-pdf.html',
    ]);
    const unlisted = readdirSync(PAGES)
      .filter(
        (f) => f.endsWith('.html') && !SERVER_FILES.has(f) && !exempt.has(f)
      )
      .filter(pageCallsBackend);
    expect(unlisted).toEqual([]);
  });
});
