import { describe, expect, it } from 'vitest';
import type { JournalEntry } from '../journal.js';
import { type PlanIO, planSessionUndo } from './undo-plan.js';

type F = [path: string, pre: string | null, post: string | null];
/** Entries from [seq, ...files]; files as [path, preHash, postHash]. */
const log = (...es: [number, ...F[]][]): JournalEntry[] =>
  es.map(([seq, ...fs]) => ({
    seq,
    ts: '',
    tool: 't',
    files: fs.map(([path, preHash, postHash]) => ({ path, preHash, postHash })),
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
});
