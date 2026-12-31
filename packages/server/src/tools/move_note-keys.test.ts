import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerContext } from '../context.js';
import { buildIndex } from '../index/build.js';
import { Journal } from '../journal.js';
import { PERMISSIVE_POLICY } from '../policy.js';
import { listWrites } from './list_writes.js';
import { moveNote } from './move_note.js';
import { undoWrite } from './undo_write.js';

// Count the calls key resolution would make, passing every call through.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), readdir: vi.fn(fs.readdir) };
});

// SHA-661: after every move and undo the live index matches a fresh build.

// Whether the temp filesystem folds case.
const caseInsensitiveFs = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'seekstone-fs-probe-'));
  writeFileSync(join(dir, 'probe.md'), '');
  const folds = existsSync(join(dir, 'PROBE.md'));
  rmSync(dir, { recursive: true, force: true });
  return folds;
})();

let vault: string;
let ctx: ServerContext;

async function seed(files: Record<string, string>, journal = true): Promise<void> {
  for (const [path, raw] of Object.entries(files)) {
    await mkdir(dirname(join(vault, path)), { recursive: true });
    await writeFile(join(vault, path), raw, 'utf8');
  }
  const built = await buildIndex(vault);
  ctx = {
    vaultRoot: vault,
    index: built.index,
    notes: built.notes,
    generation: 0,
    backlinks: built.backlinks,
    attachments: built.attachments,
    unresolved: built.unresolved,
    policy: PERMISSIVE_POLICY,
  };
  if (journal) ctx.journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
}

function snapshot(c: Pick<ServerContext, 'notes' | 'backlinks'>): unknown {
  return {
    notes: [...c.notes].map(([k, d]) => `${k}\0${d.raw}`).sort(),
    backlinks: [...c.backlinks]
      .filter(([, refs]) => refs.length > 0)
      .map(([k, refs]) => `${k} <- ${refs.map((r) => `${r.path}:${r.line}`).join(',')}`)
      .sort(),
  };
}

async function expectIndexMatchesFreshBuild(): Promise<void> {
  expect(snapshot(ctx)).toEqual(snapshot(await buildIndex(vault)));
}

const disk = (rel: string) => readFile(join(vault, rel), 'utf8');

beforeEach(async () => {
  vault = mkdtempSync(join(tmpdir(), 'seekstone-move-keys-'));
});

afterEach(async () => {
  vi.mocked(open).mockReset();
  await rm(vault, { recursive: true, force: true });
});

describe('move_note keys (SHA-661)', () => {
  it('normalizes to: ./dst.md in link text, the journal, the result and the index', async () => {
    await seed({ 'src.md': '# Src\n', 'ref.md': 'See [[src]] and [md](src.md).\n' });

    const result = await moveNote(ctx, { from: 'src.md', to: './dst.md' });

    expect(result.to).toBe('dst.md');
    expect(await disk('ref.md')).toBe('See [[dst]] and [md](dst.md).\n');
    expect(listWrites(ctx, {}).writes[0]?.paths.sort()).toEqual(['dst.md', 'ref.md', 'src.md']);
    await expectIndexMatchesFreshBuild();

    await undoWrite(ctx, {});
    expect(await disk('src.md')).toBe('# Src\n');
    expect(await disk('ref.md')).toBe('See [[src]] and [md](src.md).\n');
    await expectIndexMatchesFreshBuild();
  });

  it('normalizes a respelled from: one index entry after the move and after undo', async () => {
    await seed({ 'Beta.md': '# Beta\n', 'ref.md': 'See [[Beta]].\n' });

    if (caseInsensitiveFs) {
      const result = await moveNote(ctx, { from: 'BETA.md', to: 'Moved.md' });
      expect(result.from).toBe('Beta.md');
      expect([...ctx.notes.keys()].sort()).toEqual(['Moved.md', 'ref.md']);
      expect(listWrites(ctx, {}).writes[0]?.paths).toContain('Beta.md');
      await expectIndexMatchesFreshBuild();
      await undoWrite(ctx, {});
      expect([...ctx.notes.keys()].sort()).toEqual(['Beta.md', 'ref.md']);
    } else {
      // BETA.md is a different name, and no such file exists.
      await expect(moveNote(ctx, { from: 'BETA.md', to: 'Moved.md' })).rejects.toThrow(
        'Note not found',
      );
    }
    await expectIndexMatchesFreshBuild();
  });

  it('undoes a self case-rename note.md -> Note.md and brings back note.md <- ref.md', async () => {
    await seed({ 'note.md': '# Note\n', 'ref.md': 'See [[note]].\n' });

    const result = await moveNote(ctx, { from: 'note.md', to: 'Note.md', overwrite: true });
    expect(result.to).toBe('Note.md');
    expect(await readdir(vault)).toContain('Note.md');
    await expectIndexMatchesFreshBuild();

    const undone = await undoWrite(ctx, {});
    expect(undone.restored.map((r) => r.path).sort()).toEqual(['Note.md', 'note.md']);
    const names = await readdir(vault);
    expect(names).toContain('note.md');
    expect(names).not.toContain('Note.md');
    expect(await disk('note.md')).toBe('# Note\n');
    expect((ctx.backlinks.get('note.md') ?? []).map((r) => r.path)).toEqual(['ref.md']);
    await expectIndexMatchesFreshBuild();

    // Undoing the undo renames it again.
    await undoWrite(ctx, { seq: undone.undoSeq });
    expect(await readdir(vault)).toContain('Note.md');
    await expectIndexMatchesFreshBuild();
  });

  it('keys a case rename through a respelled folder by the folder on disk', async () => {
    await seed({ 'sub/a.md': '# A\n', 'ref.md': 'See [[sub/a]].\n' });

    const result = await moveNote(ctx, { from: 'sub/a.md', to: 'SUB/A.md', overwrite: true });
    // A case-folding filesystem renames the file inside the existing `sub/`;
    // elsewhere `SUB/` is a new folder.
    const moved = caseInsensitiveFs ? 'sub/A.md' : 'SUB/A.md';
    expect(result.to).toBe(moved);
    await expectIndexMatchesFreshBuild();

    // The next move finds the note under its real key and rewrites the link.
    await moveNote(ctx, { from: moved, to: 'c.md' });
    expect(await disk('ref.md')).toBe('See [[c]].\n');
    await expectIndexMatchesFreshBuild();

    await undoWrite(ctx, {});
    await undoWrite(ctx, {});
    expect(await disk('sub/a.md')).toBe('# A\n');
    await expectIndexMatchesFreshBuild();
  });

  it('undo of a move without link rewrites brings back the backlink', async () => {
    await seed({ 'a.md': '# A\n', 'ref.md': 'See [[a]].\n' });
    await moveNote(ctx, { from: 'a.md', to: 'b.md', rewriteLinks: false });
    await undoWrite(ctx, {});
    expect((ctx.backlinks.get('a.md') ?? []).map((r) => r.path)).toEqual(['ref.md']);
    await expectIndexMatchesFreshBuild();
  });

  it('refuses a case rename whose combined key the write policy excludes', async () => {
    await seed({ 'sub/a.md': '# A\n' });
    // Both given spellings are allowed; the name written (`sub/A.md`) is not.
    ctx.policy = { readOnly: false, writeGlobs: ['sub/a.md', 'SUB/A.md'] };
    const move = moveNote(ctx, { from: 'sub/a.md', to: 'SUB/A.md', overwrite: true });
    if (caseInsensitiveFs) {
      await expect(move).rejects.toThrow('"sub/A.md" is outside SEEKSTONE_WRITE_PATHS');
      expect(await readdir(join(vault, 'sub'))).toEqual(['a.md']);
      expect(listWrites(ctx, {}).total).toBe(0);
    } else {
      // `SUB/A.md` is a new file in a new folder here, and the policy allows it.
      await expect(move).resolves.toMatchObject({ to: 'SUB/A.md' });
    }
  });

  it('a move that respells only the folder changes nothing, and undo keeps the note', async () => {
    await seed({ 'sub/a.md': '# A\n', 'ref.md': 'See [[sub/a]].\n' });
    const result = await moveNote(ctx, { from: 'sub/a.md', to: 'SUB/a.md', overwrite: true });
    if (caseInsensitiveFs) {
      // Same file, same name: a folder's case isn't move_note's to change.
      expect(result).toMatchObject({ from: 'sub/a.md', to: 'sub/a.md', notesRewritten: 0 });
      expect(listWrites(ctx, {}).total).toBe(0);
    } else {
      expect(result.to).toBe('SUB/a.md');
      await undoWrite(ctx, { force: true });
    }
    expect(await disk('sub/a.md')).toBe('# A\n');
    await expectIndexMatchesFreshBuild();
  });

  it('a move onto its own name changes nothing', async () => {
    await seed({ 'same.md': '# Same\n' });
    const result = await moveNote(ctx, { from: 'same.md', to: './same.md', overwrite: true });
    expect(result).toMatchObject({ from: 'same.md', to: 'same.md', notesRewritten: 0 });
    expect(await disk('same.md')).toBe('# Same\n');
    expect(listWrites(ctx, {}).total).toBe(0);
    await expectIndexMatchesFreshBuild();
  });

  it('5a: rewrites an indexed hard link to an unindexed destination', async () => {
    await seed({ 'src.md': '# Src\n', 'hl.md': 'See [[src]].\n' });
    // dst.md is a second name for hl.md that the index hasn't seen yet.
    await link(join(vault, 'hl.md'), join(vault, 'dst.md'));

    await moveNote(ctx, { from: 'src.md', to: 'dst.md', overwrite: true });

    expect(await disk('dst.md')).toBe('# Src\n');
    expect(await disk('hl.md')).toBe('See [[dst]].\n');
    await expectIndexMatchesFreshBuild();
  });

  it('5b: keeps an indexed note whose hard link under a respelled name is overwritten', async () => {
    await seed({ 'src.md': '# Src\n', 'dst.md': 'See [[src]].\n' });
    // Case-sensitive: DST.md is a separate name for dst.md's file.
    // Case-insensitive: DST.md is dst.md itself.
    if (!caseInsensitiveFs) await link(join(vault, 'dst.md'), join(vault, 'DST.md'));

    await moveNote(ctx, { from: 'src.md', to: 'DST.md', overwrite: true });

    expect(await disk('DST.md')).toBe('# Src\n');
    if (!caseInsensitiveFs) {
      expect(ctx.notes.has('dst.md')).toBe(true);
      expect(await disk('dst.md')).toBe('See [[DST]].\n');
    }
    await expectIndexMatchesFreshBuild();
  });

  it('refuses a folded destination that is another file or not writable', async () => {
    await seed({ 'src.md': '# Src\n', 'dst.md': '# Dst\n' });
    await writeFile(join(vault, 'DST.md'), '# Other\n', 'utf8');
    const kept = await disk('dst.md');
    // Emulate a filesystem that folds differently from foldPath: the lookup
    // opens DST.md, but the folded name match finds dst.md.
    const names = (await readdir(vault)).filter((n) => n !== 'DST.md');
    const move = () => moveNote(ctx, { from: 'src.md', to: 'DST.md', overwrite: true });
    ctx.policy = { readOnly: false, writeGlobs: ['**', '!dst.md'] };
    vi.mocked(readdir).mockResolvedValueOnce(names as never);
    // Excluding dst.md excludes DST.md too, so this is refused as typed.
    await expect(move()).rejects.toThrow('"DST.md" is outside SEEKSTONE_WRITE_PATHS');
    vi.mocked(readdir).mockReset();
    // Allowing only DST.md passes the typed name; the folded match is refused.
    ctx.policy = { readOnly: false, writeGlobs: ['src.md', 'DST.md'] };
    vi.mocked(readdir).mockResolvedValueOnce(names as never);
    await expect(move()).rejects.toThrow('"dst.md" is outside SEEKSTONE_WRITE_PATHS');
    if (!caseInsensitiveFs) {
      ctx.policy = PERMISSIVE_POLICY;
      vi.mocked(readdir).mockResolvedValueOnce(names as never);
      await expect(move()).rejects.toThrow('DST.md and dst.md are different files');
    }
    expect(await disk('dst.md')).toBe(kept);
    expect(await disk('src.md')).toBe('# Src\n');
  });

  it('keeps the moved note when undo fails before the old name is back', async () => {
    await seed({ 'src.md': '# Src\n' });
    await moveNote(ctx, { from: 'src.md', to: 'dst.md' });
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation((path, ...rest) =>
      String(path).includes('src.md') ? Promise.reject(new Error('EIO')) : fs.open(path, ...rest),
    );

    await expect(undoWrite(ctx, {})).rejects.toThrow('EIO');
    expect(await disk('dst.md')).toBe('# Src\n');
  });

  it('undoes a move journaled before SHA-661 with a raw ./ path', async () => {
    const src = '# Src\n';
    const [refPre, refPost] = ['See [[src]].\n', 'See [[./dst]].\n'];
    await seed({ 'src.md': src, 'ref.md': refPre });
    const txn = ctx.journal?.begin('move_note');
    await txn?.add('src.md', src, null);
    await txn?.add('./dst.md', null, src);
    await txn?.add('ref.md', refPre, refPost);
    await txn?.commit();
    await rename(join(vault, 'src.md'), join(vault, 'dst.md'));
    await writeFile(join(vault, 'ref.md'), refPost, 'utf8');
    await seed({});

    await undoWrite(ctx, {});

    expect(await disk('src.md')).toBe(src);
    expect(await disk('ref.md')).toBe(refPre);
    await expect(lstat(join(vault, 'dst.md'))).rejects.toThrow();
    await expectIndexMatchesFreshBuild();
  });

  it('undoing the undo of a self-move journaled before SHA-661 keeps the note', async () => {
    const raw = '# Same\n';
    await seed({ 'same.md': raw });
    // The old move_note journaled a self-move as two rows for one file.
    const txn = ctx.journal?.begin('move_note');
    await txn?.add('./same.md', raw, null);
    await txn?.add('same.md', raw, raw);
    await txn?.commit();
    await seed({});

    const first = await undoWrite(ctx, {});
    expect(await disk('same.md')).toBe(raw);
    // Undoing the undo restores same.md and removes ./same.md: one file.
    await undoWrite(ctx, { seq: first.undoSeq });

    expect(await disk('same.md')).toBe(raw);
    await expectIndexMatchesFreshBuild();
  });

  it('undo removes the new name on a filesystem that reports inode 0 for every file', async () => {
    await seed({ 'src.md': '# Src\n' });
    await moveNote(ctx, { from: 'src.md', to: 'dst.md' });
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    // FAT, exFAT and some network mounts: every file looks like inode 0.
    vi.mocked(lstat).mockImplementation((async (path: string, opts?: { bigint?: boolean }) => {
      const st = await fs.lstat(path, opts as { bigint: true });
      return opts?.bigint
        ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n })
        : st;
    }) as typeof lstat);
    try {
      await undoWrite(ctx, {});
    } finally {
      vi.mocked(lstat).mockImplementation(fs.lstat as typeof lstat);
    }

    expect(await disk('src.md')).toBe('# Src\n');
    await expect(lstat(join(vault, 'dst.md'))).rejects.toThrow();
    await expectIndexMatchesFreshBuild();
  });

  it('a plain move resolves its keys without lstat or readdir', async () => {
    await seed({ 'plain.md': '# Plain\n', 'ref.md': 'See [[plain]].\n' }, false);
    vi.mocked(lstat).mockClear();
    vi.mocked(readdir).mockClear();

    await moveNote(ctx, { from: 'plain.md', to: 'moved.md' });

    expect(vi.mocked(lstat)).not.toHaveBeenCalled();
    expect(vi.mocked(readdir)).not.toHaveBeenCalled();
    expect(await disk('ref.md')).toBe('See [[moved]].\n');
  });
});
