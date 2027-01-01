import * as fs from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtomicWriteDeps } from '../atomic-write.js';
import { AuditLog } from '../audit.js';
import type { ServerContext } from '../context.js';
import { dispatch } from '../dispatch.js';
import { buildIndex } from '../index/build.js';
import { HISTORY_DIR, Journal } from '../journal.js';
import { createLogger } from '../log.js';
import { PERMISSIVE_POLICY } from '../policy.js';
import { appendNote } from './append_note.js';
import { listWrites } from './list_writes.js';
import { moveNote } from './move_note.js';
import { renameHeading } from './rename_heading.js';
import { undoWrite } from './undo_write.js';

// SHA-673: move_note and rename_heading compare every file with what the
// write is based on before they change any, and again before each rename.
vi.mock('node:fs', { spy: true });

const NOTE = '# Note\n\n## Old\n\nbody\n';
const linkTo = (n: string) => `${n}: [[note#Old]]\n`;
const START: Record<string, string> = {
  'note.md': NOTE,
  'a.md': linkTo('a'),
  'b.md': linkTo('b'),
  'c.md': linkTo('c'),
};
const EDIT = 'saved by another app, links [[note#Old]]\n';

let vault: string;
let ctx: ServerContext;

async function setup(files: Record<string, string>) {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-multi-write-'));
  for (const [k, v] of Object.entries(files)) await writeFile(join(vault, k), v, 'utf8');
  const journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1000 });
  ctx = { ...(await buildIndex(vault)), vaultRoot: vault, policy: PERMISSIVE_POLICY, journal };
}
beforeEach(() => setup(START));
afterEach(() => rm(vault, { recursive: true, force: true }));

/** Every note on disk. */
async function disk(): Promise<Record<string, string>> {
  const names = (await readdir(vault)).filter((n) => !n.startsWith('.seekstone')).sort();
  const texts = await Promise.all(names.map((n) => readFile(join(vault, n), 'utf8')));
  return Object.fromEntries(names.map((n, i) => [n, texts[i] as string]));
}
const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort());
const save = (name: string, text = EDIT) => writeFile(join(vault, name), text, 'utf8');
/** Runs `edit` right before the n-th rename (1-based). */
const onRename = (n: number, edit: () => Promise<unknown>): AtomicWriteDeps => {
  let calls = 0;
  return { beforeRename: async () => (++calls === n ? edit() : undefined) };
};
/** Runs `edit` once the journal row is committed, before any file is touched. */
function afterCommit(edit: () => Promise<unknown>) {
  const journal = ctx.journal as Journal;
  const begin = journal.begin.bind(journal);
  vi.spyOn(journal, 'begin').mockImplementation((...args) => {
    const txn = begin(...args);
    return {
      ...txn,
      add: txn.add.bind(txn),
      commit: async () => {
        const entry = await txn.commit();
        await edit();
        return entry;
      },
    };
  });
}
const failure = (p: Promise<unknown>) =>
  p.then(
    () => expect.unreachable('the write should have failed'),
    (e: Error) => JSON.parse(e.message),
  );
/** The index matches one built from the disk. */
async function expectFreshIndex() {
  const cold = await buildIndex(vault);
  expect([...ctx.notes.keys()].sort()).toEqual([...cold.notes.keys()].sort());
  for (const [k, doc] of cold.notes) expect(ctx.notes.get(k)?.raw).toBe(doc.raw);
  const refs = (m: ServerContext['backlinks']) =>
    [...m]
      .filter(([, r]) => r.length > 0)
      .map(([k, r]) => [k, r.map((x) => x.path).sort()])
      .sort();
  expect(refs(ctx.backlinks)).toEqual(refs(cold.backlinks));
}

const tools = [
  {
    tool: 'move_note',
    run: (deps?: AtomicWriteDeps) => moveNote(ctx, { from: 'note.md', to: 'moved.md' }, deps),
    first: ['note.md', 'moved.md'],
    done: (n: string) => START[n]?.replace('[[note#', '[[moved#'),
  },
  {
    tool: 'rename_heading',
    run: (deps?: AtomicWriteDeps) =>
      renameHeading(ctx, { path: 'note.md', oldHeading: 'Old', newHeading: 'New' }, deps),
    first: ['note.md'],
    done: (n: string) => START[n]?.replace('#Old]]', '#New]]'),
  },
];

describe.each(tools)('$tool re-checks every file (SHA-673)', ({ run, first, done }) => {
  const expectNothingWritten = async (err: unknown, paths: string[], edits = {}) => {
    expect(err).toEqual({
      error: 'hash_conflict',
      stage: 'write',
      paths,
      hint: 'These notes changed on disk while this write was in progress, and nothing was written. Re-read them, wait a moment for the index to catch up, and retry.',
    });
    expect(await disk()).toEqual(sorted({ ...START, ...edits }));
    expect(listWrites(ctx, {}).total).toBe(0);
    await expect(undoWrite(ctx, { seq: 1 })).rejects.toThrow('nothing_to_undo');
  };

  it('a stale index entry for two linkers changes no file and lists both', async () => {
    await save('a.md');
    await save('c.md');
    await expectNothingWritten(await failure(run()), ['a.md', 'c.md'], {
      'a.md': EDIT,
      'c.md': EDIT,
    });
  });

  it('a linker deleted in another app stops the write and is not brought back', async () => {
    await rm(join(vault, 'b.md'));
    const err = await failure(run());
    expect(err).toMatchObject({ error: 'hash_conflict', stage: 'write', paths: ['b.md'] });
    const { 'b.md': _gone, ...rest } = START;
    expect(await disk()).toEqual(sorted(rest));
    expect(listWrites(ctx, {}).total).toBe(0);
  });

  it('the note itself changing after the journal commit changes no file', async () => {
    afterCommit(() => save('note.md'));
    await expectNothingWritten(await failure(run()), ['note.md'], { 'note.md': EDIT });
  });

  it('the note changing right before the first rename changes no file', async () => {
    const err = await failure(run(onRename(1, () => save('note.md'))));
    await expectNothingWritten(err, ['note.md'], { 'note.md': EDIT });
  });

  it('a linker that cannot be read changes no file and lists no write', async () => {
    await rm(join(vault, 'b.md'));
    await fs.promises.mkdir(join(vault, 'b.md'));
    await expect(run()).rejects.toThrow(/EISDIR|EPERM|EACCES/);
    expect(await readFile(join(vault, 'note.md'), 'utf8')).toBe(NOTE);
    expect(await readFile(join(vault, 'a.md'), 'utf8')).toBe(START['a.md']);
    expect(listWrites(ctx, {}).total).toBe(0);
  });

  it.each([
    ['saved', () => save('b.md'), EDIT],
    ['deleted', () => rm(join(vault, 'b.md')), undefined],
  ])(
    'a later linker %s partway: stops, lists both sides, and undo reverts what landed',
    async (_, edit, left) => {
      // Renames: the note, a.md, then b.md.
      const err = await failure(run(onRename(3, edit)));
      expect(err).toEqual({
        error: 'hash_conflict',
        stage: 'write',
        paths: ['b.md'],
        written: [...first, 'a.md'],
        notWritten: ['b.md', 'c.md'],
        hint: expect.stringContaining('undo_write({ seq: 1 })'),
      });
      const after = await disk();
      expect(after['a.md']).toBe(done('a.md'));
      expect(after['b.md']).toBe(left);
      expect(after['c.md']).toBe(START['c.md']);
      expect(listWrites(ctx, {}).writes).toMatchObject([
        { seq: 1, paths: [...first, 'a.md'], undoable: true },
      ]);
      // What the watcher would do with the outside change; the rest is ours.
      await ctx.journal?.refresh();
      const { replaceDoc, removeDoc } = await import('../index/doc.js');
      const sync = () =>
        left === undefined ? removeDoc(ctx, 'b.md') : replaceDoc(ctx, 'b.md', left);
      sync();
      await expectFreshIndex();

      await undoWrite(ctx, { seq: 1 });
      const { 'b.md': _b, ...rest } = START;
      expect(await disk()).toEqual(sorted(left === undefined ? rest : { ...rest, 'b.md': left }));
      await expectFreshIndex();
    },
  );

  it('a linker whose folder is renamed partway is a conflict, and undo still works', async () => {
    await rm(vault, { recursive: true, force: true });
    await setup({ 'note.md': NOTE, 'a.md': linkTo('a') });
    await mkdir(join(vault, 'd'));
    await writeFile(join(vault, 'd/b.md'), linkTo('b'), 'utf8');
    Object.assign(ctx, await buildIndex(vault));
    // Renames: the note, then a.md. The folder goes while a.md is written.
    const moved = () => rename(join(vault, 'd'), join(vault, 'e'));
    const err = await failure(run(onRename(2, moved)));
    expect(err).toMatchObject({
      error: 'hash_conflict',
      paths: ['d/b.md'],
      written: [...first, 'a.md'],
      notWritten: ['d/b.md'],
    });
    await undoWrite(ctx, { seq: 1 });
    expect(await readFile(join(vault, 'note.md'), 'utf8')).toBe(NOTE);
    expect(await readFile(join(vault, 'a.md'), 'utf8')).toBe(linkTo('a'));
    expect(await readFile(join(vault, 'e/b.md'), 'utf8')).toBe(linkTo('b'));
  });

  it('the pre-flight waits out a Windows lock', async () => {
    const real = vi.mocked(fs.readFileSync).getMockImplementation();
    const { readFileSync } = await vi.importActual<typeof fs>('node:fs');
    let locked = 2;
    vi.mocked(fs.readFileSync).mockImplementation(((path: string, opts: 'utf8') => {
      if (String(path).endsWith('b.md') && locked-- > 0)
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return readFileSync(path, opts);
    }) as typeof fs.readFileSync);
    const waits: number[] = [];
    try {
      const sleep = async (ms: number) => void waits.push(ms);
      await run({ renameRetry: { platform: 'win32', sleep } });
    } finally {
      vi.mocked(fs.readFileSync).mockImplementation(real ?? readFileSync);
    }
    expect(waits).toEqual([10, 20]);
    expect(await readFile(join(vault, 'b.md'), 'utf8')).toBe(done('b.md'));
  });

  it('leaves out the undo hint when the journal row could not be cut', async () => {
    vi.spyOn(ctx.journal as Journal, 'rewriteEntryFiles').mockResolvedValue(false);
    const err = await failure(run(onRename(2, () => save('a.md'))));
    expect(err).toMatchObject({ written: first, notWritten: ['a.md', 'b.md', 'c.md'] });
    expect(err.hint).not.toContain('undo_write');
  });

  it('leaves out the undo hint when retention already dropped the row', async () => {
    ctx.journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1 });
    await save('z.md', 'z\n');
    // Another write commits while this one runs, and the cap keeps one row.
    const edit = async () => {
      await appendNote(ctx, { path: 'z.md', content: 'more' });
      await save('a.md');
    };
    const err = await failure(run(onRename(2, edit)));
    expect(err).toMatchObject({ written: first, notWritten: ['a.md', 'b.md', 'c.md'] });
    expect(err.hint).not.toContain('undo_write');
    await expect(undoWrite(ctx, { seq: 1 })).rejects.toThrow('not found');
  });

  it('a linker whose folder became a file is a conflict that writes nothing', async () => {
    await rm(vault, { recursive: true, force: true });
    await setup({ 'note.md': NOTE });
    await mkdir(join(vault, 'd'));
    await writeFile(join(vault, 'd/b.md'), linkTo('b'), 'utf8');
    Object.assign(ctx, await buildIndex(vault));
    await rm(join(vault, 'd'), { recursive: true });
    await save('d', 'a file now');
    expect(await failure(run())).toMatchObject({ error: 'hash_conflict', paths: ['d/b.md'] });
    expect(await disk()).toEqual({ d: 'a file now', 'note.md': NOTE });
    expect(listWrites(ctx, {}).total).toBe(0);
  });

  it('without a journal a partial stop still reports both sides', async () => {
    ctx.journal = undefined;
    const err = await failure(run(onRename(2, () => save('a.md'))));
    expect(err).toMatchObject({ written: first, notWritten: ['a.md', 'b.md', 'c.md'] });
    expect(err.hint).not.toContain('undo_write');
  });

  it('without an outside change, the journal row and the index are complete', async () => {
    await run();
    const text = await readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8');
    const row = JSON.parse(text);
    expect(row.files.map((f: { path: string }) => f.path)).toEqual([
      ...first,
      'a.md',
      'b.md',
      'c.md',
    ]);
    for (const n of ['a.md', 'b.md', 'c.md']) expect((await disk())[n]).toBe(done(n));
    await expectFreshIndex();
  });
});

describe('move_note destination (SHA-673)', () => {
  const move = (overwrite: boolean, deps?: AtomicWriteDeps) =>
    moveNote(ctx, { from: 'note.md', to: 'dst.md', overwrite }, deps);

  it.each([
    ['after the commit', true],
    ['right before the rename', false],
  ])('a file that appears at the destination %s is kept', async (_, early) => {
    if (early) afterCommit(() => save('dst.md'));
    const deps = early ? undefined : onRename(1, () => save('dst.md'));
    expect(await failure(move(false, deps))).toMatchObject({ paths: ['dst.md'] });
    expect(await disk()).toEqual(sorted({ ...START, 'dst.md': EDIT }));
    expect(listWrites(ctx, {}).total).toBe(0);
  });

  it('with overwrite, a destination saved in the window is kept', async () => {
    await save('dst.md', 'old destination\n');
    const err = await failure(
      move(
        true,
        onRename(1, () => save('dst.md')),
      ),
    );
    expect(err).toMatchObject({ paths: ['dst.md'] });
    expect(await disk()).toEqual(sorted({ ...START, 'dst.md': EDIT }));
  });
});

it("a file that takes the place of the destination's folder leaves no journal row", async () => {
  await mkdir(join(vault, 'x'));
  afterCommit(async () => {
    await rm(join(vault, 'x'), { recursive: true });
    await save('x', 'a file now');
  });
  await expect(moveNote(ctx, { from: 'note.md', to: 'x/m.md' })).rejects.toThrow();
  expect(await disk()).toEqual(sorted({ ...START, x: 'a file now' }));
  expect(listWrites(ctx, {}).total).toBe(0);
});

it('a move stopped at its own rename leaves no new folder behind', async () => {
  const deps = onRename(1, () => save('note.md'));
  await failure(moveNote(ctx, { from: 'note.md', to: 'x/y/moved.md' }, deps));
  expect(await disk()).toEqual(sorted({ ...START, 'note.md': EDIT }));

  // A folder that was there before the move stays, even when it is empty.
  await save('note.md', NOTE);
  await mkdir(join(vault, 'kept'));
  const again = onRename(1, () => save('note.md'));
  await failure(moveNote(ctx, { from: 'note.md', to: 'kept/z/moved.md' }, again));
  expect(await readdir(join(vault, 'kept'))).toEqual([]);
});

it.each([true, false])(
  'the audit record of a partial stop names what was written (journal: %s)',
  async (on) => {
    const log = join(vault, '..', `${vault.split(/[\\\\/]/).pop()}-audit.jsonl`);
    const journal = ctx.journal as Journal;
    if (!on) ctx.journal = undefined;
    ctx.audit = AuditLog.open({ path: log, maxBytes: 1e6 });
    // dispatch takes no seams, so the edit lands through the index update after the move.
    // Another call journals meanwhile: the record must not name its row.
    // A stray `seq` argument must not stand in for the journal's either.
    await save('z.md', 'z\n');
    let other: Promise<unknown> | undefined;
    const set = ctx.notes.set.bind(ctx.notes);
    ctx.notes.set = (k, v) => {
      if (k === 'moved.md') fs.writeFileSync(join(vault, 'b.md'), EDIT);
      if (k === 'moved.md') other = appendNote(ctx, { path: 'z.md', content: 'more' });
      set(k, v);
      return ctx.notes;
    };
    await dispatch(
      ctx,
      'move_note',
      { from: 'note.md', to: 'moved.md', seq: 999 },
      createLogger({ stderr: () => {} }),
    );
    await other;
    const record = JSON.parse((await readFile(log, 'utf8')).trim());
    await rm(log);
    const written = ['note.md', 'moved.md', 'a.md'];
    expect(record).toMatchObject({ outcome: 'hash_conflict', written, from: 'note.md' });
    expect(record.seq).toBe(on ? 1 : undefined);
    expect(record.files?.map((f: { path: string }) => f.path)).toEqual(on ? written : undefined);
    ctx.journal = journal;
  },
);

it('a partial stop that cannot be audited still says what was written', async () => {
  ctx.audit = AuditLog.open({ path: join(vault, '.seekstone', 'audit.jsonl'), maxBytes: 1e6 });
  vi.spyOn(ctx.audit, 'record').mockImplementation(() => {
    throw new Error('disk full');
  });
  const set = ctx.notes.set.bind(ctx.notes);
  ctx.notes.set = (k, v) => {
    if (k === 'moved.md') fs.writeFileSync(join(vault, 'b.md'), EDIT);
    set(k, v);
    return ctx.notes;
  };
  const args = { from: 'note.md', to: 'moved.md' };
  const res = await dispatch(ctx, 'move_note', args, createLogger({ stderr: () => {} }));
  const err = JSON.parse((res.content[0]?.text ?? '').replace('Error: ', ''));
  expect(err).toMatchObject({
    error: 'audit_failed',
    conflict: { written: ['note.md', 'moved.md', 'a.md'], notWritten: ['b.md', 'c.md'] },
  });
  expect(err.conflict.hint).toContain('undo_write({ seq: 1 })');
  expect(err.hint).toContain('stopped partway');
  expect(err.hint).not.toContain('did not run');
});

it('a move with 50 linkers reads each touched file once in the pre-flight', async () => {
  await rm(vault, { recursive: true, force: true });
  const linkers = Array.from({ length: 50 }, (_, i) => `l${i}.md`);
  await setup({ 'note.md': NOTE, ...Object.fromEntries(linkers.map((l) => [l, linkTo(l)])) });
  const reads = new Map<string, number>();
  let counting = true;
  vi.mocked(fs.readFileSync).mockClear();
  await moveNote(
    ctx,
    { from: 'note.md', to: 'moved.md' },
    {
      beforeRename: async () => {
        if (!counting) return;
        counting = false; // everything up to the first rename is the pre-flight
        for (const [p] of vi.mocked(fs.readFileSync).mock.calls) {
          const path = String(p);
          if (path.endsWith('.md')) reads.set(path, (reads.get(path) ?? 0) + 1);
        }
      },
    },
  );
  const expected = ['note.md', 'moved.md', ...linkers].map((n) => [join(vault, n), 1]);
  expect([...reads].sort()).toEqual(expected.sort());
});
