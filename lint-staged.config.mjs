// Prettier only touches staged files that were already prettier-clean at
// HEAD (or are new). Legacy files that were never formatted keep their
// layout, so a one-line fix does not turn into a whole-file reformat.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

function cleanAtHead(file) {
  const rel = path.relative(process.cwd(), file);
  let source;
  try {
    source = execFileSync('git', ['show', `HEAD:${rel}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return true; // new file
  }
  try {
    execFileSync('npx', ['prettier', '--check', '--stdin-filepath', rel], {
      input: source,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function prettier(files) {
  const clean = files.filter(cleanAtHead);
  return clean.length
    ? [`prettier --write ${clean.map((f) => JSON.stringify(f)).join(' ')}`]
    : [];
}

export default {
  '*.{js,ts,mjs,cjs}': (files) => [
    `eslint --fix ${files.map((f) => JSON.stringify(f)).join(' ')}`,
    ...prettier(files),
  ],
  '*.{json,md,html,css}': prettier,
};
