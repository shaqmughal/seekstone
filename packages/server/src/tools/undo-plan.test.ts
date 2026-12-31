import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentHash } from '../content-hash.js';
import { Journal, type JournalEntry, journalWrite } from '../journal.js';
import { type PlanIO, planSessionUndo, respellings, spellingKey } from './undo-plan.js';

type F = [path: string, pre: string | null, post: string | null];
/** Entries from [seq, ...files]; files as [path, preHash, postHash]. The first starts the session. */
const log = (...es: [number, ...F[]][]): JournalEntry[] =>
  es.map(([seq, ...fs], i) => ({
    seq,
    ts: '',
    tool: 't',
    files: fs.map(([path, preHash, postHash]) => ({ path, preHash, postHash })),
    ...(i === 0 ? { sessionStart: true as const } : {}),
  }));

/** Plan with disk as the session left it, overridden by `disk` and `io`. */
function plan(es: JournalEntry[], disk: Record<string, string> = {}, io: Partial<PlanIO> = {}) {
  const now = new Map(es.flatMap((e) => e.files.map((f) => [f.path, f.postHash] as const)));
  for (const [p, h] of Object.entries(disk)) now.set(p, h);
  return planSessionUndo(es, {
    currentHash: (p) => now.get(p) ?? null,
    hasPreimage: () => true,
    visible: () => true,
    writable: () => true,
    ...io,
  });
}
const prev = (path: string) => ({ path, to: 'previous' });
const absent = (path: string) => ({ path, to: 'absent' });
const move = (seq: number, from: string, to: string, ...linkers: F[]): [number, ...F[]] => [
  seq,
  [from, 'm', null],
  [to, null, 'm'],
  ...linkers,
];

describe('planSessionUndo', () => {
  it.each([
    [
      'a chain of writes to its first state',
      log([1, ['A', 'a0', 'a1']], [2, ['A', 'a1', 'a2']]),
      [prev('A')],
    ],
    [
      'a create to absent, a delete back',
      log([1, ['N', null, 'n']], [2, ['D', 'd', null]]),
      [absent('N'), prev('D')],
    ],
    [
      'a delete then re-create to its first state',
      log([1, ['A', 'a0', null]], [2, ['A', null, 'a1']]),
      [prev('A')],
    ],
    [
      'nothing for a note created then deleted',
      log([1, ['T', null, 't']], [2, ['T', 't', null]]),
      [],
    ],
    ['nothing for an empty session', [], []],
  ])('restores %s', (_, es, restore) => {
    expect(plan(es)).toEqual({ restore, skipped: [], notUndoable: [] });
  });

  it('marks a path chain_broken when an outside write landed between two session writes', () => {
    const p = plan(log([1, ['A', 'a0', 'a1']], [3, ['A', 'aX', 'a2']], [4, ['B', 'b0', 'b1']]));
    expect(p.skipped).toEqual([{ paths: ['A'], reason: 'chain_broken' }]);
    expect(p.restore).toEqual([prev('B')]);
  });

  it('skips a move, transitively joined with the notes it relinked, when one was edited', () => {
    const es = log(move(1, 'A', 'B'), move(2, 'B', 'C', ['L', 'l0', 'l1']), [3, ['D', 'd0', 'd1']]);
    const p = plan(es, { C: 'edited' });
    expect(p.skipped).toEqual([{ paths: ['A', 'B', 'C', 'L'], reason: 'changed_since' }]);
    expect(p.restore).toEqual([prev('D')]);
  });

  it('reports an evicted pre-session state in notUndoable, but not an evicted later one', () => {
    const es = log(
      [1, ['A', 'a0', 'a1']],
      [2, ['A', 'a1', 'a2']],
      [3, ['B', 'b0', 'b1']],
      [4, ['B', 'b1', 'b2']],
    );
    const p = plan(es, {}, { hasPreimage: (h) => h !== 'a0' && h !== 'b1' });
    expect(p).toEqual({
      restore: [prev('B')],
      skipped: [],
      notUndoable: [{ paths: ['A'], seqs: [1] }],
    });
  });

  it('lists every entry that held an evicted pre-session state in a group', () => {
    const es = log([1, ['A', 'a0', 'a1']], [2, ['A', 'a1', 'a2'], ['B', 'b0', 'b1']]);
    const p = plan(es, {}, { hasPreimage: (h) => h === 'a1' });
    expect(p.notUndoable).toEqual([{ paths: ['A', 'B'], seqs: [1, 2] }]);
  });

  it('skips a group with a path outside the write scope as out_of_scope', () => {
    const p = plan(log(move(1, 'In/A', 'Out/A')), {}, { writable: (x) => x.startsWith('In/') });
    expect(p.skipped).toEqual([{ paths: ['In/A', 'Out/A'], reason: 'out_of_scope' }]);
  });

  it('lists only visible paths and leaves out a wholly hidden group', () => {
    const es = log(move(1, 'Open/A', 'Secret/A'), [2, ['Secret/B', 'b0', 'b1']]);
    const p = plan(es, {}, { visible: (x) => !x.startsWith('Secret/') });
    expect(p).toEqual({
      restore: [],
      skipped: [{ paths: ['Open/A'], reason: 'out_of_scope' }],
      notUndoable: [],
    });
    expect(JSON.stringify(p)).not.toContain('Secret');
  });

  it('reports chain_broken before not_undoable and changed_since', () => {
    const p = plan(
      log([1, ['A', 'a0', 'a1']], [3, ['A', 'aX', 'a2']]),
      { A: 'e' },
      { hasPreimage: () => false },
    );
    expect(p.skipped).toEqual([{ paths: ['A'], reason: 'chain_broken' }]);
  });

  it('reports out_of_scope before chain_broken, not_undoable and changed_since', () => {
    const p = plan(
      log([1, ['A', 'a0', 'a1']], [3, ['A', 'aX', 'a2']]),
      { A: 'e' },
      { hasPreimage: () => false, writable: () => false },
    );
    expect(p).toEqual({
      restore: [],
      skipped: [{ paths: ['A'], reason: 'out_of_scope' }],
      notUndoable: [],
    });
  });

  it('reports not_undoable before changed_since', () => {
    const p = plan(log([1, ['A', 'a0', 'a1']]), { A: 'e' }, { hasPreimage: () => false });
    expect(p).toEqual({ restore: [], skipped: [], notUndoable: [{ paths: ['A'], seqs: [1] }] });
  });

  it('joins groups through a path that is not the first file of a later entry', () => {
    // Two moves that both relink L form one group, so editing B skips C, D and L too.
    const es = log(move(1, 'A', 'B', ['L', 'l0', 'l1']), move(2, 'C', 'D', ['L', 'l1', 'l2']));
    const p = plan(es, { B: 'edited' });
    expect(p.restore).toEqual([]);
    expect(p.skipped).toEqual([{ paths: ['A', 'B', 'L', 'C', 'D'], reason: 'changed_since' }]);
  });

  it('skips the whole group when only one of its paths has a broken chain', () => {
    const p = plan(log([1, ['A', 'a0', 'a1'], ['B', 'b0', 'b1']], [3, ['A', 'aX', 'a2']]));
    expect(p).toEqual({
      restore: [],
      skipped: [{ paths: ['A', 'B'], reason: 'chain_broken' }],
      notUndoable: [],
    });
  });

  it('skips a group when a path the session put back to its first state was edited since', () => {
    const es = log([1, ['A', 'a0', 'a1'], ['B', 'b0', 'b1']], [2, ['A', 'a1', 'a0']]);
    expect(plan(es, { A: 'e' }).skipped).toEqual([{ paths: ['A', 'B'], reason: 'changed_since' }]);
  });

  it('restores a group whose unchanged path lost a pre-image it does not need', () => {
    // SHA-707 review item 5: A ends the session as it started, so a0 is never read.
    const es = log([1, ['A', 'a0', 'a1'], ['B', 'b0', 'b1']], [2, ['A', 'a1', 'a0']]);
    const p = plan(es, {}, { hasPreimage: (h) => h !== 'a0' });
    expect(p).toEqual({ restore: [prev('B')], skipped: [], notUndoable: [] });
  });

  it('plans entries given out of seq order as if sorted', () => {
    const es = log([1, ['A', 'a0', 'a1']], [2, ['A', 'a1', 'a2']], [3, ['B', 'b0', 'b1']]);
    // `plan` takes disk from the last entry given, so pin A to the session's end.
    const reversed = plan([...es].reverse(), { A: 'a2' });
    expect(reversed).toEqual(plan(es));
    expect(reversed.restore).toEqual([prev('A'), prev('B')]);
  });

  it("reports every group as not undoable when the session's first row is gone", () => {
    const [, ...rest] = log([1, ['A', 'a0', 'a1']], [2, ['A', 'a1', 'a2']], [3, ['B', 'b0', 'b1']]);
    expect(plan(rest)).toEqual({
      reason: 'history_trimmed',
      restore: [],
      skipped: [],
      notUndoable: [
        { paths: ['A'], seqs: [] },
        { paths: ['B'], seqs: [] },
      ],
    });
  });
});

describe('planSessionUndo on a long session', () => {
  it('stays linear when every move relinks the same note', () => {
    // Without path halving this took 16 s; it takes about 25 ms.
    const moves = Array.from({ length: 20_000 }, (_, i) =>
      move(i + 1, `S${i}`, `T${i}`, ['L', `l${i}`, `l${i + 1}`]),
    );
    const start = performance.now();
    const p = plan(log(...moves), { L: 'edited' });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(p.skipped).toHaveLength(1);
    expect(p.skipped[0]?.paths).toHaveLength(40_001);
  });
});

describe('planSessionUndo with a compacted journal', () => {
  it("restores nothing after the entry cap drops the session's first row", async () => {
    const vault = await mkdtemp(join(tmpdir(), 'undo-plan-'));
    try {
      const j = await Journal.open(
        vault,
        { maxBytes: 1e9, maxEntries: 2 },
        { session: 'aaaaaaaa' },
      );
      await journalWrite({ journal: j }, 'create_note', 'N.md', null, 'n1');
      await journalWrite({ journal: j }, 'edit', 'N.md', 'n1', 'n2');
      expect(j.since(0).map((e) => e.sessionStart)).toEqual([true, undefined]);
      await journalWrite({ journal: j }, 'edit', 'N.md', 'n2', 'n3');
      const es = j.since(0);
      expect(es.map((e) => e.seq)).toEqual([2, 3]);
      const p = planSessionUndo(es, {
        currentHash: () => contentHash('n3'),
        hasPreimage: (h) => j.hasPreimage(h),
        visible: () => true,
        writable: () => true,
      });
      // Without the mark, N.md would be restored to n1, which the session wrote.
      expect(p).toEqual({
        reason: 'history_trimmed',
        restore: [],
        skipped: [],
        notUndoable: [{ paths: ['N.md'], seqs: [] }],
      });
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });
});

describe('planSessionUndo after a voided write', () => {
  it("still finds the session's start when its first write lost the re-check", async () => {
    const vault = await mkdtemp(join(tmpdir(), 'undo-plan-'));
    try {
      const j = await Journal.open(
        vault,
        { maxBytes: 1e9, maxEntries: 100 },
        { session: 'bbbbbbbb' },
      );
      await journalWrite({ journal: j }, 'append_note', 'A.md', 'a0', 'a1');
      await j.voidEntry(1); // an outside save won; nothing was written
      await journalWrite({ journal: j }, 'append_note', 'A.md', 'a0', 'a2');
      const p = planSessionUndo(j.since(0), {
        currentHash: () => contentHash('a2'),
        hasPreimage: (h) => j.hasPreimage(h),
        visible: () => true,
        writable: () => true,
      });
      expect(p).toEqual({
        restore: [{ path: 'A.md', to: 'previous' }],
        skipped: [],
        notUndoable: [],
      });
    } finally {
      await rm(vault, { recursive: true, force: true });
    }
  });
});

describe('one file under two spellings', () => {
  it.each([
    ['Foo.md', 'foo.md'],
    ['Caf\u00e9.md', 'Cafe\u0301.md'],
    ['Stra\u00dfe.md', 'STRASSE.md'],
    ['\u03bf\u03b4\u03bf\u03c2.md', '\u03bf\u03b4\u03bf\u03c3.md'],
    ['\ufb01n.md', 'fin.md'],
    ['\u00b5.md', '\u03bc.md'],
    ['Dir/x.md', 'Dir. /x.md'],
  ])('%s and %s share a key', (a, b) => expect(spellingKey(a)).toBe(spellingKey(b)));

  it('keeps different names apart', () => {
    expect(new Set(['a.md', 'b.md', '.a.md', 'a/b.md', 'a.b.md'].map(spellingKey)).size).toBe(5);
  });

  it.each([
    ['one identity', ['1', '1'], ['a', 'b']],
    ['two identities', ['1', '2'], []],
    ['one missing', ['1', undefined], []],
    ['both missing', [undefined, undefined], ['a', 'b']],
    // A third spelling on disk says nothing about the two that are gone.
    ['two of three missing', [undefined, undefined, '1'], ['a', 'b']],
    ['two of three the same', ['1', '1', '2'], ['a', 'b']],
  ])('%s', (_, ids, same) =>
    expect(respellings(['a', 'b', 'c'].slice(0, ids.length), ids)).toEqual(same),
  );
});
