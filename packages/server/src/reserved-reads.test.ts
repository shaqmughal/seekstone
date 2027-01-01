import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHash } from './content-hash.js';
import type { ServerContext } from './context.js';
import { dispatch } from './dispatch.js';
import { buildIndex } from './index/build.js';
import { Journal } from './journal.js';
import type { Logger } from './log.js';
import { PERMISSIVE_POLICY, parseWritePolicy, readScopeWalk, type WritePolicy } from './policy.js';
import { diskSpelling } from './spelling.js';
import { resolveVaultPath } from './vault-path.js';

// SHA-907: `.seekstone/` holds earlier text of every note and `.trash/` holds
// deleted ones, so reading either would get past a read scope.
vi.mock('./spelling.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./spelling.js')>();
  return { ...mod, diskSpelling: vi.fn(mod.diskSpelling) };
});

const MARK = 'zzmarkqq';
const quiet = {
  level: 'error',
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
} as Logger;
const SCOPED = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });

let vault: string;
const at = (rel: string) => join(vault, rel);

async function open(policy: WritePolicy): Promise<ServerContext> {
  const ctx: ServerContext = {
    vaultRoot: vault,
    ...(await buildIndex(vault, readScopeWalk(policy))),
    policy,
  };
  ctx.journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
  return ctx;
}

async function call(ctx: ServerContext, tool: string, args: Record<string, unknown>) {
  const res = await dispatch(ctx, tool, args, quiet);
  return { text: res.content.map((c) => c.text).join('\n'), isError: res.isError === true };
}

/** Every file under `dir`, vault-relative. */
async function filesIn(dir: string): Promise<string[]> {
  const all = await readdir(at(dir), { recursive: true, withFileTypes: true });
  return all
    .filter((d) => d.isFile())
    .map((d) =>
      join(d.parentPath, d.name)
        .slice(vault.length + 1)
        .replaceAll('\\', '/'),
    );
}

beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'seekstone-reserved-reads-')));
  await mkdir(at('Secret'));
  await writeFile(at('Secret/x.md'), `${MARK} x\n`, 'utf8');
  await writeFile(at('Secret/d.md'), `${MARK} d\n`, 'utf8');
  await writeFile(at('A.md'), '# A\n', 'utf8');
  // Earlier writes without a scope leave hidden text in both folders.
  const ctx = await open(PERMISSIVE_POLICY);
  await call(ctx, 'append_note', { path: 'Secret/x.md', content: 'more' });
  await call(ctx, 'delete_note', { path: 'Secret/d.md' });
});

afterEach(async () => {
  vi.mocked(diskSpelling).mockReset();
  await rm(vault, { recursive: true, force: true });
});

const reads = (path: string): Array<[string, Record<string, unknown>]> => [
  ['read_note', { path }],
  ['read_notes', { items: [{ path }] }],
  ['outline_note', { path }],
];

describe('reading the reserved folders', () => {
  it.each([
    ['no scope', PERMISSIVE_POLICY, ['.seekstone']],
    ['a read scope', SCOPED, ['.seekstone', '.trash']],
  ])('with %s, hides them like missing files', async (_, policy, folders) => {
    const ctx = await open(policy);
    for (const folder of folders) {
      const files = await filesIn(folder);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const upper = file.replace(folder, folder.toUpperCase());
        const wide = file.replace('s', '\u017f');
        for (const path of [file, upper, wide, `Secret/../${file}`, at(file)]) {
          const gone = `${path}.nope`;
          for (const [i, [tool, args]] of reads(path).entries()) {
            const { text } = await call(ctx, tool, args);
            const missing = await call(ctx, tool, reads(gone)[i]?.[1] ?? {});
            expect(text, `${tool} ${path}`).not.toContain(MARK);
            expect(text.replaceAll('.nope', ''), `${tool} ${path}`).toBe(
              missing.text.replaceAll('.nope', ''),
            );
          }
        }
      }
      expect(() => resolveVaultPath(ctx, files[0] as string)).toThrow('ENOENT');
    }
  });

  it('without a scope, reads .trash/ and moves a note out of it', async () => {
    const ctx = await open(PERMISSIVE_POLICY);
    expect((await call(ctx, 'read_note', { path: '.trash/d.md' })).text).toContain(MARK);
    const moved = await call(ctx, 'move_note', { from: '.trash/d.md', to: 'Back.md' });
    expect(moved.isError).toBe(false);
    expect(await readFile(at('Back.md'), 'utf8')).toContain(MARK);
  });

  it('with a read scope, refuses to move a note out of .trash/, there or not', async () => {
    const ctx = await open(SCOPED);
    for (const from of ['.trash/d.md', '.trash/nope.md']) {
      const { text, isError } = await call(ctx, 'move_note', { from, to: 'Back.md' });
      expect(isError).toBe(true);
      expect(text).toContain(`"${from}" is inside .trash/`);
    }
    expect(existsSync(at('Back.md'))).toBe(false);
    expect(existsSync(at('.trash/d.md'))).toBe(true);
  });

  it('keeps a .Trash folder out of the index under a read scope', async () => {
    await rm(at('.trash'), { recursive: true });
    await mkdir(at('.Trash'));
    await writeFile(at('.Trash/d.md'), MARK, 'utf8');
    expect([...(await open(SCOPED)).notes.keys()]).toEqual(['A.md']);
  });

  it.each([
    ['.seekstone/x', PERMISSIVE_POLICY, 'SEEKST~1/x'],
    ['.seekstone/x', SCOPED, 'SEEKST~1/x'],
    ['.trash/x', SCOPED, 'TRASH~1/x'],
  ])('hides %s behind a Windows short name', (disk, policy, typed) => {
    vi.mocked(diskSpelling).mockReturnValue(disk);
    expect(() => resolveVaultPath({ vaultRoot: vault, policy }, typed)).toThrow('ENOENT');
  });
});

describe('what .trash/ holds under a read scope', () => {
  it('does not show in the name a deleted note gets', async () => {
    const ctx = await open(SCOPED);
    await writeFile(at('d.md'), 'visible', 'utf8');
    for (const path of ['A.md', 'd.md']) {
      const { text } = await call(ctx, 'delete_note', { path });
      expect(text).toMatch(new RegExp(`to \\.trash/${path[0]}\\.\\d+\\.md `));
    }
  });

  it.each([
    ['a read scope', SCOPED, false],
    ['no scope', PERMISSIVE_POLICY, true],
  ])('with %s, an undo conflict describes the file there: %s', async (_, policy, shown) => {
    const before = await open(PERMISSIVE_POLICY);
    await call(before, 'move_note', { from: '.trash/d.md', to: 'Back.md' });
    await writeFile(at('.trash/d.md'), `${MARK} another hidden note`, 'utf8');
    const ctx = await open(policy);
    const { text, isError } = await call(ctx, 'undo_write', {});
    expect(isError).toBe(true);
    const [conflict] = JSON.parse(text.slice(text.indexOf('{'))).conflicts;
    expect(conflict.path).toBe('.trash/d.md');
    expect(Object.keys(conflict).length > 1).toBe(shown);
    // Undoing a forced undo restores that file, so its hash stays out there too.
    const hash = contentHash(`${MARK} another hidden note`);
    const forced = await call(ctx, 'undo_write', { force: true });
    expect(forced.text.includes(hash)).toBe(shown);
    const redone = await call(ctx, 'undo_write', { seq: JSON.parse(forced.text).undoSeq });
    expect(redone.isError).toBe(false);
    expect(redone.text).toContain('.trash/d.md');
    expect(redone.text.includes(hash)).toBe(shown);
  });
});

describe('undo under a read scope', () => {
  it('restores a deleted note, and says undo_write is the way back', async () => {
    const ctx = await open(SCOPED);
    const deleted = await call(ctx, 'delete_note', { path: 'A.md' });
    expect(deleted.text).toContain('undo_write');
    expect(deleted.text).not.toContain('moving it back');
    expect(existsSync(at('A.md'))).toBe(false);
    expect((await call(ctx, 'undo_write', {})).isError).toBe(false);
    expect(await readFile(at('A.md'), 'utf8')).toBe('# A\n');
  });

  it('undoes an earlier move out of .trash/', async () => {
    const before = await open(PERMISSIVE_POLICY);
    await call(before, 'delete_note', { path: 'A.md' });
    await call(before, 'move_note', { from: '.trash/A.md', to: 'B.md' });
    const ctx = await open(SCOPED);
    expect((await call(ctx, 'undo_write', {})).isError).toBe(false);
    expect(existsSync(at('B.md'))).toBe(false);
    expect(await readFile(at('.trash/A.md'), 'utf8')).toBe('# A\n');
  });

  it('treats a short name for .trash/ in the journal as .trash/', async () => {
    const { diskSpelling: disk } =
      await vi.importActual<typeof import('./spelling.js')>('./spelling.js');
    vi.mocked(diskSpelling).mockImplementation((root, abs) =>
      disk(root, abs)?.replace(/^TRASH~1(?=\/)/, '.trash'),
    );
    // On Windows this is already the short name of .trash. Elsewhere it is a
    // folder the mock reports as .trash.
    await mkdir(at('TRASH~1'), { recursive: true });
    await writeFile(at('TRASH~1/s.md'), MARK, 'utf8');
    const before = await open(PERMISSIVE_POLICY);
    const moved = await call(before, 'move_note', { from: 'TRASH~1/s.md', to: 'S.md' });
    expect(moved.isError).toBe(false);
    const ctx = await open(PERMISSIVE_POLICY);
    ctx.policy = SCOPED;
    const undone = await call(ctx, 'undo_write', {});
    expect(undone.isError).toBe(false);
    expect(undone.text).not.toContain(contentHash(MARK));
    expect([...ctx.notes.keys()].filter((k) => k.includes('TRASH'))).toEqual([]);
  });
});
