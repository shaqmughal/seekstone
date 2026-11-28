// Guard: every ```mermaid block in the repo's Markdown must parse. GitHub shows
// an error box for one that doesn't, and two of the five diagrams in
// docs/ARCHITECTURE.md had been broken that way.
//
// This runs mermaid's parser only, so it needs no browser. It says a diagram is
// well formed, not that it is accurate or lays out well.

import { JSDOM } from 'jsdom';

// The parser sanitizes labels with DOMPurify, which binds to `window` when it
// is first imported. So set up a DOM, then import mermaid.
const { window } = new JSDOM('');
globalThis.window = window;
globalThis.document = window.document;
const { default: mermaid } = await import('mermaid');

// Opening fence: three or more backticks or tildes, then the info string. A
// backtick fence's info string cannot hold a backtick (that is inline code).
const OPEN = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})\s*(\S*)/;

/**
 * Find the mermaid blocks in one Markdown file.
 * Returns `blocks` ({ line, source }) and `unclosed` (line numbers). Lines are
 * 1-indexed and point at the opening fence.
 */
export function mermaidBlocks(text) {
  const blocks = [];
  const unclosed = [];
  let open;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (open === undefined) {
      const m = OPEN.exec(line);
      if (m) {
        const [, indent, fence, lang] = m;
        open = { line: i + 1, indent: indent.length, fence, lang, body: [] };
      }
      continue;
    }
    const close = line.trim();
    if (close.startsWith(open.fence) && close === open.fence[0].repeat(close.length)) {
      if (open.lang === 'mermaid') blocks.push({ line: open.line, source: open.body.join('\n') });
      open = undefined;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    open.body.push(line.slice(Math.min(indent, open.indent)));
  }
  if (open?.lang === 'mermaid') unclosed.push(open.line);
  return { blocks, unclosed };
}

/**
 * Parse every mermaid block in `files` ({ path, text }). Finding no block at
 * all is an error, so a scan that stops matching can't pass quietly.
 */
export async function checkDocs(files) {
  const errors = [];
  let count = 0;
  for (const { path, text } of files) {
    const { blocks, unclosed } = mermaidBlocks(text);
    for (const { line, source } of blocks) {
      count++;
      try {
        await mermaid.parse(source);
      } catch (err) {
        // The parser's line numbers count from the first line inside the block.
        errors.push(`${path}:${line}: ${String(err?.message ?? err).trim()}`);
      }
    }
    for (const line of unclosed) errors.push(`${path}:${line}: mermaid block is never closed`);
  }
  if (count === 0 && errors.length === 0) {
    errors.push(`no mermaid blocks found in ${files.length} Markdown file(s)`);
  }
  return { count, errors };
}
