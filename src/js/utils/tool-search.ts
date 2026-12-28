/**
 * Hub search ranking.
 *
 * Matches on word starts (so "sign" finds "Sign PDF" and "Digital Signature"
 * but not "design"), ranks name matches above keyword and subtitle matches,
 * and keeps `searchHidden` tools (admin portals, server-only duplicates) out
 * of results unless the query names them directly.
 */

export interface SearchableTool {
  name: string;
  subtitle: string;
  keywords: string[];
  boost?: number;
  hidden?: boolean;
}

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9#+.]+/i)
    .filter(Boolean);

function tokenScore(tool: SearchableTool, token: string): number {
  const name = tool.name.toLowerCase();
  const nameWords = words(tool.name);
  const keywords = tool.keywords.map((k) => k.toLowerCase());
  const keywordWords = keywords.flatMap(words);
  if (name === token) return 100;
  if (name.startsWith(token)) return 80;
  if (nameWords.some((w) => w.startsWith(token))) return 60;
  if (keywords.includes(token)) return 50;
  if (keywordWords.some((w) => w.startsWith(token))) return 40;
  if (words(tool.subtitle).some((w) => w.startsWith(token))) return 15;
  return 0;
}

/** 0 means "not a match". Higher ranks first. */
export function scoreTool(tool: SearchableTool, query: string): number {
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  const tokens = words(q);
  if (!tokens.length) return 0;

  if (tool.hidden) {
    const name = tool.name.toLowerCase();
    const named =
      name === q ||
      name.startsWith(q) ||
      tool.keywords.some((k) => k.toLowerCase() === q) ||
      tokens.some(
        (t) => t.length > 3 && tool.keywords.some((k) => k.toLowerCase() === t)
      );
    if (!named) return 0;
  }

  let total = 0;
  for (const t of tokens) {
    const s = tokenScore(tool, t);
    if (!s) return 0; // every word of the query has to match something
    total += s;
  }
  // A multi-word query that reads as the start of the name is a strong hit.
  if (tokens.length > 1 && tool.name.toLowerCase().startsWith(q)) total += 50;
  return total + (tool.boost ?? 0);
}

export function rankTools<T>(
  items: T[],
  toSearchable: (item: T) => SearchableTool,
  query: string
): T[] {
  return items
    .map((item, i) => ({ item, i, s: scoreTool(toSearchable(item), query) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((r) => r.item);
}
