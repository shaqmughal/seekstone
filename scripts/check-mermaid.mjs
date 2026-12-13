#!/usr/bin/env node
// Guard: every mermaid diagram in a tracked Markdown file parses. See
// scripts/mermaid-guard.mjs for what this does and doesn't prove.
//
// Check-only. The error's line number is the opening fence; the parser's own
// line number counts from there.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocs } from './mermaid-guard.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const paths = execFileSync('git', ['ls-files', '-z', '--', '*.md'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);

const { count, errors } = await checkDocs(
  paths.map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') })),
);

if (errors.length > 0) {
  console.error('check-mermaid: diagram(s) do not parse:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`check-mermaid: ${count} diagram(s) parse.`);
