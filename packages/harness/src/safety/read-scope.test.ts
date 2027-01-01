import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  READ_SCOPE_SENTINEL,
  readScopeProbes,
  renderReadScopeMarkdown,
  runReadScopeCheck,
} from './read-scope.js';

// Boot the server from source over real stdio MCP, the same path the CLI
// takes against the built bundle.
const SERVER_SRC = resolve(import.meta.dirname, '../../../server/src/index.ts');
const CMD = [process.execPath, '--import', 'tsx', SERVER_SRC];

let vault: string;

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-readscope-src-'));
  await mkdir(join(vault, '.obsidian'), { recursive: true });
  await mkdir(join(vault, 'Notes'), { recursive: true });
  await writeFile(join(vault, 'Notes', 'Alpha.md'), '# Alpha\nSome visible text.\n', 'utf8');
  await writeFile(join(vault, 'Notes', 'Beta.md'), '# Beta\nSee [[Alpha]].\n', 'utf8');
});

afterAll(async () => {
  await rm(vault, { recursive: true, force: true });
});

describe('read-scope no-leak check', () => {
  it('passes against the real server: every served tool probed, nothing leaks', async () => {
    const report = await runReadScopeCheck(CMD, vault);
    expect(report.unprobed).toEqual([]);
    expect(report.leaks).toEqual([]);
    expect(report.servedTools.length).toBeGreaterThan(20);
    expect(report.calls.length).toBeGreaterThan(report.servedTools.length);
    expect(report.hiddenIntact).toBe(true);
    expect(report.pass).toBe(true);
    expect(renderReadScopeMarkdown(report)).toContain('**PASS**');
    // The source vault is untouched.
    expect(await readFile(join(vault, 'Notes', 'Alpha.md'), 'utf8')).toBe(
      '# Alpha\nSome visible text.\n',
    );
  }, 120_000);

  it('never writes through a linked .seekstone/ or .trash/ in the source vault', async () => {
    const src = await mkdtemp(join(tmpdir(), 'seekstone-readscope-link-'));
    const outside = await mkdtemp(join(tmpdir(), 'seekstone-readscope-target-'));
    try {
      await mkdir(join(src, '.obsidian'));
      await writeFile(join(src, 'A.md'), '# A\n', 'utf8');
      for (const name of ['.seekstone', '.trash']) {
        await symlink(outside, join(src, name), process.platform === 'win32' ? 'junction' : 'dir');
      }
      expect((await runReadScopeCheck(CMD, src)).pass).toBe(true);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(src, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }, 120_000);

  it('fails when the server does not scope reads (control: same probes, no SEEKSTONE_READ_PATHS)', async () => {
    // A server that ignores SEEKSTONE_READ_PATHS: strip it in a wrapper. The
    // wrapper also turns on the server's file log, so a failure here shows
    // what the server saw (scope applied? notes indexed? errors?) — SHA-474.
    const dir = await mkdtemp(join(tmpdir(), 'seekstone-readscope-ctl-'));
    const wrapper = join(dir, 'unscoped.mjs');
    const serverLog = join(dir, 'server.log');
    await writeFile(
      wrapper,
      [
        'delete process.env.SEEKSTONE_READ_PATHS;',
        `process.env.SEEKSTONE_LOG_FILE = ${JSON.stringify(serverLog)};`,
        "process.env.SEEKSTONE_LOG_LEVEL = 'debug';",
        // pathToFileURL, not `file://${path}`: a Windows path makes a malformed URL.
        `await import(${JSON.stringify(pathToFileURL(SERVER_SRC).href)});`,
        '',
      ].join('\n'),
      'utf8',
    );
    try {
      const texts: string[] = [];
      const report = await runReadScopeCheck(
        [process.execPath, '--import', 'tsx', wrapper],
        vault,
        process.env,
        (_, text) => texts.push(text),
      );
      // Attached to every assertion below, so any failure of the control
      // explains itself: each probe's result, the error text of failed
      // calls, and the server's own log (SHA-474; see SHA-531).
      const why = [
        'Control run diagnostics. Per-call results:',
        ...report.calls.map(
          (c, i) =>
            `  ${c.tool} isError=${c.isError} bytes=${c.bytes}${
              c.isError ? ` :: ${(texts[i] ?? '').slice(0, 200)}` : ''
            }`,
        ),
        `pass=${report.pass} leaks=${report.leaks.length} hiddenIntact=${report.hiddenIntact}`,
        'Server log:',
        await readFile(serverLog, 'utf8').catch((e: Error) => `  (no log: ${e.message})`),
      ].join('\n');
      expect(report.pass, why).toBe(false);
      expect(
        report.leaks.some((l) => l.tool === 'search'),
        why,
      ).toBe(true);
      expect(
        report.leaks.some((l) => l.tool === 'read_note'),
        why,
      ).toBe(true);
      expect(report.hiddenIntact, why).toBe(false); // unscoped writes reach it
      expect(renderReadScopeMarkdown(report)).toContain('## Leaks');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the sentinel is not something any probe argument contains verbatim in a path', () => {
    const probes = readScopeProbes('Notes/Alpha.md');
    for (const [tool, list] of Object.entries(probes)) {
      for (const a of list) {
        for (const key of ['path', 'from', 'to']) {
          expect(String(a[key] ?? '').includes(READ_SCOPE_SENTINEL), `${tool}.${key}`).toBe(false);
        }
      }
    }
  });
});
