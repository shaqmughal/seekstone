import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { contentHash } from '../content-hash.js';
import type { ServerContext } from '../context.js';
import { dispatch } from '../dispatch.js';
import { buildIndex } from '../index/build.js';
import { Journal } from '../journal.js';
import { createLogger } from '../log.js';
import { PERMISSIVE_POLICY, parseWritePolicy } from '../policy.js';
import { appendNote as append } from './append_note.js';
import { createNote } from './create_note.js';
import { deleteNote } from './delete_note.js';
import { moveNote } from './move_note.js';
import { undoWrite } from './undo_write.js';

// SHA-655 (part B1): undo_write({ session, dryRun: true }) previews a session undo.
const log = createLogger({ env: { SEEKSTONE_LOG_LEVEL: 'error' }, stderr: () => {} });
let vault: string;
let ctx: ServerContext;

async function open(session: string, maxBytes = 1e9, maxEntries = 1e6): Promise<ServerContext> {
  const { index, notes, backlinks, attachments, unresolved } = await buildIndex(vault);
  const journal = await Journal.open(vault, { maxBytes, maxEntries }, { session });
  const base = { index, notes, backlinks, attachments, unresolved, generation: 0, journal };
  return { ...base, vaultRoot: vault, policy: PERMISSIVE_POLICY };
}
const undo = async (args: object) => (await dispatch(ctx, 'undo_write', args, log)).content[0];
const preview = async (session = 'current') =>
  JSON.parse((await undo({ session, dryRun: true }))?.text ?? '');
const at = (p: string) => join(vault, p);

/** Hash of every file in the vault, the journal included. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const d of await readdir(vault, { recursive: true, withFileTypes: true })) {
    const abs = join(d.parentPath, d.name);
    if (d.isFile()) out[abs] = contentHash(await readFile(abs, 'utf8'));
  }
  return out;
}

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-session-undo-'));
  for (const [p, text] of [
    ['A.md', '# A\n'],
    ['B.md', '# B\n'],
    ['L.md', 'See [[A]].\n'],
  ]) {
    await writeFile(at(p as string), text as string, 'utf8');
  }
  ctx = await open('aaaaaaaa');
});
afterEach(() => rm(vault, { recursive: true, force: true }));

const RESTORED = Object.entries({
  'New.md': 'absent',
  'B.md': 'previous',
  'A.md': 'previous',
  'Moved/C.md': 'absent',
  'L.md': 'previous',
});

it('plans a create, a patch, a move and a delete, and writes nothing', async () => {
  expect(await preview()).toMatchObject({ writes: 0, restore: [], notUndoable: [] });
  await createNote(ctx, { path: 'New.md', content: 'fresh' });
  await append(ctx, { path: 'B.md', content: 'more' });
  await moveNote(ctx, { from: 'A.md', to: 'Moved/C.md' });
  await deleteNote(ctx, { path: 'B.md' });
  const before = await snapshot();
  const plan = await preview();
  expect(await snapshot()).toEqual(before);
  expect(plan).toEqual({
    session: 'aaaaaaaa',
    client: null,
    writes: 4,
    restore: [...RESTORED].map(([path, to]) => ({ path, to })),
    skipped: [],
    notUndoable: [],
  });
});

it('skips an edited move with its old path and relinked notes, and restores the rest', async () => {
  await moveNote(ctx, { from: 'A.md', to: 'Moved/C.md' });
  await append(ctx, { path: 'B.md', content: 'two' });
  await writeFile(at('Moved/C.md'), 'edited by the user', 'utf8');
  const plan = await preview();
  expect(plan.skipped).toEqual([
    { paths: ['A.md', 'Moved/C.md', 'L.md'], reason: 'changed_since' },
  ]);
  expect(plan.restore).toEqual([{ path: 'B.md', to: 'previous' }]);
});

it('reports chain_broken when another process wrote between two of the session writes', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  await append(await open('bbbbbbbb'), { path: 'A.md', content: 'other process' });
  await append(ctx, { path: 'A.md', content: 'two' });
  expect((await preview()).skipped).toEqual([{ paths: ['A.md'], reason: 'chain_broken' }]);
});

it('reports a path whose pre-image was evicted in notUndoable', async () => {
  ctx = await open('aaaaaaaa', 1);
  await append(ctx, { path: 'A.md', content: 'one' });
  await append(ctx, { path: 'B.md', content: 'two' });
  expect(await preview()).toMatchObject({
    notUndoable: [{ paths: ['A.md'], seqs: [1] }],
    restore: [{ path: 'B.md', to: 'previous' }],
  });
});

it('skips paths outside the write scope, and never names one outside the read scope', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  await moveNote(ctx, { from: 'B.md', to: 'Secret/B.md' });
  await createNote(ctx, { path: 'Secret/Only.md', content: 'hidden' });
  ctx.policy = parseWritePolicy({
    SEEKSTONE_READ_PATHS: '!Secret/**',
    SEEKSTONE_WRITE_PATHS: 'B.md',
  });
  const plan = await preview();
  expect(plan.skipped).toEqual([
    { paths: ['A.md'], reason: 'out_of_scope' },
    { paths: ['B.md'], reason: 'out_of_scope' },
  ]);
  expect(JSON.stringify(plan)).not.toContain('Secret');
});

it('resolves last to the newest other session, ignoring rows without one', async () => {
  await append(await open('bbbbbbbb'), { path: 'B.md', content: 'earlier' });
  await append(ctx, { path: 'A.md', content: 'now' });
  const manifest = at('.seekstone/history/manifest.jsonl');
  const old =
    '{"seq":3,"ts":"","tool":"x","files":[{"path":"X.md","preHash":null,"postHash":"x"}]}';
  await writeFile(manifest, `${await readFile(manifest, 'utf8')}${old}\n`);
  const plan = await preview('last');
  expect(plan).toMatchObject({ session: 'bbbbbbbb', writes: 1, restore: [{ path: 'B.md' }] });
  expect(await preview('bbbbbbbb')).toEqual(plan);
});

it('returns a clear error, and changes nothing, for bad session calls', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  const before = await snapshot();
  const errors = [
    [{ seq: 1, session: 'current', dryRun: true }, 'seq or session, not both'],
    [{ session: 'cccccccc', dryRun: true }, 'Session cccccccc not found'],
    [{ session: 'last', dryRun: true }, 'No earlier session'],
    [{ session: 'current' }, 'session_undo_apply_unavailable'],
    [{ dryRun: true }, 'dryRun previews a session undo'],
    [{ seq: 1, dryRun: true }, 'dryRun previews a session undo'],
  ] as const;
  for (const [args, msg] of errors) expect((await undo(args))?.text).toContain(msg);
  expect(await snapshot()).toEqual(before);
});

it('keeps a 50-write preview to 4 KB with a p95 of 20 ms or less', async () => {
  for (let i = 10; i < 60; i++) {
    await createNote(ctx, { path: `Projects/Session note ${i}.md`, content: `n${i}` });
  }
  const text = (await undo({ session: 'current', dryRun: true }))?.text ?? '';
  expect(JSON.parse(text).restore).toHaveLength(50);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
  // Best of three: other tests share the machine and can stall one measurement.
  // A preview that is always too slow still fails all three.
  const p95s: number[] = [];
  while (p95s.length < 3 && !p95s.some((ms) => ms <= 20)) {
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      await undo({ session: 'current', dryRun: true });
      times.push(performance.now() - start);
    }
    p95s.push(times.sort((a, b) => a - b)[37] as number);
  }
  expect(Math.min(...p95s), `p95 of each try: ${p95s.join(', ')} ms`).toBeLessThanOrEqual(20);
});

it('reports a session the history cap trimmed as not undoable, with the reason', async () => {
  ctx = await open('aaaaaaaa', 1e9, 2);
  await createNote(ctx, { path: 'N.md', content: 'n1' });
  await append(ctx, { path: 'N.md', content: 'n2' });
  await append(ctx, { path: 'N.md', content: 'n3' });
  // Row 1 (the create) is gone, so seq 2's pre-image is content the session wrote.
  expect(await preview()).toEqual({
    session: 'aaaaaaaa',
    client: null,
    writes: 2,
    reason: 'history_trimmed',
    restore: [],
    skipped: [],
    notUndoable: [{ paths: ['N.md'], seqs: [] }],
  });
});

it("sees another process's eviction of the session's start before planning", async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  await append(ctx, { path: 'B.md', content: 'two' });
  await append(await open('bbbbbbbb', 1e9, 2), { path: 'L.md', content: 'other' });
  expect(await preview()).toMatchObject({
    reason: 'history_trimmed',
    restore: [],
    notUndoable: [{ paths: ['B.md'], seqs: [] }],
  });
});

it("keeps the session's start when its first write was voided", async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  await ctx.journal?.voidEntry(1);
  await append(ctx, { path: 'B.md', content: 'two' });
  expect(await preview()).toMatchObject({
    writes: 1,
    restore: [{ path: 'B.md', to: 'previous' }],
    notUndoable: [],
  });
});

it('plans ./D.md and D.md as one file', async () => {
  await createNote(ctx, { path: './D.md', content: 'one' });
  await append(ctx, { path: 'D.md', content: 'two' });
  expect(await preview()).toMatchObject({ restore: [{ path: 'D.md', to: 'absent' }], skipped: [] });
});

it("doesn't name or count a session's hidden writes", async () => {
  await createNote(await open('bbbbbbbb'), { path: 'Secret/X.md', content: 'x' });
  await createNote(ctx, { path: 'Secret/Y.md', content: 'y' });
  await append(ctx, { path: 'A.md', content: 'one' });
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  expect(await preview()).toMatchObject({ writes: 1 });
  expect((await undo({ session: 'last', dryRun: true }))?.text).toContain('No earlier session');
  expect((await undo({ session: 'bbbbbbbb', dryRun: true }))?.text).toContain('not found');
});

// One file can be journaled under two spellings where the disk folds case or
// Unicode form. Its chain is then split, so neither half says what to restore.
it.each([
  ['case', 'Foo.md', 'foo.md'],
  ['folder case', 'Dir/x.md', 'dir/x.md'],
  ['Unicode form', 'Caf\u00e9.md', 'Cafe\u0301.md'],
  ['sharp s', 'Stra\u00dfe.md', 'STRASSE.md'],
  ['final sigma', '\u03bf\u03b4\u03bf\u03c2.md', '\u039f\u0394\u039f\u03a3.md'],
])('never restores one file written under two spellings (%s)', async (_, first, second) => {
  await createNote(ctx, { path: first, content: 'one' });
  const folds = existsSync(at(second));
  if (folds) await append(ctx, { path: second, content: 'two' });
  else await createNote(ctx, { path: second, content: 'two' });
  await append(ctx, { path: 'B.md', content: 'more' });
  const plan = await preview();
  // Two real files on a disk that keeps them apart are planned as two.
  expect(plan.restore).toEqual(
    folds
      ? [{ path: 'B.md', to: 'previous' }]
      : [first, second, 'B.md'].map((path) => ({
          path,
          to: path === 'B.md' ? 'previous' : 'absent',
        })),
  );
  expect(plan.skipped).toEqual(
    folds ? [first, second].map((path) => ({ paths: [path], reason: 'chain_broken' })) : [],
  );
});

it('never restores two spellings when neither is on disk any more', async () => {
  await createNote(ctx, { path: 'Foo.md', content: 'one' });
  if (existsSync(at('foo.md'))) await append(ctx, { path: 'foo.md', content: 'two' });
  else await createNote(ctx, { path: 'foo.md', content: 'two' });
  for (const path of ['foo.md', 'Foo.md']) {
    if (existsSync(at(path))) await deleteNote(ctx, { path });
  }
  const plan = await preview();
  expect(plan.restore).toEqual([]);
  expect(plan.skipped).toEqual([
    { paths: ['Foo.md'], reason: 'chain_broken' },
    { paths: ['foo.md'], reason: 'chain_broken' },
  ]);
});

it('refuses a session in undoWrite, which would undo the newest write instead', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  const before = await snapshot();
  await expect(undoWrite(ctx, { session: 'bbbbbbbb' })).rejects.toThrow('undoSession');
  expect(await snapshot()).toEqual(before);
});

it('reports trimmed history when only a voided row of the session is left', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  await append(ctx, { path: 'B.md', content: 'two' });
  await ctx.journal?.voidEntry(2);
  await append(await open('bbbbbbbb', 1e9, 2), { path: 'L.md', content: 'other' });
  expect(await preview()).toEqual({
    session: 'aaaaaaaa',
    client: null,
    writes: 0,
    reason: 'history_trimmed',
    restore: [],
    skipped: [],
    notUndoable: [],
  });
});

it('skips only the group of a path it cannot read', async () => {
  await createNote(ctx, { path: 'D/N.md', content: 'n' });
  await createNote(ctx, { path: 'Gone/N.md', content: 'n' });
  await append(ctx, { path: 'B.md', content: 'more' });
  await deleteNote(ctx, { path: 'A.md' });
  // N.md becomes a folder; the folder Gone becomes a file. A folder where the
  // session left nothing isn't "absent", so A.md must not be restored onto it.
  await mkdir(at('A.md'));
  await rm(at('D/N.md'));
  await mkdir(at('D/N.md'));
  await rm(at('Gone'), { recursive: true });
  await writeFile(at('Gone'), 'a file now', 'utf8');
  expect(await preview()).toMatchObject({
    restore: [{ path: 'B.md', to: 'previous' }],
    skipped: [
      { paths: ['D/N.md'], reason: 'changed_since' },
      { paths: ['Gone/N.md'], reason: 'changed_since' },
      { paths: ['A.md'], reason: 'changed_since' },
    ],
  });
});

it('treats a path under a folder that became a file as absent', async () => {
  await createNote(ctx, { path: 'Gone/N.md', content: 'n' });
  await append(ctx, { path: 'Gone/N.md', content: 'more' });
  await deleteNote(ctx, { path: 'Gone/N.md' });
  await append(ctx, { path: 'B.md', content: 'more' });
  await rename(at('Gone'), at('Kept'));
  await writeFile(at('Gone'), 'a file now', 'utf8');
  expect(await preview()).toMatchObject({
    restore: [{ path: 'B.md', to: 'previous' }],
    skipped: [],
  });
});

it.each(['Gone/N.md', 'Gone/sub/N.md'])(
  'never plans to restore %s when Gone is a file now',
  async (note) => {
    await mkdir(join(at(note), '..'), { recursive: true });
    await writeFile(at(note), 'before the session', 'utf8');
    ctx = await open('aaaaaaaa');
    await deleteNote(ctx, { path: note });
    await append(ctx, { path: 'B.md', content: 'more' });
    expect((await preview()).restore).toHaveLength(2);
    await rm(at('Gone'), { recursive: true });
    await writeFile(at('Gone'), 'a file now', 'utf8');
    expect(await preview()).toMatchObject({
      restore: [{ path: 'B.md', to: 'previous' }],
      skipped: [{ paths: [note], reason: 'changed_since' }],
    });
  },
);

it('plans the same whether or not a hidden note exists', async () => {
  await createNote(ctx, { path: 'Foo.md', content: 'one' });
  if (!existsSync(at('foo.md'))) await createNote(ctx, { path: 'foo.md', content: 'two' });
  else await append(ctx, { path: 'foo.md', content: 'two' });
  for (const path of ['foo.md', 'Foo.md']) {
    if (existsSync(at(path))) await deleteNote(ctx, { path });
  }
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: 'Foo.md' });
  const without = await preview();
  await writeFile(at('foo.md'), 'hidden', 'utf8');
  // Where the disk folds case that also creates Foo.md, which is visible.
  if (!existsSync(at('Foo.md'))) expect(await preview()).toEqual(without);
  expect((await preview()).restore).toEqual([]);
});

it('leaves a move that also touched a hidden path out of the count and client', async () => {
  const other = await open('bbbbbbbb');
  await moveNote(other, { from: 'B.md', to: 'Secret/B.md' });
  await append(ctx, { path: 'A.md', content: 'one' });
  await moveNote(ctx, { from: 'L.md', to: 'Secret/L.md' });
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  // The visible half of the move is still reported, so the plan doesn't look complete.
  expect(await preview()).toMatchObject({
    writes: 1,
    skipped: [{ paths: ['L.md'], reason: 'out_of_scope' }],
  });
  expect((await undo({ session: 'last', dryRun: true }))?.text).toContain('No earlier session');
  expect((await undo({ session: 'bbbbbbbb', dryRun: true }))?.text).toContain('not found');
});

it('takes last as the newest of several earlier sessions, and names only a visible client', async () => {
  const session = async (id: string, client: string, path: string) => {
    const { journal, ...rest } = await open(id);
    if (journal) journal.setClient(client);
    await createNote({ ...rest, journal } as ServerContext, { path, content: id });
  };
  await session('bbbbbbbb', 'older', 'Old.md');
  await session('cccccccc', 'newer', 'New.md');
  await session('cccccccc', 'hidden', 'Secret/New.md');
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  expect(await preview('last')).toMatchObject({ session: 'cccccccc', client: 'newer', writes: 1 });
});

it('returns compact JSON and no audit record', async () => {
  await append(ctx, { path: 'A.md', content: 'one' });
  const records: unknown[] = [];
  ctx.audit = { record: (rec: unknown) => records.push(rec) } as unknown as ServerContext['audit'];
  const result = await dispatch(ctx, 'undo_write', { session: 'current', dryRun: true }, log);
  const text = result.content[0]?.text ?? '';
  expect(text).toBe(JSON.stringify(JSON.parse(text)));
  expect(records).toEqual([]);
  // The recorder works: a refused call is still audited.
  await undo({ session: 'current' });
  expect(records).toHaveLength(1);
});

it('plans a case-only rename only where the disk keeps the two names apart', async () => {
  const folds = existsSync(at('a.md'));
  await moveNote(ctx, { from: 'A.md', to: 'a.md', rewriteLinks: false, overwrite: folds });
  const plan = await preview();
  if (folds) {
    expect(plan.restore).toEqual([]);
    expect(plan.skipped).toEqual([{ paths: ['A.md', 'a.md'], reason: 'chain_broken' }]);
  } else {
    expect(plan.skipped).toEqual([]);
    expect(plan.restore).toEqual([
      { path: 'A.md', to: 'previous' },
      { path: 'a.md', to: 'absent' },
    ]);
  }
});

it('never restores a file whose other spelling is in a hidden folder', async () => {
  await createNote(ctx, { path: 'Secret/x.md', content: 'one' });
  if (existsSync(at('secret/x.md'))) await append(ctx, { path: 'secret/x.md', content: 'two' });
  else await createNote(ctx, { path: 'secret/x.md', content: 'two' });
  for (const path of ['secret/x.md', 'Secret/x.md']) {
    if (existsSync(at(path))) await deleteNote(ctx, { path });
  }
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  const plan = await preview();
  expect(plan.restore).toEqual([]);
  expect(JSON.stringify(plan)).not.toContain('Secret');
});

it('plans a write made by absolute path under a read scope', async () => {
  await createNote(ctx, { path: at('New.md'), content: 'x' });
  ctx = await open('bbbbbbbb');
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  expect(await preview('last')).toMatchObject({
    session: 'aaaaaaaa',
    writes: 1,
    restore: [{ path: 'New.md', to: 'absent' }],
    skipped: [],
  });
});

it('never plans over a deleted note a read scope hides, or shows its hash', async () => {
  await deleteNote(ctx, { path: 'B.md' });
  ctx = await open('bbbbbbbb');
  await moveNote(ctx, { from: '.trash/B.md', to: 'Back.md' });
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  expect((await preview()).restore).toContainEqual({ path: '.trash/B.md', to: 'previous' });
  await writeFile(at('.trash/B.md'), 'hidden', 'utf8');
  const plan = await preview();
  expect(plan.restore).toEqual([]);
  expect(plan.skipped).toMatchObject([{ reason: 'changed_since' }]);
  expect(JSON.stringify(plan)).not.toContain(contentHash('hidden'));
});

it('never plans a restore onto a path that a read scope hides on disk', async () => {
  await mkdir(at('Secret'));
  await writeFile(at('Secret/x.md'), 'one', 'utf8');
  // Only a disk that ignores case opens this path.
  if (!existsSync(at('secret/x.md'))) return;
  await deleteNote(ctx, { path: 'secret/x.md' });
  await writeFile(at('Secret/x.md'), 'again', 'utf8');
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: 's*/**' });
  expect(await preview()).toMatchObject({
    restore: [],
    skipped: [{ paths: ['secret/x.md'], reason: 'out_of_scope' }],
  });
});

it('never names a hidden note journaled before the vault folder moved', async () => {
  await mkdir(at('Secret'));
  await createNote(ctx, { path: at('Secret/x.md'), content: 'x' });
  await append(ctx, { path: 'A.md', content: 'more' });
  const old = vault;
  vault = `${old}-moved`;
  await rename(old, vault);
  ctx = await open('bbbbbbbb');
  const all = await preview('last');
  expect(all.restore).toEqual([{ path: 'A.md', to: 'previous' }]);
  expect(all.skipped).toMatchObject([{ reason: 'out_of_scope' }]);
  ctx.policy = parseWritePolicy({ SEEKSTONE_READ_PATHS: '!Secret/**' });
  const scoped = await undo({ session: 'last', dryRun: true });
  expect(scoped?.text).not.toContain('Secret');
  expect(JSON.parse(scoped?.text ?? '')).toMatchObject({
    writes: 1,
    restore: [{ path: 'A.md', to: 'previous' }],
    skipped: [],
  });
});
