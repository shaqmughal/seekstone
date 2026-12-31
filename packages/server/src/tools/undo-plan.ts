import type { JournalEntry } from '../journal.js';

/**
 * The session undo plan (SHA-491 D2, D3): which paths an undo of one
 * session's entries (in seq order) would put back, and which groups it must
 * leave and why. Pure: disk, journal and policy come in through `PlanIO`.
 */
export interface UndoPlan {
  /** Set when compaction dropped the session's first rows (see `notUndoable`). */
  reason?: 'history_trimmed';
  restore: { path: string; to: 'previous' | 'absent' }[];
  /** Only paths the read scope shows. */
  skipped: { paths: string[]; reason: 'changed_since' | 'chain_broken' | 'out_of_scope' }[];
  /**
   * Groups whose pre-session state was evicted, and the entries that held it.
   * When compaction dropped the session's first rows, every group is here
   * with no seqs: those entries are gone.
   */
  notUndoable: { paths: string[]; seqs: number[] }[];
}

export interface PlanIO {
  /** Hash on disk now; null when absent. */
  currentHash(path: string): string | null;
  hasPreimage(hash: string): boolean;
  /**
   * The session also wrote this path under another spelling of what may be the
   * same file. Its chain is then split in two, so neither half can be trusted.
   */
  respelled?(path: string): boolean;
  /** A folder on the way to this path is a file now, so nothing can be put back there. */
  blocked?(path: string): boolean;
  visible(path: string): boolean;
  writable(path: string): boolean;
}

export function planSessionUndo(unsorted: readonly JournalEntry[], io: PlanIO): UndoPlan {
  // The chain checks and the session-start mark both rely on seq order.
  const entries = [...unsorted].sort((a, b) => a.seq - b.seq);
  // Per path: hash before the session's first write and after its last, the
  // entry holding the first pre-image, and whether an outside write broke the chain.
  const state = new Map<
    string,
    { before: string | null; after: string | null; seq: number; broken: boolean }
  >();
  // Union-find: the paths of one entry form one group, so a move's old path,
  // new path and relinked notes stay together.
  const parent = new Map<string, string>();
  // Path halving: without it, a note relinked by many moves gets a parent
  // chain one link longer per move, and planning goes quadratic.
  const find = (p: string): string => {
    let x = p;
    for (let up = parent.get(x) as string; up !== x; up = parent.get(x) as string) {
      const grand = parent.get(up) as string;
      parent.set(x, grand);
      x = grand;
    }
    return x;
  };
  for (const e of entries) {
    for (const f of e.files) {
      const s = state.get(f.path);
      if (s === undefined) {
        state.set(f.path, { before: f.preHash, after: f.postHash, seq: e.seq, broken: false });
        parent.set(f.path, f.path);
      } else {
        s.broken ||= f.preHash !== s.after;
        s.after = f.postHash;
      }
      parent.set(find(f.path), find(e.files[0]?.path as string));
    }
  }
  const groups = new Map<string, string[]>();
  for (const p of state.keys()) {
    const root = find(p);
    const group = groups.get(root);
    if (group === undefined) groups.set(root, [p]);
    else group.push(p);
  }

  // Without the session's first row, a path's earliest remaining pre-image may
  // be one the session wrote, and paths only in the dropped rows are missing.
  // A voided first row keeps the mark but has no files.
  const truncated = entries[0] !== undefined && entries[0].sessionStart !== true;
  const plan: UndoPlan = truncated
    ? { reason: 'history_trimmed', restore: [], skipped: [], notUndoable: [] }
    : { restore: [], skipped: [], notUndoable: [] };
  for (const paths of groups.values()) {
    const at = (p: string) => state.get(p) as NonNullable<ReturnType<typeof state.get>>;
    // Hidden names never reach the result; a group with none shown is left out.
    const shown = paths.filter((p) => io.visible(p));
    // A path back at its first state needs no pre-image, so losing it blocks nothing.
    const content = paths.filter((p) => at(p).before !== null && at(p).before !== at(p).after);
    const evicted = content.filter((p) => !io.hasPreimage(at(p).before as string));
    if (shown.length < paths.length || !paths.every((p) => io.writable(p))) {
      if (shown.length > 0) plan.skipped.push({ paths: shown, reason: 'out_of_scope' });
    } else if (paths.some((p) => at(p).broken || io.respelled?.(p) === true)) {
      plan.skipped.push({ paths, reason: 'chain_broken' });
    } else if (truncated) {
      plan.notUndoable.push({ paths, seqs: [] });
    } else if (evicted.length > 0) {
      const seqs = [...new Set(evicted.map((p) => at(p).seq))].sort((a, b) => a - b);
      plan.notUndoable.push({ paths, seqs });
    } else if (
      paths.some((p) => io.currentHash(p) !== at(p).after) ||
      content.some((p) => io.blocked?.(p) === true)
    ) {
      // Last, as the one reason `force` (part B2) may override.
      plan.skipped.push({ paths, reason: 'changed_since' });
    } else {
      // A path back at its first state (created, then deleted) needs nothing.
      for (const p of paths.filter((p) => at(p).before !== at(p).after)) {
        plan.restore.push({ path: p, to: at(p).before === null ? 'absent' : 'previous' });
      }
    }
  }
  return plan;
}

/**
 * A key two paths share when some disk may take them for one file. Wider than
 * `foldPath`: APFS also folds `ß` to `ss`, a final sigma and ligatures, and
 * Windows drops dots and spaces at the end of a name. Too wide is safe here,
 * because `respellings` asks the disk.
 */
export const spellingKey = (path: string): string =>
  path
    .normalize('NFD')
    .toLowerCase()
    .toUpperCase()
    .normalize('NFC')
    .replace(/[. ]+(?=\/|$)/g, '');

/**
 * Which of `paths` (one `spellingKey`) may be the same file as another of
 * them. `ids` holds each path's identity on disk, undefined when it isn't
 * there. Only different identities prove two files. Two missing paths can't be
 * told apart, whatever a third spelling shows.
 */
export function respellings(
  paths: readonly string[],
  ids: readonly (string | undefined)[],
): string[] {
  return paths.filter((_, i) => ids.some((id, j) => j !== i && id === ids[i]));
}
