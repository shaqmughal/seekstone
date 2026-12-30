import { readFile } from 'node:fs/promises';
import { parseFrontmatter } from '@seekstone/core/frontmatter';
import { z } from 'zod';
import { type AtomicWriteDeps, atomicWrite, WriteConflictError } from '../atomic-write.js';
import { assertHashMatch, contentHash, writeConflict } from '../content-hash.js';
import type { ServerContext } from '../context.js';
import { refreshCachedNote } from '../index/doc.js';
import { journalWrite } from '../journal.js';
import { assertWritable } from '../policy.js';
import { resolveVaultPath } from '../vault-path.js';

export const AppendNoteInput = z.object({
  path: z.string().describe('Vault-relative path to the note.'),
  content: z
    .string()
    .min(1)
    .describe(
      'Text to append to the note body. Will be separated from existing content by a blank line.',
    ),
  prevHash: z
    .string()
    .optional()
    .describe(
      'Optional compare-and-swap guard: the contentHash from a prior read. Fails with hash_conflict on mismatch.',
    ),
});
export type AppendNoteInput = z.infer<typeof AppendNoteInput>;

export interface AppendNoteResult {
  path: string;
  bytesWritten: number;
  /** sha-256 (hex) of the new content — usable as prevHash for a chained edit. */
  contentHash: string;
}

/**
 * Append text to a note body without touching the frontmatter.
 *
 * The write contract:
 *   - The frontmatter block (if any) is preserved byte-for-byte.
 *   - A blank line is inserted before the appended content if the body
 *     does not already end with one (keeps Obsidian's visual spacing).
 *   - The file is written atomically (temp file + rename).
 *   - If the note changed on disk since it was read, nothing is written and
 *     the journal row is voided (hash_conflict, `stage: "write"`).
 * `deps` are `atomicWrite`'s test seams; production callers pass nothing.
 */
export async function appendNote(
  ctx: ServerContext,
  input: AppendNoteInput,
  deps?: AtomicWriteDeps,
): Promise<AppendNoteResult> {
  assertWritable(ctx.policy, input.path, ctx.vaultRoot);
  const absPath = resolveVaultPath(ctx, input.path);

  const original = await readFile(absPath, 'utf8');
  if (input.prevHash !== undefined) assertHashMatch(original, input.prevHash, input.path);
  const fm = parseFrontmatter(original);

  // Ensure body ends with exactly one trailing newline before appending.
  const body = fm.body.endsWith('\n') ? fm.body : `${fm.body}\n`;
  const separator = body.endsWith('\n\n') ? '' : '\n';
  const newBody = `${body}${separator}${input.content}`;

  // Reconstruct: original header (FM + delimiters) + new body.
  const header = original.slice(0, fm.bodyStart);
  const newContent = `${header}${newBody}`;

  const entry = await journalWrite(ctx, 'append_note', input.path, original, newContent);
  try {
    // An outside save since the read above is kept, not overwritten (SHA-670).
    await atomicWrite(absPath, newContent, { ...deps, expect: original });
  } catch (err) {
    if (!(err instanceof WriteConflictError)) throw err;
    if (entry) await ctx.journal?.voidEntry(entry.seq);
    throw writeConflict(input.path, contentHash(original), err.actualHash);
  }

  // Size, mtime, tags and tasks are current now; the watcher re-indexes search terms.
  refreshCachedNote(ctx, input.path, newContent, { keepsLinks: true });

  return {
    path: input.path,
    bytesWritten: Buffer.byteLength(newContent, 'utf8'),
    contentHash: contentHash(newContent),
  };
}
