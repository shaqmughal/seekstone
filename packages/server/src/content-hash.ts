import { createHash } from 'node:crypto';

/**
 * Content hashing for optional compare-and-swap edits.
 *
 * The hash is sha-256 (hex) of the exact raw string a tool read from disk —
 * disk bytes are the version identity. `read_note` and every mutating tool
 * return `contentHash`; edit tools accept `prevHash` and refuse to write when
 * the note changed since it was read. This is conflict DETECTION, not
 * locking: the window between check and rename is the same one the OS gives
 * any two writers. node:crypto is fully offline — the zero-network guarantee
 * is unaffected.
 */
export function contentHash(raw: string | Buffer): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Throw the structured hash_conflict error when `prevHash` no longer matches
 * the freshly-read content. Call immediately after the disk read, before any
 * edit is computed.
 */
export function assertHashMatch(raw: string, prevHash: string, path: string): void {
  const actual = contentHash(raw);
  if (actual !== prevHash) {
    throw new Error(
      JSON.stringify({
        error: 'hash_conflict',
        path,
        expected: prevHash,
        actual,
        hint: 'Note changed on disk since it was read. Re-read it and retry with the new contentHash.',
      }),
    );
  }
}

/**
 * The hash_conflict error for a write whose re-check before the rename found
 * the note changed (`WriteConflictError`, SHA-670). A null hash means no file.
 */
export function writeConflict(
  path: string,
  expectedHash: string | null,
  actualHash: string | null,
): Error {
  return new Error(
    JSON.stringify({
      error: 'hash_conflict',
      stage: 'write',
      path,
      expected: expectedHash,
      actual: actualHash,
      hint: 'The note changed on disk while this write was in progress, and nothing was written. Re-read it and retry.',
    }),
  );
}

/** A multi-file write that stopped after `written` had already changed on disk. */
export class PartialWriteError extends Error {
  constructor(
    readonly written: string[],
    /** Its journal row; undefined with the journal off. */
    readonly seq: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'PartialWriteError';
  }
}

/**
 * The hash_conflict error for a multi-file write that stopped because `paths`
 * changed on disk (SHA-673). With nothing written it lists only those. Once
 * some files landed it also says which did and which didn't, and how to undo
 * them, when the journal row is `undoable`.
 */
export function filesConflict(
  paths: string[],
  written: string[],
  notWritten: string[],
  seq?: number,
  undoable = false,
): Error {
  const base = { error: 'hash_conflict', stage: 'write', paths };
  if (written.length === 0) {
    return new Error(
      JSON.stringify({
        ...base,
        hint: 'These notes changed on disk while this write was in progress, and nothing was written. Re-read them, wait a moment for the index to catch up, and retry.',
      }),
    );
  }
  const undo = !undoable ? '' : ` undo_write({ seq: ${seq} }) reverts the written ones.`;
  return new PartialWriteError(
    written,
    seq,
    JSON.stringify({
      ...base,
      written,
      notWritten,
      hint: `A note changed on disk partway through, so this write stopped. Notes in notWritten still have their old links.${undo}`,
    }),
  );
}
