#!/usr/bin/env node
/**
 * End-to-end: sign as Champions Group through the MCP server, then verify,
 * then tamper with the file and verify again.
 *
 *   CHAMPDF_API_BASE_URL  backend with CHAMPDF_ORG_SIGN_P12_B64 set
 *   CHAMPDF_API_KEY       a key minted with scopes ["pdf.sign.org", "pdf.read"]
 *   INPUT_PDF             an unsigned PDF
 *   WORK_DIR              writable dir for outputs (default: os tmpdir)
 *
 * Run: npm run build && node test/e2e-org-sign.mjs
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const { CHAMPDF_API_BASE_URL, CHAMPDF_API_KEY, INPUT_PDF } = process.env;
if (!CHAMPDF_API_BASE_URL || !CHAMPDF_API_KEY || !INPUT_PDF) {
  console.error(
    'Set CHAMPDF_API_BASE_URL, CHAMPDF_API_KEY, INPUT_PDF. See header.'
  );
  process.exit(2);
}
const OUT =
  process.env.WORK_DIR ?? (await mkdtemp(join(tmpdir(), 'champdf-org-e2e-')));
let failed = 0;
const check = (name, cond, detail = '') => {
  console.log(
    `  ${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` | ${detail}` : ''}`
  );
  if (!cond) failed += 1;
};
const text = (r) =>
  (r.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

const client = new Client({ name: 'org-sign-e2e', version: '1.0.0' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(HERE, '..', 'dist', 'index.js')],
    env: { ...process.env, CHAMPDF_API_BASE_URL, CHAMPDF_API_KEY },
  })
);

const tools = (await client.listTools()).tools.map((t) => t.name);
check('tool listed', tools.includes('champdf_sign_pdf_as_champions_group'));

const signed = join(OUT, 'signed-as-group.pdf');
const r = await client.callTool({
  name: 'champdf_sign_pdf_as_champions_group',
  arguments: {
    input_path: INPUT_PDF,
    output_path: signed,
    reason: 'MCP end-to-end test',
    location: 'Bengaluru, IN',
    timestamp: process.env.E2E_TIMESTAMP === '1',
  },
});
console.log(
  text(r)
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
);
check('sign as group', !r.isError && /Audit ID: [0-9a-f]{32}/.test(text(r)));

const v = await client.callTool({
  name: 'champdf_verify_pdf_signature',
  arguments: { input_path: signed },
});
const report = JSON.parse(text(v));
const sig = report.signatures?.[0] ?? {};
check(
  'verify: intact, certified, unchanged',
  sig.intact === true &&
    sig.certified === true &&
    sig.changed_after_signing === false,
  JSON.stringify(sig)
);

const bytes = Buffer.from(await readFile(signed));
const at = bytes.indexOf('/MediaBox');
bytes[at + 1] = 'N'.charCodeAt(0);
const tampered = join(OUT, 'tampered.pdf');
await writeFile(tampered, bytes);
const t = await client.callTool({
  name: 'champdf_verify_pdf_signature',
  arguments: { input_path: tampered },
});
const tsig = JSON.parse(text(t)).signatures?.[0] ?? {};
check(
  'verify after tampering: reported',
  tsig.intact === false && tsig.changed_after_signing === true,
  JSON.stringify({
    intact: tsig.intact,
    changed_after_signing: tsig.changed_after_signing,
  })
);

await client.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
