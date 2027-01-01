import { type AtomicWriteDeps, recheck, retryLocked, WriteConflictError } from './atomic-write.js';
import { filesConflict } from './content-hash.js';
import type { ServerContext } from './context.js';

/** One file of a multi-file write, and what it must hold for the write to go ahead. */
export interface PlannedFile {
  /** Vault key, as journaled. */
  key: string;
  abs: string;
  /** The text the write is based on, or null for no file. */
  expect: string | null;
}

/**
 * Compare every file a multi-file write is about to touch with what the write
 * is based on, after the journal commit and before the first byte changes
 * (SHA-673). If any changed, void the journal row and throw `hash_conflict`
 * listing all of them: nothing is written. A link rewrite is based on the
 * index's copy, so this also catches a note the watcher hasn't re-read yet.
 * One read per file. A file Windows has locked is read again with the rename's
 * backoff; a file that can't be read at all stops the write the same way, with
 * the read's own error.
 */
export async function preflight(
  ctx: ServerContext,
  seq: number | undefined,
  files: PlannedFile[],
  retry?: AtomicWriteDeps['renameRetry'],
): Promise<void> {
  const changed: string[] = [];
  try {
    for (const { key, abs, expect } of files) {
      try {
        await retryLocked(() => recheck(abs, expect), retry);
      } catch (err) {
        if (!(err instanceof WriteConflictError)) throw err;
        changed.push(key);
      }
    }
  } catch (err) {
    if (seq !== undefined) await ctx.journal?.voidEntry(seq);
    throw err;
  }
  if (changed.length > 0) throw await stopped(ctx, seq, changed, [], []);
}

/**
 * The error for a multi-file write that found `changed` and stopped. The
 * journal row is cut down to the files that landed, or voided if none did, so
 * `undo_write` on it reverts exactly those.
 */
export async function stopped(
  ctx: ServerContext,
  seq: number | undefined,
  changed: string[],
  written: string[],
  notWritten: string[],
): Promise<Error> {
  const undoable = seq !== undefined && (await ctx.journal?.rewriteEntryFiles(seq, written));
  return filesConflict(changed, written, notWritten, seq, undoable === true);
}
