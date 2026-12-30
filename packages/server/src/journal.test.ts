import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHash } from './content-hash.js';
import { HISTORY_DIR, Journal, journalWrite, resolveJournalConfig } from './journal.js';

let vault: string;

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-journal-'));
});

afterEach(async () => {
  await rm(vault, { recursive: true, force: true });
});

const BIG = { maxBytes: 1e9, maxEntries: 1e6 };

describe('resolveJournalConfig', () => {
  it('defaults to 50 MB / 1000 entries', () => {
    expect(resolveJournalConfig({})).toEqual({ maxBytes: 50e6, maxEntries: 1000 });
  });
  it('SEEKSTONE_HISTORY=0|false|off disables', () => {
    for (const v of ['0', 'false', 'OFF', ' off ']) {
      expect(resolveJournalConfig({ SEEKSTONE_HISTORY: v })).toBeUndefined();
    }
    expect(resolveJournalConfig({ SEEKSTONE_HISTORY: '1' })).toBeDefined();
  });
  it('SEEKSTONE_HISTORY=true|yes|on keeps it on, and no disables (SHA-633)', () => {
    for (const v of ['true', 'TRUE', 'yes', 'on', '']) {
      expect(resolveJournalConfig({ SEEKSTONE_HISTORY: v })).toBeDefined();
    }
    expect(resolveJournalConfig({ SEEKSTONE_HISTORY: 'no' })).toBeUndefined();
  });
  it('reads size and entry caps', () => {
    expect(
      resolveJournalConfig({
        SEEKSTONE_HISTORY_MAX_SIZE: '10mb',
        SEEKSTONE_HISTORY_MAX_ENTRIES: '5',
      }),
    ).toEqual({ maxBytes: 10e6, maxEntries: 5 });
    // Garbage falls back to defaults rather than disabling retention.
    expect(
      resolveJournalConfig({
        SEEKSTONE_HISTORY_MAX_SIZE: 'lots',
        SEEKSTONE_HISTORY_MAX_ENTRIES: '-1',
      }),
    ).toEqual({ maxBytes: 50e6, maxEntries: 1000 });
  });
});

describe('Journal', () => {
  it('stores pre-images content-addressed and lists newest first', async () => {
    const j = await Journal.open(vault, BIG);
    await journalWrite({ journal: j }, 'append_note', 'a.md', 'v1', 'v2');
    await journalWrite({ journal: j }, 'replace_in_note', 'a.md', 'v2', 'v3');
    await journalWrite({ journal: j }, 'create_note', 'b.md', null, 'new');

    const { writes, total } = j.list();
    expect(total).toBe(3);
    expect(writes.map((w) => w.seq)).toEqual([3, 2, 1]);
    expect(writes[0]).toMatchObject({ tool: 'create_note', paths: ['b.md'], undoable: true });
    expect(j.list({ path: 'a.md' }).total).toBe(2);
    expect(j.list({ limit: 1 }).writes).toHaveLength(1);

    const blobs = await readdir(join(vault, HISTORY_DIR, 'blobs'));
    expect(blobs.sort()).toEqual([contentHash('v1'), contentHash('v2')].sort());
    expect(await j.preimage(contentHash('v1'))).toBe('v1');
    expect(j.get(2)?.files[0]).toEqual({
      path: 'a.md',
      preHash: contentHash('v2'),
      postHash: contentHash('v3'),
    });
  });

  it('dedupes identical pre-images across entries', async () => {
    const j = await Journal.open(vault, BIG);
    await journalWrite({ journal: j }, 't', 'a.md', 'same', 'x');
    await journalWrite({ journal: j }, 't', 'b.md', 'same', 'y');
    expect(await readdir(join(vault, HISTORY_DIR, 'blobs'))).toHaveLength(1);
    expect(j.storedBytes).toBe(4);
  });

  it('persists across reopen with monotonic seq', async () => {
    const j1 = await Journal.open(vault, BIG);
    await journalWrite({ journal: j1 }, 't', 'a.md', 'v1', 'v2');
    await journalWrite({ journal: j1 }, 't', 'a.md', 'v2', 'v3');

    const j2 = await Journal.open(vault, BIG);
    expect(j2.list().total).toBe(2);
    expect(j2.latestUndoable()?.seq).toBe(2);
    await journalWrite({ journal: j2 }, 't', 'a.md', 'v3', 'v4');
    expect(j2.list().writes[0]?.seq).toBe(3);
    expect(j2.storedBytes).toBe(6);
  });

  it('survives a torn manifest line and ignores non-monotonic rows', async () => {
    const j1 = await Journal.open(vault, BIG);
    await journalWrite({ journal: j1 }, 't', 'a.md', 'v1', 'v2');
    const manifest = join(vault, HISTORY_DIR, 'manifest.jsonl');
    await appendFile(manifest, '{"seq":2,"ts":"x","tool":"t","fi', 'utf8'); // torn
    const warnings: string[] = [];
    const log = {
      level: 'debug' as const,
      error: () => {},
      warn: (m: string) => void warnings.push(m),
      info: () => {},
      debug: () => {},
    };
    const j2 = await Journal.open(vault, BIG, { log });
    expect(j2.list().total).toBe(1);
    expect(warnings.some((w) => w.includes('malformed'))).toBe(true);
    // The next commit continues from the last good seq.
    await journalWrite({ journal: j2 }, 't', 'a.md', 'v2', 'v3');
    expect(j2.list().writes[0]?.seq).toBe(2);
    // ...on a line of its own, so it survives the next reopen (SHA-559).
    expect((await Journal.open(vault, BIG)).list().total).toBe(2);
  });

  it('marks entries whose blobs were evicted by the byte cap as not undoable', async () => {
    const j = await Journal.open(vault, { maxBytes: 6, maxEntries: 1e6 });
    await journalWrite({ journal: j }, 't', 'a.md', '1234567', 'x'); // 7 bytes, its own: none counted
    // 14 stored, 7 counted without seq 2's own > 6 → evict seq 1
    await journalWrite({ journal: j }, 't', 'b.md', 'abcdefg', 'y');
    const rows = j.list().writes;
    expect(rows.find((r) => r.seq === 1)?.undoable).toBe(false);
    expect(rows.find((r) => r.seq === 2)?.undoable).toBe(true);
    expect(j.latestUndoable()?.seq).toBe(2);
    expect(await readdir(join(vault, HISTORY_DIR, 'blobs'))).toEqual([contentHash('abcdefg')]);
    // The row itself is still listed — eviction is never silent.
    expect(j.list().total).toBe(2);
  });

  it('never evicts the entry just committed, even when it alone exceeds the cap', async () => {
    const j = await Journal.open(vault, { maxBytes: 3, maxEntries: 1e6 });
    await journalWrite({ journal: j }, 't', 'a.md', 'way more than three bytes', 'x');
    expect(j.list().writes[0]?.undoable).toBe(true);
  });

  it('keeps a shared blob alive while a newer entry still references it', async () => {
    const j = await Journal.open(vault, { maxBytes: 6, maxEntries: 1e6 });
    await journalWrite({ journal: j }, 't', 'a.md', 'shared!', 'x'); // 7
    await journalWrite({ journal: j }, 't', 'b.md', 'shared!', 'y'); // dedupe, still 7
    // 14 stored, 7 counted without seq 3's own > 6 → evict seq 1
    await journalWrite({ journal: j }, 't', 'c.md', 'other12', 'z');
    // seq 1's blob is also seq 2's blob — it must survive; the cap is then
    // still exceeded, so seq 2's ref goes next and the blob is finally freed.
    const rows = j.list().writes;
    expect(rows.find((r) => r.seq === 1)?.undoable).toBe(false);
    expect(rows.find((r) => r.seq === 2)?.undoable).toBe(false);
    expect(rows.find((r) => r.seq === 3)?.undoable).toBe(true);
    expect(j.storedBytes).toBe(7);
  });

  it('drops the oldest rows past the entry cap and compacts the manifest', async () => {
    const j = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 2 });
    for (let i = 1; i <= 4; i++)
      await journalWrite({ journal: j }, 't', 'a.md', `v${i}`, `v${i + 1}`);
    expect(j.list().writes.map((w) => w.seq)).toEqual([4, 3]);
    const lines = (await readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8'))
      .trim()
      .split('\n');
    expect(lines).toHaveLength(2);
    expect(await readdir(join(vault, HISTORY_DIR, 'blobs'))).toHaveLength(2);
    // seq keeps counting after compaction.
    await journalWrite({ journal: j }, 't', 'a.md', 'v5', 'v6');
    expect(j.list().writes[0]?.seq).toBe(5);
  });

  it('refuses a corrupt blob rather than restoring wrong bytes', async () => {
    const j = await Journal.open(vault, BIG);
    await journalWrite({ journal: j }, 't', 'a.md', 'good', 'x');
    await writeFile(join(vault, HISTORY_DIR, 'blobs', contentHash('good')), 'evil', 'utf8');
    await expect(j.preimage(contentHash('good'))).rejects.toThrow(/corrupt/);
  });

  it('a transaction cannot be committed twice or added to after commit', async () => {
    const j = await Journal.open(vault, BIG);
    const txn = j.begin('t');
    await txn.add('a.md', 'v1', 'v2');
    await txn.commit();
    await expect(txn.commit()).rejects.toThrow(/double commit/);
    await expect(txn.add('b.md', null, 'x')).rejects.toThrow(/after commit/);
  });

  it('journalWrite is a no-op without a journal', async () => {
    await expect(journalWrite({}, 't', 'a.md', 'v1', 'v2')).resolves.toBeUndefined();
  });
});

describe('byte cap leaves out the newest entry (SHA-723)', () => {
  // Ten bytes each, so the caps below are easy to follow.
  const pre = (c: string) => c.repeat(10);
  const undoable = (j: Journal) =>
    Object.fromEntries(j.list().writes.map((w) => [w.seq, w.undoable]));
  const write = (j: Journal, path: string, c: string) =>
    journalWrite({ journal: j }, 't', path, pre(c), 'x');

  it('a write voided at the cap leaves every older entry undoable', async () => {
    const j = await Journal.open(vault, { maxBytes: 20, maxEntries: 1e6 });
    await write(j, 'a.md', 'a');
    await write(j, 'b.md', 'b');
    const third = await write(j, 'c.md', 'c');
    await j.voidEntry(third?.seq ?? 0);
    expect(undoable(j)).toEqual({ 1: true, 2: true });
    expect(j.storedBytes).toBe(20);
  });

  it('an earlier write over the cap is evicted by the next commit, even one that fails', async () => {
    const j = await Journal.open(vault, { maxBytes: 20, maxEntries: 1e6 });
    await write(j, 'a.md', 'a');
    await write(j, 'b.md', 'b');
    await write(j, 'c.md', 'c');
    // Over by this entry's 10 bytes only: nothing is evicted yet.
    expect(undoable(j)).toEqual({ 1: true, 2: true, 3: true });
    expect(j.storedBytes).toBe(30);
    const fourth = await write(j, 'd.md', 'd');
    // Counted without seq 4: 30 > 20, so seq 1 goes, and then 20 is within the cap.
    expect(undoable(j)).toEqual({ 1: false, 2: true, 3: true, 4: true });
    expect(j.storedBytes).toBe(30);
    await j.voidEntry(fourth?.seq ?? 0);
    expect(undoable(j)).toEqual({ 1: false, 2: true, 3: true });
    expect(j.storedBytes).toBe(20);
  });

  it('a multi-file entry runs over the cap by at most its own distinct pre-images', async () => {
    const j = await Journal.open(vault, { maxBytes: 15, maxEntries: 1e6 });
    await write(j, 'a.md', 'a');
    await write(j, 'b.md', 'b');
    const txn = j.begin('move_note');
    await txn.add('c.md', pre('c'), null);
    await txn.add('d.md', pre('d'), 'x');
    await txn.commit();
    // 40 stored, 20 counted: seq 1 goes, then 10 counted is within 15.
    expect(undoable(j)).toEqual({ 1: false, 2: true, 3: true });
    expect(j.storedBytes).toBe(30);
    expect(j.storedBytes).toBeLessThanOrEqual(15 + 20);
  });

  it('counts a pre-image the newest entry holds twice only once', async () => {
    const j = await Journal.open(vault, { maxBytes: 15, maxEntries: 1e6 });
    await write(j, 'a.md', 'a');
    await write(j, 'b.md', 'b');
    const txn = j.begin('rename_heading');
    await txn.add('c.md', pre('c'), 'x');
    await txn.add('d.md', pre('c'), 'y');
    await txn.commit();
    // 30 stored, 20 counted (not 10): seq 1 goes, seq 2 stays.
    expect(undoable(j)).toEqual({ 1: false, 2: true, 3: true });
    expect(j.storedBytes).toBe(20);
  });

  it('evicts no extra history when the newest entry shares a pre-image with an older row', async () => {
    const j = await Journal.open(vault, { maxBytes: 15, maxEntries: 1e6 });
    await write(j, 'a.md', 'a');
    await write(j, 'b.md', 'b');
    // Shares seq 1's pre-image. Evicting seq 1 would free nothing.
    await write(j, 'c.md', 'a');
    expect(undoable(j)).toEqual({ 1: true, 2: true, 3: true });
    expect(j.storedBytes).toBe(20);
  });

  it('an entry larger than the cap stays undoable until the next commit, which evicts it even if that write fails', async () => {
    const j = await Journal.open(vault, { maxBytes: 10, maxEntries: 1e6 });
    await journalWrite({ journal: j }, 't', 'a.md', '12345', 'x');
    await journalWrite({ journal: j }, 't', 'b.md', 'z'.repeat(50), 'y');
    expect(undoable(j)).toEqual({ 1: true, 2: true });
    expect(j.storedBytes).toBe(55);
    const third = await journalWrite({ journal: j }, 't', 'c.md', 'abcde', 'z');
    expect(undoable(j)).toEqual({ 1: false, 2: false, 3: true });
    expect(j.storedBytes).toBe(5);
    // The third write fails after its commit: what it evicted stays evicted.
    await j.voidEntry(third?.seq ?? 0);
    expect(undoable(j)).toEqual({ 1: false, 2: false });
    expect(j.storedBytes).toBe(0);
  });

  // Main's rule, as a model: count every stored pre-image, the newest entry's
  // too. When every write succeeds, leaving out the newest entry's bytes only
  // delays eviction by one commit: every entry the old rule keeps undoable
  // stays undoable, whatever the mix of sizes, shared pre-images and
  // multi-file entries.
  it.each([1, 2, 3, 4])(
    'when no write fails, keeps every entry the old rule keeps (seed %i)',
    async (seed) => {
      const cap = 25;
      const j = await Journal.open(vault, { maxBytes: cap, maxEntries: 1e6 });
      let s = seed;
      const rand = (n: number) => {
        s = (s * 1103515245 + 12345) % 2147483648;
        return (s >>> 16) % n;
      };
      const stored = new Set<string>();
      const rows: { seq: number; pres: string[] }[] = [];
      const total = () => [...stored].reduce((n, p) => n + p.length, 0);
      const evictOld = () => {
        const refs = new Map<string, number>();
        for (const r of rows) for (const p of r.pres) refs.set(p, (refs.get(p) ?? 0) + 1);
        for (let i = 0; total() > cap && i < rows.length - 1; i++) {
          for (const p of rows[i]?.pres ?? []) {
            const n = (refs.get(p) ?? 1) - 1;
            refs.set(p, n);
            if (n === 0) stored.delete(p);
          }
        }
      };
      let evicted = false;
      let deferred = false;
      for (let step = 0; step < 30; step++) {
        const pres = Array.from({ length: rand(4) === 0 ? 2 : 1 }, () =>
          'abcde'.charAt(rand(5)).repeat([3, 5, 8, 13][rand(4)] ?? 3),
        );
        const txn = j.begin('t');
        for (const [k, p] of pres.entries()) await txn.add(`n${k}.md`, p, `x${step}`);
        const seq = (await txn.commit())?.seq ?? 0;
        for (const p of pres) stored.add(p);
        rows.push({ seq, pres });
        evictOld();
        const actual = Object.fromEntries(
          j.list({ limit: 100 }).writes.map((w) => [w.seq, w.undoable]),
        );
        for (const r of rows) {
          if (r.pres.every((p) => stored.has(p))) {
            expect(actual[r.seq], `seq ${r.seq} at step ${step}`).toBe(true);
          } else {
            evicted = true;
            if (actual[r.seq]) deferred = true;
          }
        }
      }
      // The run reaches size eviction, and the new rule keeps an entry the old
      // one had already evicted.
      expect(evicted).toBe(true);
      expect(deferred).toBe(true);
    },
  );
});

describe('Journal.open validation', () => {
  it('skips a well-formed but invalid entry and a non-monotonic seq', async () => {
    const j1 = await Journal.open(vault, BIG);
    await journalWrite({ journal: j1 }, 't', 'a.md', 'v1', 'v2');
    await journalWrite({ journal: j1 }, 't', 'a.md', 'v2', 'v3');
    const manifest = join(vault, HISTORY_DIR, 'manifest.jsonl');
    await appendFile(manifest, '{"seq":9,"ts":"x","tool":"t","files":[{"path":1}]}\n', 'utf8');
    await appendFile(manifest, '{"seq":1,"ts":"x","tool":"t","files":[]}\n', 'utf8');
    const warnings: string[] = [];
    const log = {
      level: 'debug' as const,
      error: () => {},
      warn: (m: string) => void warnings.push(m),
      info: () => {},
      debug: () => {},
    };
    const j2 = await Journal.open(vault, BIG, { log });
    expect(j2.list().total).toBe(2);
    expect(warnings.filter((w) => w.includes('invalid'))).toHaveLength(2);
  });
});
