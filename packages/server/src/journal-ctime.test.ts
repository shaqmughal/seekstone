import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Journal, journalWrite } from './journal.js';

// SHA-688: on Linux and macOS a freed inode number can be handed out again,
// so after two compactions the manifest can be back at the inode a reader
// last saw. Simulated here on any platform: every stat of the manifest, number
// or bigint, reports the same inode.
const REUSED_INO = 4242;
const isManifest = (p: unknown) => String(p).endsWith('manifest.jsonl');
// Path stats and opens of the manifest, to pin `load`'s one-stat fast path.
const calls = vi.hoisted(() => ({ stats: 0, opens: 0 }));
// When set, the first path stat of the manifest after an append's handle is
// closed throws, as an I/O error would.
const fail = vi.hoisted(() => ({
  statAfterAppend: false,
  armed: false,
  fds: new Set<number>(),
  /** The next read handle of the manifest closes, then rejects, as an I/O error would. */
  closeRead: false,
}));
const reused = <T extends { ino: number | bigint }>(st: T): T =>
  Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
    ino: typeof st.ino === 'bigint' ? BigInt(REUSED_INO) : REUSED_INO,
  });

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const statSync = ((path: string, opts?: { bigint?: boolean }) => {
    const st = (fs.statSync as (...a: unknown[]) => import('node:fs').Stats | undefined)(
      path,
      opts,
    );
    if (!st || !isManifest(path)) return st;
    calls.stats++;
    if (fail.armed) {
      fail.armed = false;
      throw Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' });
    }
    return reused(st);
  }) as typeof fs.statSync;
  const openSync = ((path: string, flags: string, mode?: number) => {
    const fd = fs.openSync(path, flags, mode);
    if (isManifest(path) && flags === 'a') fail.fds.add(fd);
    return fd;
  }) as typeof fs.openSync;
  const closeSync = ((fd: number) => {
    fs.closeSync(fd);
    if (fail.fds.delete(fd) && fail.statAfterAppend) fail.armed = true;
  }) as typeof fs.closeSync;
  const mocked = { statSync, openSync, closeSync };
  return { ...fs, ...mocked, default: { ...fs, ...mocked } };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('node:fs/promises')>();
  const open = (async (...args: Parameters<typeof fsp.open>) => {
    const fh = await fsp.open(...args);
    if (!isManifest(args[0])) return fh;
    calls.opens++;
    const close = fh.close.bind(fh);
    fh.close = (async () => {
      await close();
      if (!fail.closeRead) return;
      fail.closeRead = false;
      throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
    }) as typeof fh.close;
    const stat = fh.stat.bind(fh);
    fh.stat = (async (opts?: { bigint?: boolean }) =>
      reused(await stat(opts as never))) as typeof fh.stat;
    return fh;
  }) as typeof fsp.open;
  return { ...fsp, open, default: { ...fsp, open } };
});

let vault: string;
beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-journal-ctime-'));
});
afterEach(async () => {
  fail.statAfterAppend = fail.armed = fail.closeRead = false;
  await rm(vault, { recursive: true, force: true });
});

describe('Journal: another process compacts the manifest onto a reused inode', () => {
  it('is seen by the change time when inode and size are the same', async () => {
    const a = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    for (const n of [1, 2, 3])
      await journalWrite({ journal: a }, `w${n}`, `n${n}.md`, `p${n}`, 'x');
    // Some file systems keep ctime to a clock tick (up to 10 ms on Linux);
    // wait past one so the compacted manifest's ctime differs.
    await new Promise((r) => setTimeout(r, 25));
    // b keeps 3 rows: its seq 4 drops seq 1, and every row has the same
    // length, so the rewritten manifest is exactly as long as a's.
    const b = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 3 });
    await journalWrite({ journal: b }, 'w4', 'n4.md', 'p4', 'x');

    expect(await a.refresh()).toBe(true);
    expect(a.list().writes.map((w) => w.seq)).toEqual([4, 3, 2]);
    expect(await a.refresh()).toBe(false);
  });

  it('rereads from the start after a refresh of a replaced manifest fails', async () => {
    const a = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    for (const n of [1, 2, 3])
      await journalWrite({ journal: a }, `w${n}`, `n${n}.md`, `p${n}`, 'x');
    await new Promise((r) => setTimeout(r, 25));
    const b = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 3 });
    await journalWrite({ journal: b }, 'w4', 'n4.md', 'p4', 'x');
    // a sees the compaction, reads it, and closing the file fails.
    fail.closeRead = true;
    await expect(a.refresh()).rejects.toThrow('EIO');
    // Nothing half-read may be trusted: the next refresh reads it all, and
    // a's next commit takes the seq after b's.
    expect(await a.refresh()).toBe(true);
    expect(a.list().writes.map((w) => w.seq)).toEqual([4, 3, 2]);
    const entry = await journalWrite({ journal: a }, 'w5', 'n5.md', 'p5', 'x');
    expect(entry?.seq).toBe(5);
    const c = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    expect(c.list().writes.map((w) => [w.seq, w.tool])).toEqual([
      [5, 'w5'],
      [4, 'w4'],
      [3, 'w3'],
      [2, 'w2'],
    ]);
  });

  it('stats the manifest once and does not open it when nothing changed', async () => {
    const a = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    // Right after an append of our own, and after another process's. (The
    // first commit creates the manifest, so the refresh after it reads it.)
    await journalWrite({ journal: a }, 'w0', 'n0.md', 'p0', 'x');
    await a.refresh();
    await journalWrite({ journal: a }, 'w1', 'n1.md', 'p1', 'x');
    calls.stats = calls.opens = 0;
    expect(await a.refresh()).toBe(false);
    expect(calls).toEqual({ stats: 1, opens: 0 });

    const b = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    await journalWrite({ journal: b }, 'w2', 'n2.md', 'p2', 'x');
    expect(await a.refresh()).toBe(true);
    calls.stats = calls.opens = 0;
    expect(await a.refresh()).toBe(false);
    expect(calls).toEqual({ stats: 1, opens: 0 });
  });

  it('stats the manifest once after compacting it itself', async () => {
    // maxEntries 2: the third and fourth commits rewrite the manifest.
    const a = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 2 });
    for (const n of [1, 2, 3, 4])
      await journalWrite({ journal: a }, `w${n}`, `n${n}.md`, `p${n}`, 'x');
    calls.stats = calls.opens = 0;
    expect(await a.refresh()).toBe(false);
    expect(calls).toEqual({ stats: 1, opens: 0 });
  });

  it('keeps a durable append when the stat after it fails, and rereads next time', async () => {
    const a = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    await journalWrite({ journal: a }, 'w1', 'n1.md', 'p1', 'x');
    fail.statAfterAppend = true;
    // The row is on disk and fsynced: the commit stands, with no void row.
    const entry = await journalWrite({ journal: a }, 'w2', 'n2.md', 'p2', 'x');
    expect(fail.armed).toBe(false);
    fail.statAfterAppend = false;
    expect(entry?.seq).toBe(2);
    expect(a.list().writes.map((w) => [w.seq, w.tool])).toEqual([
      [2, 'w2'],
      [1, 'w1'],
    ]);
    // The change time is unknown, so the next load reads; then it settles.
    expect(await a.refresh()).toBe(true);
    expect(await a.refresh()).toBe(false);
    const b = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
    expect(b.list().writes.map((w) => [w.seq, w.tool])).toEqual([
      [2, 'w2'],
      [1, 'w1'],
    ]);
  });
});
