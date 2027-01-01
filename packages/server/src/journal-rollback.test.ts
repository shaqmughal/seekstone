import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHash } from './content-hash.js';
import type { ServerContext } from './context.js';
import { HISTORY_DIR, Journal, type JournalEntry, journalWrite } from './journal.js';
import { PERMISSIVE_POLICY } from './policy.js';
import { listWrites } from './tools/list_writes.js';
import { undoWrite } from './tools/undo_write.js';

// SHA-650: a journal call that fails must not leave a row that loads as
// committed, and a failed compaction must not fail the write. SHA-662: the
// failed row is replaced by a void row that keeps its seq.

/** One-shot failures, armed by a test and cleared when they fire. */
const fail = vi.hoisted(() => ({
  manifestFsync: false,
  rollbackFsync: false,
  manifestRename: false,
  truncate: false,
  /** The void row's write writes half the row, then throws ('short' returns instead). */
  voidWrite: '' as '' | 'short' | 'error' | 'crash', // 'crash' saves the file first.
}));
/** The manifest as it was when the failing fsync ran: the row is on disk. */
const seen = vi.hoisted(() => ({
  manifest: '',
  ops: [] as string[],
  calls: [] as string[],
  /** A 'crash' void write: the manifest after the cut, and with half the void row. */
  crash: { cut: '', torn: '' },
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  /** Open manifest fds → whether opened for append. */
  const manifestFds = new Map<number, { path: string; append: boolean }>();
  const openSync = (path: string, flags: string, ...rest: unknown[]): number => {
    const fd = (fs.openSync as (...a: unknown[]) => number)(path, flags, ...rest);
    if (String(path).endsWith('manifest.jsonl')) {
      manifestFds.set(fd, { path, append: flags === 'a' });
      seen.calls.push(`open:${flags}`);
    }
    return fd;
  };
  const closeSync = (fd: number): void => {
    manifestFds.delete(fd);
    fs.closeSync(fd);
  };
  const writeSync = (fd: number, buf: Buffer, off: number, len: number, pos?: number): number => {
    const m = manifestFds.get(fd);
    if (m !== undefined) seen.calls.push('write');
    if (fail.voidWrite !== '' && m !== undefined && !m.append) {
      const crash = fail.voidWrite === 'crash';
      const short = fail.voidWrite === 'short';
      fail.voidWrite = '';
      if (short) return fs.writeSync(fd, buf, off, Math.floor(len / 2), pos);
      if (crash) seen.crash.cut = fs.readFileSync(m.path, 'utf8');
      fs.writeSync(fd, buf, off, Math.floor(len / 2), pos);
      if (crash) seen.crash.torn = fs.readFileSync(m.path, 'utf8');
      throw Object.assign(new Error('EIO: void row write'), { code: 'EIO' });
    }
    return fs.writeSync(fd, buf, off, len, pos);
  };
  // The row is written in full; only the fsync after it fails.
  const fsyncSync = (fd: number): void => {
    const m = manifestFds.get(fd);
    if (m !== undefined) seen.ops.push('fsync');
    if (m !== undefined) seen.calls.push('fsync');
    if (fail.manifestFsync && m?.append) {
      fail.manifestFsync = false;
      seen.manifest = fs.readFileSync(m.path, 'utf8');
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    }
    if (fail.rollbackFsync && m !== undefined && !m.append) {
      fail.rollbackFsync = false;
      throw Object.assign(new Error('EIO: rollback fsync'), { code: 'EIO' });
    }
    fs.fsyncSync(fd);
  };
  // The compaction rewrite fails the way Windows fails it while another
  // process has the manifest open.
  const renameSync = (from: string, to: string): void => {
    if (fail.manifestRename && String(to).endsWith('manifest.jsonl')) {
      fail.manifestRename = false;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    fs.renameSync(from, to);
  };
  const failTruncate = (): void => {
    if (!fail.truncate) return;
    fail.truncate = false;
    throw Object.assign(new Error('EIO: i/o error, truncate'), { code: 'EIO' });
  };
  const truncateSync = (path: string, len?: number): void => {
    if (String(path).endsWith('manifest.jsonl')) seen.calls.push('truncate');
    failTruncate();
    fs.truncateSync(path, len);
  };
  const ftruncateSync = (fd: number, len?: number): void => {
    if (manifestFds.has(fd)) seen.ops.push('ftruncate');
    if (manifestFds.has(fd)) seen.calls.push('ftruncate');
    failTruncate();
    fs.ftruncateSync(fd, len);
  };
  const mocked = { openSync, closeSync, fsyncSync, renameSync, truncateSync, ftruncateSync };
  Object.assign(mocked, { writeSync });
  return { ...fs, ...mocked, default: { ...fs, ...mocked } };
});

let vault: string;
let warnings: string[];
const log = {
  level: 'debug' as const,
  error: () => {},
  warn: (m: string) => void warnings.push(m),
  info: () => {},
  debug: () => {},
};
const BIG = { maxBytes: 1e9, maxEntries: 1e6 };
const write = (j: Journal, tool: string) =>
  journalWrite({ journal: j }, tool, `${tool}.md`, 'v1', 'v2');
const tools = (j: Journal) => j.list({ limit: 100 }).writes.map((w) => `${w.seq}${w.tool}`);
const manifestRows = async () =>
  (await readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8'))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l).tool as string);

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-journal-rollback-'));
  warnings = [];
});
afterEach(async () => {
  fail.manifestFsync = false;
  fail.rollbackFsync = false;
  fail.manifestRename = false;
  fail.truncate = false;
  fail.voidWrite = '';
  await rm(vault, { recursive: true, force: true });
});

describe('Journal: a failed append', () => {
  it('leaves no row when the fsync after the append fails', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    fail.manifestFsync = true;
    await expect(write(j, 'b')).rejects.toThrow(/EIO/);
    expect(fail.manifestFsync).toBe(false);
    // SHA-662: a void row keeps b's seq, so it is never handed out again.
    expect(await manifestRows()).toEqual(['a', 'void']);
    expect(tools(await Journal.open(vault, BIG))).toEqual(['1a']);
    // The running journal carries on at the seq after the void row.
    await write(j, 'c');
    expect(tools(j)).toEqual(['3c', '1a']);
    expect(tools(await Journal.open(vault, BIG))).toEqual(['3c', '1a']);
  });

  it('marks the first row that commits, not the one that was voided', async () => {
    const j = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    await expect(write(j, 'a')).rejects.toThrow(/EIO/);
    await write(j, 'b');
    const rows = (await readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8'))
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.tool, r.sessionStart])).toEqual([
      ['void', undefined],
      ['b', true],
    ]);
  });

  it('leaves no row when the first append to a new manifest fails', async () => {
    const j = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    await expect(write(j, 'a')).rejects.toThrow(/EIO/);
    expect(await manifestRows()).toEqual(['void']);
    expect(tools(await Journal.open(vault, BIG))).toEqual([]);
  });

  it('fsyncs the manifest after cutting the row off', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    fail.manifestFsync = true;
    seen.ops = [];
    await expect(write(j, 'b')).rejects.toThrow(/EIO/);
    // The failed append's fsync, then the cut, then the fsync that makes it durable.
    expect(seen.ops).toEqual(['fsync', 'ftruncate', 'fsync']);
  });

  it('reports the append error when the fsync after the cut fails too', async () => {
    const j = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    fail.rollbackFsync = true;
    await expect(write(j, 'a')).rejects.toThrow('EIO: i/o error, fsync');
    expect(fail.rollbackFsync).toBe(false);
    expect(warnings.some((w) => w.includes('roll back'))).toBe(true);
    await write(j, 'b');
    expect(tools(j)).toEqual(tools(await Journal.open(vault, BIG)));
  });

  it('warns and rereads the manifest when the rollback itself fails', async () => {
    const j = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    fail.truncate = true;
    await expect(write(j, 'a')).rejects.toThrow(/fsync/);
    expect(fail.truncate).toBe(false);
    expect(warnings.some((w) => w.includes('roll back'))).toBe(true);
    // The row stayed on disk, so it loads as committed; the next seq follows it.
    await write(j, 'b');
    expect(tools(j)).toEqual(['2b', '1a']);
  });
});

const CAP = { maxBytes: 1e9, maxEntries: 2 };
const manifest = () => join(vault, HISTORY_DIR, 'manifest.jsonl');

/**
 * A appends row b and its fsync fails. B refreshes while b is on disk
 * (replayed here in place, same inode), then A rolls b back. Returns B,
 * which has b cached. With `voidFails`, the void row's write fails too, so
 * the rollback is the cut alone and b's seq is free again.
 */
async function staleAfterRollback(config: typeof CAP, voidFails = false) {
  const a = await Journal.open(vault, config, { log });
  const b = await Journal.open(vault, config, { log });
  await write(a, 'a');
  fail.manifestFsync = true;
  if (voidFails) fail.voidWrite = 'error';
  await expect(write(a, 'b')).rejects.toThrow(/EIO/);
  const rolledBack = await readFile(manifest(), 'utf8');
  await writeFile(manifest(), seen.manifest);
  await b.refresh();
  expect(tools(b)).toEqual(['2b', '1a']);
  await writeFile(manifest(), rolledBack);
  return { a, b };
}

describe('Journal: another process saw the rolled-back row', () => {
  it('a locked commit notices a same-length row in place of the cached one', async () => {
    const { a, b } = await staleAfterRollback(CAP, true);
    // Same length as b, and the same seq: B's size check can't tell them apart.
    await write(a, 'c');
    await write(b, 'd');
    expect(await manifestRows()).toEqual(['c', 'd']);
    expect(tools(b)).toEqual(tools(await Journal.open(vault, CAP)));
    expect(tools(b).map((t) => t.slice(-1))).toEqual(['d', 'c']);
  });

  it('a refresh rereads from the start when the cached last row changed', async () => {
    const { a, b } = await staleAfterRollback({ maxBytes: 1e9, maxEntries: 100 }, true);
    // Longer than b: a reread from B's old offset would start mid-row.
    await write(a, 'longer-c');
    await b.refresh();
    expect(tools(b)).toEqual(['2longer-c', '1a']);
  });
});

describe('Journal: a void row keeps a rolled-back seq (SHA-662)', () => {
  const ctxOf = (j: Journal) =>
    ({ vaultRoot: vault, journal: j, policy: PERMISSIVE_POLICY }) as unknown as ServerContext;
  const failedRowTs = () => JSON.parse(seen.manifest.trimEnd().split('\n').at(-1) ?? '').ts;

  it('a process that saw the failed row finds a void entry under its seq', async () => {
    const { a, b } = await staleAfterRollback(BIG);
    await write(a, 'longer-c');
    // undo_write refreshes first, and its seq now names the void row, not c.
    await expect(undoWrite(ctxOf(b), { seq: 2 })).rejects.toThrow(/"error":"nothing_to_undo"/);
    expect(b.get(2)).toEqual({ seq: 2, ts: failedRowTs(), tool: 'void', files: [], undoOf: 2 });
    expect(tools(b)).toEqual(['3longer-c', '1a']);
  });

  it('a process that never saw the failed row takes the next seq', async () => {
    const a = await Journal.open(vault, BIG, { log });
    await write(a, 'a');
    const c = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    await expect(write(a, 'b')).rejects.toThrow(/EIO/);
    await write(c, 'c');
    expect(tools(c)).toEqual(['3c', '1a']);
    expect(await manifestRows()).toEqual(['a', 'void', 'c']);
  });

  it('keeps the real write when a process that cached the failed row compacts', async () => {
    for (const order of ['a first', 'b first']) {
      await rm(join(vault, HISTORY_DIR), { recursive: true, force: true });
      const { a, b } = await staleAfterRollback(CAP);
      if (order === 'a first') await write(a, 'c');
      await write(b, 'd');
      if (order === 'b first') await write(a, 'c');
      const want = order === 'a first' ? ['c', 'd'] : ['d', 'c'];
      expect(await manifestRows()).toEqual(want);
      expect(tools(await Journal.open(vault, CAP)).map((t) => t.slice(-1))).toEqual(
        want.toReversed(),
      );
    }
  });

  it('a crash between the cut and the void row leaves no phantom row', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    fail.manifestFsync = true;
    fail.voidWrite = 'crash';
    await expect(write(j, 'b')).rejects.toThrow('EIO: i/o error, fsync');
    const aRow = seen.crash.cut;
    expect(aRow.split('\n')).toHaveLength(2);
    expect(seen.crash.torn.length).toBeGreaterThan(aRow.length);
    for (const state of [seen.crash.cut, seen.crash.torn]) {
      await writeFile(manifest(), state);
      warnings = [];
      const fresh = await Journal.open(vault, BIG, { log });
      expect(tools(fresh)).toEqual(['1a']);
      // Half a void row is a torn line: skipped with a warning, cut off by the next write.
      expect(warnings.includes('journal: skipping malformed manifest line')).toBe(state !== aRow);
      await write(fresh, 'c');
      expect(await manifestRows()).toEqual(['a', 'c']);
      expect(tools(fresh)).toEqual(['2c', '1a']);
    }
  });

  it('reports the append error and leaves no partial line when the void row fails', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    const aRow = await readFile(manifest(), 'utf8');
    fail.manifestFsync = true;
    fail.voidWrite = 'error';
    seen.ops = [];
    await expect(write(j, 'b')).rejects.toThrow('EIO: i/o error, fsync');
    expect(fail.voidWrite).toBe('');
    // The append's fsync, the cut, then the fallback cut and its own fsync.
    expect(seen.ops).toEqual(['fsync', 'ftruncate', 'ftruncate', 'fsync']);
    expect(await readFile(manifest(), 'utf8')).toBe(aRow);
    expect(warnings.some((w) => w.includes('void row'))).toBe(true);
    await write(j, 'c');
    expect(tools(j)).toEqual(['2c', '1a']);
    expect(tools(await Journal.open(vault, BIG))).toEqual(['2c', '1a']);
  });

  it('list_writes hides it, default undo skips it, undo by seq has nothing to undo', async () => {
    const j = await Journal.open(vault, BIG, { log });
    fail.manifestFsync = true;
    await expect(write(j, 'a')).rejects.toThrow(/EIO/);
    await expect(undoWrite(ctxOf(j), {})).rejects.toThrow('No undoable writes in the journal.');
    await write(j, 'b');
    fail.manifestFsync = true;
    await expect(write(j, 'c')).rejects.toThrow(/EIO/);
    expect(await manifestRows()).toEqual(['void', 'b', 'void']);
    expect(listWrites(ctxOf(j), {})).toEqual({
      writes: [expect.objectContaining({ seq: 2, tool: 'b' })],
      total: 1,
    });
    expect(j.latestUndoable()?.seq).toBe(2);
    // b.md was never written, so the default undo stops at a conflict on seq 2.
    await expect(undoWrite(ctxOf(j), {})).rejects.toThrow(/"error":"undo_conflict","seq":2/);
    for (const seq of [1, 3]) {
      const err = await undoWrite(ctxOf(j), { seq }).catch((e: Error) => JSON.parse(e.message));
      expect(err).toEqual({
        error: 'nothing_to_undo',
        seq,
        hint: expect.stringMatching(/failed/),
      });
    }
  });

  it('a failed write evicts nothing; the next successful write applies the caps', async () => {
    const j = await Journal.open(vault, { maxBytes: 6, maxEntries: 1 }, { log });
    await journalWrite({ journal: j }, 'a', 'a.md', 'aaaa', 'v2');
    // b's pre-image is stored before the append fails: 8 bytes, over the byte cap.
    fail.manifestFsync = true;
    await expect(journalWrite({ journal: j }, 'b', 'b.md', 'bbbb', 'v2')).rejects.toThrow(/EIO/);
    expect(await manifestRows()).toEqual(['a', 'void']);
    expect(j.list({}).writes).toEqual([expect.objectContaining({ tool: 'a', undoable: true })]);
    await write(j, 'd');
    expect(await manifestRows()).toEqual(['d']);
  });

  it('finishes a void row that is written short', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    fail.manifestFsync = true;
    fail.voidWrite = 'short';
    await expect(write(j, 'b')).rejects.toThrow(/EIO/);
    expect(fail.voidWrite).toBe('');
    expect(await manifestRows()).toEqual(['a', 'void']);
  });

  it('adds no manifest calls to a normal commit', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    seen.calls = [];
    await write(j, 'b');
    // The cache check, then the append and its fsync.
    expect(seen.calls).toEqual(['open:r', 'open:a', 'write', 'fsync']);
  });
});

describe('Journal: a failed compaction', () => {
  const CAP = { maxBytes: 1e9, maxEntries: 2 };

  it('does not fail the write, and the next commit compacts to the cap', async () => {
    const j = await Journal.open(vault, CAP, { log });
    await write(j, 'a');
    await write(j, 'b');
    fail.manifestRename = true;
    const entry = await write(j, 'c').then(() => j.get(3));
    expect(fail.manifestRename).toBe(false);
    expect(entry?.tool).toBe('c');
    expect(warnings.some((w) => w.includes('compaction failed'))).toBe(true);
    expect(await manifestRows()).toEqual(['a', 'b', 'c']);

    // The running journal and a fresh open agree on what is listed.
    await j.refresh();
    const fresh = await Journal.open(vault, CAP);
    expect(tools(j)).toContain('3c');
    expect(tools(j)).toEqual(tools(fresh));

    await write(j, 'd');
    expect(await manifestRows()).toEqual(['c', 'd']);
    expect(tools(j)).toEqual(['4d', '3c']);
    expect(tools(await Journal.open(vault, CAP))).toEqual(['4d', '3c']);
  });
});

describe('Journal.voidEntry: the row of a write that lost its re-check (SHA-670)', () => {
  const lines = async () =>
    (await readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8')).split('\n');
  /** The void row for a manifest line: same seq, ts and session fields. */
  const voidLine = (line = '') => {
    const { seq, ts, session, client } = JSON.parse(line) as JournalEntry;
    return JSON.stringify({ seq, ts, tool: 'void', files: [], undoOf: seq, session, client });
  };

  it('voids a row that is not last; the rows around it stay intact and undoable', async () => {
    const j = await Journal.open(vault, BIG, { log });
    for (const t of ['a', 'b', 'c']) await write(j, t);
    const before = await lines();
    await j.voidEntry(2);
    expect(await lines()).toEqual([before[0], voidLine(before[1]), before[2], '']);
    for (const journal of [j, await Journal.open(vault, BIG)]) {
      expect(journal.list().writes.map((w) => [w.seq, w.undoable])).toEqual([
        [3, true],
        [1, true],
      ]);
      expect(journal.latestUndoable()?.seq).toBe(3);
      expect(await journal.preimage(journal.get(1)?.files[0]?.preHash ?? '')).toBe('v1');
    }
    expect(warnings).toEqual([]);
  });

  it("keeps the row's session, client and session-start mark", async () => {
    const j = await Journal.open(vault, BIG, { log, session: 'cccccccc' });
    await write(j, 'a');
    await write(j, 'b');
    const first = j.since(0)[0];
    await j.voidEntry(1);
    for (const journal of [j, await Journal.open(vault, BIG)]) {
      expect(journal.since(0)[0]).toEqual({
        seq: 1,
        ts: first?.ts,
        tool: 'void',
        files: [],
        undoOf: 1,
        session: 'cccccccc',
        client: first?.client,
        sessionStart: true,
      });
    }
  });

  it('replaces the last row by a rewrite; another process stops listing it, seq kept', async () => {
    const j = await Journal.open(vault, BIG, { log });
    const other = await Journal.open(vault, BIG);
    await write(j, 'a');
    await write(j, 'b');
    await other.refresh();
    const before = await lines();
    seen.calls.length = 0;
    await j.voidEntry(2);
    await j.voidEntry(2); // already void, and an unknown seq: no change
    await j.voidEntry(9);
    expect(await lines()).toEqual([before[0], voidLine(before[1]), '']);
    expect(seen.calls.filter((c) => c === 'open:r+' || c === 'ftruncate')).toEqual([]);
    await other.refresh();
    expect(tools(other)).toEqual(['1a']);
    await write(other, 'c');
    expect(tools(other)).toEqual(['3c', '1a']);
  });

  it('rewriteEntryFiles keeps only the landed files, and voids the row when none landed (SHA-673)', async () => {
    const j = await Journal.open(vault, BIG, { log });
    const txn = j.begin('move_note');
    for (const p of ['a.md', 'b.md', 'c.md']) await txn.add(p, `old ${p}`, `new ${p}`);
    await txn.commit();
    await write(j, 'after');
    const before = await lines();
    const row = JSON.parse(before[0] ?? '') as JournalEntry;
    await j.rewriteEntryFiles(1, ['a.md', 'b.md', 'c.md']); // all landed: no change
    expect(await lines()).toEqual(before);

    await j.rewriteEntryFiles(1, ['a.md', 'b.md']);
    const cut = JSON.stringify({ ...row, files: row.files.slice(0, 2) });
    expect(await lines()).toEqual([cut, before[1], '']);
    for (const journal of [j, await Journal.open(vault, BIG)]) {
      expect(journal.list().writes.map((w) => [w.seq, w.undoable])).toEqual([
        [2, true],
        [1, true],
      ]);
      expect(journal.hasPreimage(contentHash('old b.md'))).toBe(true);
      expect(journal.hasPreimage(contentHash('old c.md'))).toBe(false);
    }

    await j.rewriteEntryFiles(1, []);
    expect(JSON.parse((await lines())[0] ?? '')).toMatchObject({ seq: 1, tool: 'void', files: [] });
    expect(warnings).toEqual([]);
  });

  it('a kill while voiding the last row never frees its seq', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'a');
    await write(j, 'b');
    seen.crash.cut = '';
    fail.voidWrite = 'crash'; // an in-place void stops here, after the cut
    await j.voidEntry(2);
    const atKill = seen.crash.cut || (await lines()).join('\n');
    await writeFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), atKill, 'utf8');
    const reopened = await Journal.open(vault, BIG);
    await write(reopened, 'c');
    expect(tools(reopened)).toEqual(['3c', '1a']);
  });

  it('removes the pre-image only the voided row used, and keeps a shared one', async () => {
    const j = await Journal.open(vault, BIG, { log });
    const blob = (s: string) => join(vault, HISTORY_DIR, 'blobs', contentHash(s));
    await write(j, 'a'); // pre-image 'v1'
    await journalWrite({ journal: j }, 'b', 'b.md', 'only b', 'x');
    await write(j, 'c'); // 'v1' again
    const bytes = j.storedBytes;
    await j.voidEntry(2);
    await j.voidEntry(3);
    await expect(readFile(blob('only b'), 'utf8')).rejects.toThrow(/ENOENT/);
    expect(await readFile(blob('v1'), 'utf8')).toBe('v1');
    expect(j.storedBytes).toBe(bytes - 'only b'.length);
    expect((await Journal.open(vault, BIG)).storedBytes).toBe(bytes - 'only b'.length);
    expect(j.list().writes.map((w) => [w.seq, w.undoable])).toEqual([[1, true]]);
  });

  it('logs at debug, and the row stays void, when an unused pre-image cannot be removed', async () => {
    const debug: string[] = [];
    const j = await Journal.open(vault, BIG, { log: { ...log, debug: (m) => void debug.push(m) } });
    await journalWrite({ journal: j }, 'b', 'b.md', 'only b', 'x');
    const blob = join(vault, HISTORY_DIR, 'blobs', contentHash('only b'));
    const bytes = j.storedBytes;
    await rm(blob);
    await mkdir(join(blob, 'held'), { recursive: true }); // rm without recursive can't remove it
    await j.voidEntry(1);
    expect(debug).toEqual(['journal: could not remove an unused pre-image']);
    expect(tools(j)).toEqual([]);
    expect(j.storedBytes).toBe(bytes);
    expect(warnings).toEqual([]);
  });

  it('logs a warning when voiding fails, and leaves the row', async () => {
    const j = await Journal.open(vault, BIG, { log });
    await write(j, 'w1');
    const before = await lines();
    fail.manifestRename = true;
    await j.voidEntry(1);
    expect(fail.manifestRename).toBe(false);
    expect(await lines()).toEqual(before);
    expect(warnings).toEqual(['journal: could not void the row of a write that was not made']);
    expect(tools(j)).toEqual(['1w1']);
    expect(await readFile(join(vault, HISTORY_DIR, 'blobs', contentHash('v1')), 'utf8')).toBe('v1');
  });
});
