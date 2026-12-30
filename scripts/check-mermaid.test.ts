import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkDocs, mermaidBlocks } from './mermaid-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const doc = (...lines: string[]) => lines.join('\n');
const good = doc('```mermaid', 'flowchart TD', '    a --> b', '```');

describe('mermaidBlocks', () => {
  it('returns each block with the line its fence opens on', () => {
    expect(mermaidBlocks(doc('# Title', '', good, '', 'text', good))).toEqual({
      blocks: [
        { line: 3, source: 'flowchart TD\n    a --> b' },
        { line: 9, source: 'flowchart TD\n    a --> b' },
      ],
      unclosed: [],
    });
  });

  it('reads CRLF files and fences indented in a list, and strips the indent', () => {
    const text = '- item\r\n\r\n    ~~~mermaid\r\n    flowchart TD\r\n      a --> b\r\n    ~~~\r\n';
    expect(mermaidBlocks(text).blocks).toEqual([{ line: 3, source: 'flowchart TD\n  a --> b' }]);
  });

  // markdown-it counts a lone CR as a line break, so the guard must too.
  it('reads a file with lone CR line endings', () => {
    expect(mermaidBlocks(good.replaceAll('\n', '\r'))).toEqual({
      blocks: [{ line: 1, source: 'flowchart TD\n    a --> b' }],
      unclosed: [],
    });
  });

  it('ignores other languages, inline code and fences shown inside another fence', () => {
    const text = doc(
      '```ts',
      'const a = 1;',
      '```',
      'A ```` ```mermaid ```` block.',
      '```` ```mermaid ```` at the start of a line.',
      '````md',
      good,
      '````',
    );
    expect(mermaidBlocks(text)).toEqual({ blocks: [], unclosed: [] });
  });

  it('finds diagrams in block quotes, and reports their opening line', () => {
    const text = doc('text', '', '> ```mermaid', '> flowchart TD', '>     a --> b', '> ```');
    expect(mermaidBlocks(text)).toEqual({
      blocks: [{ line: 3, source: 'flowchart TD\n    a --> b' }],
      unclosed: [],
    });
  });

  it('does not let indented code that looks like a fence swallow the next diagram', () => {
    const text = doc('text', '', '    ```text', '', good);
    expect(mermaidBlocks(text).blocks).toEqual([{ line: 5, source: 'flowchart TD\n    a --> b' }]);
  });

  it('reports a mermaid block that is never closed', () => {
    expect(mermaidBlocks(doc('', '```mermaid', 'flowchart TD'))).toEqual({
      blocks: [],
      unclosed: [2],
    });
  });
});

describe('checkDocs', () => {
  it('passes diagrams that parse', async () => {
    const sequence = doc('```mermaid', 'sequenceDiagram', '    A->>B: hi', '```');
    expect(await checkDocs([{ path: 'a.md', text: doc(good, sequence) }])).toEqual({
      count: 2,
      errors: [],
    });
  });

  // The parser sanitizes labels with DOMPurify, which needs a DOM.
  it('passes a flowchart with labels', async () => {
    const text = doc(
      '```mermaid',
      'flowchart TD',
      '    a["one<br/>two"] -. "uses ctx.semantic" .-> b[("three")]',
      '```',
    );
    expect(await checkDocs([{ path: 'a.md', text }])).toEqual({ count: 1, errors: [] });
  });

  // The two mistakes that broke docs/ARCHITECTURE.md.
  it.each([
    ['a dot in a dotted-link label', ['flowchart TD', '    a -. serves ctx.semantic .-> b']],
    ['a semicolon in a sequence note', ['sequenceDiagram', '    Note over A: one; two (three)']],
  ])('fails %s, naming the file and line', async (_name, body) => {
    const text = doc('# Title', '```mermaid', ...body, '```');
    const { errors } = await checkDocs([{ path: 'docs/x.md', text }]);
    expect(errors).toHaveLength(1);
    // mermaid 13's wording: the line and column inside the diagram, then the cause.
    expect(errors[0]).toMatch(/^docs\/x\.md:2: Error at line 2, column \d+: \S/);
  });

  it('fails an unclosed block', async () => {
    const files = [{ path: 'a.md', text: doc(good, '```mermaid', 'flowchart TD') }];
    expect((await checkDocs(files)).errors).toEqual(['a.md:5: mermaid block is never closed']);
  });

  it('fails when there is no diagram at all, so a broken scan cannot pass', async () => {
    const { count, errors } = await checkDocs([{ path: 'a.md', text: '# No diagrams\n' }]);
    expect(count).toBe(0);
    expect(errors).toEqual(['no mermaid blocks found in 1 Markdown file(s)']);
  });
});

describe('check-mermaid CLI', () => {
  // A second Node process loading mermaid and jsdom took 5.6 s on the macOS
  // runner, past vitest's 5 s default.
  it("passes the repo's own diagrams", { timeout: 60_000 }, () => {
    const out = execFileSync(process.execPath, ['scripts/check-mermaid.mjs'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 45_000,
    });
    expect(out).toMatch(/check-mermaid: \d+ diagram\(s\) parse/);
  });
});
