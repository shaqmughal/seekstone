import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type FileHandle, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { contentHash } from './content-hash.js';
import { type DirSyncDeps, syncDir } from './dir-sync.js';

/** Test seams for `atomicWrite`. Production callers pass nothing. */
export interface AtomicWriteDeps {
  openFn?: (path: string, flags: string) => Promise<FileHandle>;
  renameFn?: RenameRetryDeps['renameFn'];
  dirSync?: DirSyncDeps;
  /** Runs after the temp file is closed, before the re-check: an outside edit lands here. */
  beforeRename?: () => Promise<unknown>;
  /** Platform and backoff for the rename retry, so tests can act as Windows. */
  renameRetry?: Pick<RenameRetryDeps, 'platform' | 'sleep'>;
}

export interface AtomicWriteOptions extends AtomicWriteDeps {
  /** What the destination must hold right before the rename: this text, or (null) no file. */
  expect?: string | null;
}

/** The destination changed after it was read, so `atomicWrite` didn't replace it (SHA-670). */
export class WriteConflictError extends Error {
  constructor(
    readonly path: string,
    /** `contentHash` of what is there now; null when there is no file. */
    readonly actualHash: string | null,
  ) {
    super(`write conflict: ${path} changed on disk before it could be replaced`);
    this.name = 'WriteConflictError';
  }
}

/**
 * Crash-safe file write: write a same-directory temp file, fsync it, close
 * it, rename it over the destination, then fsync the folder (the same shape
 * as the journal's `writeDurable`). The file fsync means the new data is on
 * disk before the rename can be, so a crash or power loss leaves the old
 * content or the new content, never an empty or partial note (SHA-561).
 *
 * On Linux the folder fsync (`syncDir`, SHA-652) makes the rename as durable
 * as a plain fsync. If it fails, the write still succeeds, logged at debug,
 * and a power cut may bring the old content back. macOS and Windows don't
 * fsync the folder, so after a power cut the note may hold its old content.
 *
 * Every call gets its own temp file (`tempPathFor`), opened with `wx` so it
 * can only be a file this call created. Cleanup after a failure only ever
 * removes that file, and two writers on one note never touch each other's
 * temp file (SHA-567). They still race on the final rename, and the last one
 * wins. CAS (content-hash.ts) is the conflict-detection layer above this.
 * rename-over-existing works on the full CI OS matrix.
 *
 * With `expect`, the destination is read again right before the rename
 * (SHA-670), so an outside save that landed since the caller read it is
 * kept and `WriteConflictError` is thrown. On Windows the check runs again
 * before each rename retry. The read and the compare are still a window: a
 * save inside it is overwritten.
 */
export async function atomicWrite(
  absPath: string,
  content: string,
  { openFn = open, renameFn, dirSync, beforeRename, renameRetry, expect }: AtomicWriteOptions = {},
): Promise<void> {
  const tmpPath = tempPathFor(absPath);
  // A failed open created nothing, so it has nothing to clean up.
  const fh = await openFn(tmpPath, 'wx').catch((err: NodeJS.ErrnoException) => {
    // The note's folder is gone, so the note is too: a conflict (SHA-673).
    if (typeof expect === 'string' && isMissing(err)) recheck(absPath, expect);
    throw err;
  });
  try {
    try {
      await fh.writeFile(content, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await beforeRename?.();
    // Check before every rename attempt, Windows retries included: the rename
    // is retried because another writer has the note open, so that writer's
    // save can finish while we wait. A read that hits the same lock waits too.
    const check = expect === undefined ? undefined : () => recheck(absPath, expect);
    await renameWithRetry(tmpPath, absPath, { ...renameRetry, renameFn, check });
  } catch (err) {
    // Don't leave the temp file in the vault when the write finally fails.
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  syncDir(dirname(absPath), dirSync);
}

/**
 * Throw `WriteConflictError` unless `absPath` holds exactly `expect` (or,
 * for null, doesn't exist). A match costs a read and a compare, no hash.
 * Sync, as in the journal: an async read costs four thread-pool round trips.
 */
export function recheck(absPath: string, expect: string | null): void {
  let actual: string | null;
  try {
    actual = readFileSync(absPath, 'utf8');
  } catch (err) {
    // A parent that became a file means the note is gone, but it doesn't leave
    // room for a new one: with no file expected, that error stands.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && !(expect !== null && isMissing(err))) throw err;
    actual = null;
  }
  const same =
    actual === null || expect === null
      ? actual === expect
      : actual.length === expect.length && actual === expect;
  if (same) return;
  throw new WriteConflictError(absPath, actual === null ? null : contentHash(actual));
}

/** No file at a path: nothing there, or a parent that is no longer a folder. */
function isMissing(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Longest file name, in bytes, that ext4, APFS and NTFS all accept. */
const MAX_NAME_BYTES = 255;

/**
 * Differs between processes. The random part covers two machines writing to
 * one synced or network vault, where pids can repeat.
 */
const PROCESS_TAG = `${process.pid.toString(36)}${randomBytes(4).toString('hex')}`;
let tempSeq = 0;
const IS_WINDOWS = process.platform === 'win32';

/**
 * A temp path next to `absPath` that no other call, in this process or
 * another, will use: `.<note name>.<process tag><counter>.seekstone-tmp`.
 * It sits in the note's directory so the rename stays atomic. A crash can
 * leave one behind, and the name keeps it out of everything that reads the
 * vault: Obsidian and the watcher skip dot-prefixed names, and the walker
 * classifies the `.seekstone-tmp` extension as a non-note. A long note name is
 * shortened so the whole name fits in 255 bytes.
 */
function tempPathFor(absPath: string): string {
  // String slicing rather than node:path: this runs on every write, and
  // dirname/basename/join cost ~10x more for the same result.
  const cut = Math.max(absPath.lastIndexOf('/'), IS_WINDOWS ? absPath.lastIndexOf('\\') : -1) + 1;
  const suffix = `.${PROCESS_TAG}${(tempSeq++).toString(36)}.seekstone-tmp`;
  const budget = MAX_NAME_BYTES - 1 - suffix.length;
  let name = absPath.slice(cut);
  // A UTF-16 code unit is at most 3 UTF-8 bytes, so short names skip the byte count.
  if (name.length * 3 > budget && Buffer.byteLength(name) > budget) {
    // Drop whole code points so the name stays valid UTF-8.
    const chars = Array.from(name);
    while (Buffer.byteLength(name) > budget) {
      chars.pop();
      name = chars.join('');
    }
  }
  return `${absPath.slice(0, cut)}.${name}${suffix}`;
}

/**
 * Error codes Windows returns while another process (antivirus, a sync
 * client, an indexer, Obsidian) briefly holds the destination open without
 * delete-sharing. They clear on their own within milliseconds (SHA-531).
 */
const TRANSIENT_WINDOWS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Backoff before each retry, in ms; ~1.3 s worst case in total. */
const RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 640];

export interface RenameRetryDeps {
  platform?: NodeJS.Platform;
  renameFn?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Runs right before every rename attempt, the first included. Its error is
   * handled like the rename's: a Windows lock code waits and tries again
   * (no rename without a check that passed), anything else throws.
   */
  check?: () => void;
}

/**
 * `rename`, retried with short backoff on Windows when the destination is
 * transiently locked. Anything else (other platforms, other error codes, or
 * a lock that outlasts the backoff) throws the original error unchanged.
 * The happy path is a single rename with no added work.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  { platform, renameFn = rename, sleep, check }: RenameRetryDeps = {},
): Promise<void> {
  await retryLocked(
    async () => {
      check?.();
      await renameFn(from, to);
    },
    { platform, sleep },
  );
}

/**
 * Run `fn`, again with short backoff while it fails with a Windows lock code.
 * Any other error, platform or a lock that outlasts the backoff throws as is.
 */
export async function retryLocked(
  fn: () => void | Promise<void>,
  {
    platform = process.platform,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: Pick<RenameRetryDeps, 'platform' | 'sleep'> = {},
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fn();
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      const delay = RETRY_DELAYS_MS[attempt];
      if (platform !== 'win32' || !TRANSIENT_WINDOWS_CODES.has(code) || delay === undefined) {
        throw err;
      }
      await sleep(delay);
    }
  }
}
