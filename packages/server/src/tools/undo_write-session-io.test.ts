import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ServerContext } from '../context.js';
import { buildIndex } from '../index/build.js';
import { Journal } from '../journal.js';
import { PERMISSIVE_POLICY, parseWritePolicy } from '../policy.js';
import { diskSpelling } from '../spelling.js';
import { crossesLink } from '../symlinks.js';
import { createNote } from './create_note.js';
import { deleteNote } from './delete_note.js';
import { undoSession, undoWrite } from './undo_write.js';

// A session preview looks at every path of the session, so a disk lookup per
// path adds up. This counts them, whatever the speed of the machine.
vi.mock('../symlinks.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../symlinks.js')>();
  return { ...mod, crossesLink: vi.fn(mod.crossesLink) };
});
vi.mock('../spelling.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../spelling.js')>();
  return { ...mod, diskSpelling: vi.fn(mod.diskSpelling) };
});

let vault: string;
let ctx: ServerContext;
beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'seekstone-session-io-')));
  const journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
  ctx = { vaultRoot: vault, ...(await buildIndex(vault)), policy: PERMISSIVE_POLICY, journal };
  for (let i = 0; i < 5; i++) await createNote(ctx, { path: `P/${i}.md`, content: 'x' });
});
afterEach(async () => {
  vi.mocked(diskSpelling).mockReset();
  await rm(vault, { recursive: true, force: true });
});

async function preview() {
  vi.mocked(crossesLink).mockClear();
  vi.mocked(diskSpelling).mockClear();
  const plan = await undoSession(ctx, 'current', { dryRun: true });
  const lookups =
    vi.mocked(crossesLink).mock.calls.length + vi.mocked(diskSpelling).mock.calls.length;
  return { plan, lookups };
}

it('looks up no indexed note on disk without a scope', async () => {
  const { plan, lookups } = await preview();
  expect(plan.restore).toHaveLength(5);
  expect(lookups).toBe(0);
});

it.each([{ SEEKSTONE_READ_PATHS: '{P,x}/**' }, { SEEKSTONE_WRITE_PATHS: '{P,x}/**' }])(
  'checks the spelling on disk with %o',
  async (env) => {
    ctx.policy = parseWritePolicy(env);
    expect((await preview()).plan.restore).toHaveLength(5);
    // The index can hold `P/0.md` for a folder stored as `p`, which these globs
    // leave out. Undo refuses it, so the preview must not promise it.
    vi.mocked(diskSpelling).mockImplementation((_, abs) => `p/${abs.slice(-4)}`);
    const { plan } = await preview();
    expect(plan.restore).toEqual([]);
    expect(plan.skipped.every((s) => s.reason === 'out_of_scope')).toBe(true);
    await expect(undoWrite(ctx, {})).rejects.toThrow('Write not permitted');
  },
);

it('still looks up a note that is gone', async () => {
  await deleteNote(ctx, { path: 'P/0.md' });
  expect((await preview()).lookups).toBeGreaterThan(0);
});

it('still skips an indexed note outside the write scope', async () => {
  ctx.policy = parseWritePolicy({ SEEKSTONE_WRITE_PATHS: 'Other/**' });
  const { plan } = await preview();
  expect(plan.restore).toEqual([]);
  expect(plan.skipped).toHaveLength(5);
  expect(plan.skipped.every((s) => s.reason === 'out_of_scope')).toBe(true);
});
