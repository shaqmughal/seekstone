import { z } from 'zod';
import type { ServerContext } from '../context.js';
import type { JournalListOptions, JournalListRow } from '../journal.js';
import { isReadable } from '../policy.js';

export const ListWritesInput = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(20)
    .describe('Max entries to return, newest first (1–200, default 20).'),
  path: z.string().optional().describe('Only entries that touched this vault-relative path.'),
  session: z.string().optional().describe('Only entries from this session id, or "current".'),
});
export type ListWritesInput = z.input<typeof ListWritesInput>;

export interface ListWritesResult {
  /** Newest first. Metadata only — no note content. */
  writes: JournalListRow[];
  /** Total matching entries in the journal (before `limit`). */
  total: number;
  /**
   * Present (true) only when no journal is open: SEEKSTONE_HISTORY=0, read-only
   * mode, or history turned off because its folder crosses a symlink.
   */
  disabled?: true;
}

/** Recent journal entries — what `undo_write` can revert. */
export function listWrites(ctx: ServerContext, rawInput: ListWritesInput): ListWritesResult {
  const input = ListWritesInput.parse(rawInput);
  if (!ctx.journal) return { writes: [], total: 0, disabled: true };
  const opts: JournalListOptions = { limit: input.limit };
  if (input.path !== undefined) opts.path = input.path;
  // "current" is this server process's own session.
  if (input.session !== undefined) {
    opts.session = input.session === 'current' ? ctx.journal.session : input.session;
  }
  // Entries that touched a path outside SEEKSTONE_READ_PATHS stay hidden (SHA-291 D3).
  if (ctx.policy.readGlobs) opts.visible = (p) => isReadable(ctx.policy, p);
  return ctx.journal.list(opts);
}
