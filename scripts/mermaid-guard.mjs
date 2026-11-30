// Guard: every ```mermaid block in the repo's Markdown must parse. GitHub shows
// an error box for one that doesn't, and two of the five diagrams in
// docs/ARCHITECTURE.md had been broken that way.
//
// This runs mermaid's parser only, so it needs no browser. It says a diagram is
// well formed, not that it is accurate or lays out well.

import { JSDOM } from 'jsdom';
import MarkdownIt from 'markdown-it';

// The parser sanitizes labels with DOMPurify, which binds to `window` when it
// is first imported. So set up a DOM, then import mermaid.
const { window } = new JSDOM('');
globalThis.window = window;
globalThis.document = window.document;
const { default: mermaid } = await import('mermaid');

// A real CommonMark parser finds the fences, so block quotes, lists and
// indented code are read the way GitHub reads them. `html` matches GitHub too:
// a fence swallowed by a raw HTML block doesn't render as a diagram.
const markdown = new MarkdownIt({ html: true });

/** Whether a fence token ends on a closing fence, not at the end of its container. */
function isClosed(token, lines) {
  const [start, end] = token.map;
  const last = lines[end - 1].replace(/^[\s>]*/, '').trimEnd();
  return (
    end - 1 > start &&
    last.length >= token.markup.length &&
    last === token.markup[0].repeat(last.length)
  );
}

/**
 * Find the mermaid blocks in one Markdown file.
 * Returns `blocks` ({ line, source }) and `unclosed` (line numbers). Lines are
 * 1-indexed and point at the opening fence.
 */
export function mermaidBlocks(text) {
  const lines = text.split(/\r\n?|\n/);
  // A final newline is not a line of its own.
  if (lines.at(-1) === '') lines.pop();
  const blocks = [];
  const unclosed = [];
  for (const token of markdown.parse(lines.join('\n'), {})) {
    if (token.type !== 'fence' || token.info.trim().split(/\s+/)[0] !== 'mermaid') continue;
    const line = token.map[0] + 1;
    if (isClosed(token, lines)) blocks.push({ line, source: token.content.replace(/\n$/, '') });
    else unclosed.push(line);
  }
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
