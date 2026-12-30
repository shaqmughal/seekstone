import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  const times: number[] = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    await undo({ session: 'current', dryRun: true });
    times.push(performance.now() - start);
  }
  expect(times.sort((a, b) => a - b)[37]).toBeLessThanOrEqual(20);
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
