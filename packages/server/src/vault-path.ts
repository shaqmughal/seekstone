import { access, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { isReadable, type ReservedFolder, reservedFolder, type WritePolicy } from './policy.js';
import { diskSpelling } from './spelling.js';
import { crossesLink, hasDotSegment, symlinkReadError } from './symlinks.js';

/**
 * Resolve a vault-relative path to an absolute path, guaranteeing the result
 * stays inside the vault. The previous inline `join(...).startsWith(vaultRoot)`
 * checks had no separator boundary, so with a vault at `/home/u/vault` the
 * input `../vault-backup/x.md` resolved to `/home/u/vault-backup/x.md` and
 * passed.
 *
 * `resolve` (not `join`) also normalizes an absolute `input` instead of
 * concatenating it, so absolute-path inputs are contained too.
 *
 * Containment only — no read-scope check. Use it directly only where the
 * caller never reads the file and answers from the index (get_links,
 * get_backlinks), which is scoped at build time. Everything that touches
 * disk goes through `resolveVaultPath`.
 *
 * @throws Error `Path outside vault: <input>` when the resolved path escapes.
 */
export function containVaultPath(vaultRoot: string, inputPath: string): string {
  const abs = resolve(vaultRoot, inputPath);
  if (abs !== vaultRoot && !abs.startsWith(vaultRoot + sep)) {
    throw new Error(`Path outside vault: ${inputPath}`);
  }
  return abs;
}

/**
 * The single containment-and-read-scope guard for every tool handler that
 * reads or writes a vault file by path. On top of `containVaultPath`, a path
 * outside SEEKSTONE_READ_PATHS fails exactly as a missing file would: an
 * ENOENT error with the message `fs.readFile` produces, so a caller can't
 * tell an excluded note from a nonexistent one (SHA-291).
 *
 * A path that crosses a symlink below the vault root is refused (SHA-575):
 * Seekstone doesn't follow symlinks. The read-scope check runs first, so a
 * hidden path still looks missing. A path already in the index skips the
 * link check, because nothing admits a path that crosses a link into the
 * index and the watcher drops entries under a folder that becomes one. Paths
 * with a dot segment don't get that shortcut: the watcher ignores dot folders,
 * so it would never see one swapped for a link.
 *
 * `.seekstone/` holds earlier text of every note, so it always looks missing.
 * `.trash/` holds deleted notes from any folder, so it does under a read scope.
 * `undo_write` passes `allow` for the `.trash/` paths in its own journal.
 *
 * @throws Error `Path outside vault: <input>` when the resolved path escapes.
 * @throws ENOENT-shaped Error when the path is hidden.
 * @throws Error `"<input>" goes through a symlink, ...` when it crosses a link.
 */
export function resolveVaultPath(
  ctx: PathContext,
  inputPath: string,
  allow?: ReservedFolder,
): string {
  const abs = containVaultPath(ctx.vaultRoot, inputPath);
  if (ctx.policy.readGlobs && !isReadable(ctx.policy, vaultRelative(ctx.vaultRoot, abs))) {
    throw notFoundError(abs);
  }
  if (ctx.notes !== undefined) {
    const key = indexKey(ctx.vaultRoot, abs);
    if (ctx.notes.has(key) && !hasDotSegment(key)) return abs;
  }
  const scoped = ctx.policy.readGlobs !== undefined;
  const reserved = (rel: string) => {
    const folder = reservedFolder(rel);
    return folder !== undefined && folder !== allow && (scoped || folder === '.seekstone');
  };
  const rel = indexKey(ctx.vaultRoot, abs);
  if (reserved(rel)) throw notFoundError(abs);
  if (crossesLink(ctx.vaultRoot, abs) !== undefined) throw symlinkReadError(inputPath);
  // `~` may be a Windows short name for a reserved folder.
  if (scoped || rel.includes('~')) {
    // The text passed, but the disk may open a hidden note under this spelling.
    const onDisk = diskSpelling(ctx.vaultRoot, abs);
    if (onDisk === undefined || !isReadable(ctx.policy, onDisk, true) || reserved(onDisk)) {
      throw notFoundError(abs);
    }
  }
  return abs;
}

/**
 * What the path guards need from the server context. `notes` is the index;
 * when given, an indexed note skips the link check (see resolveVaultPath).
 */
export interface PathContext {
  vaultRoot: string;
  policy: WritePolicy;
  notes?: ReadonlyMap<string, unknown>;
}

/**
 * True when `inputPath` exists and `resolveVaultPath` would let a tool open
 * it. A path the read scope hides, or one that crosses a symlink, reports
 * false, like a missing file.
 */
export async function existsReadable(ctx: PathContext, inputPath: string): Promise<boolean> {
  try {
    await access(resolveVaultPath(ctx, inputPath));
    return true;
  } catch {
    return false;
  }
}

/** The index key for a path already inside the vault, without `relative()`. */
function indexKey(vaultRoot: string, abs: string): string {
  const rel = abs.slice(vaultRoot.length + (vaultRoot.endsWith(sep) ? 0 : 1));
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/**
 * True when a journaled path is inside the read scope. Write tools journal the
 * path as typed, which may be absolute.
 */
export function isVisible(ctx: PathContext, path: string): boolean {
  return isReadable(ctx.policy, vaultRelative(ctx.vaultRoot, resolve(ctx.vaultRoot, path)));
}

/** Forward-slash vault-relative key, the same shape walkVault produces. */
export function vaultRelative(vaultRoot: string, abs: string): string {
  return relative(vaultRoot, abs).split(sep).join('/');
}

/** Mirror the error fs.readFile raises for a missing file (all platforms use this text). */
export function notFoundError(absPath: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `ENOENT: no such file or directory, open '${absPath}'`,
  );
  err.code = 'ENOENT';
  err.syscall = 'open';
  err.path = absPath;
  return err;
}

/** Case- and normalization-folded form of a path, for comparing spellings. */
export const foldPath = (path: string): string => path.normalize('NFC').toLowerCase();

/**
 * `key` as the directories on disk spell it. An exact name wins, then a folded
 * match; otherwise a segment keeps its spelling. Lists each directory: not hot.
 */
export async function keyOnDisk(vaultRoot: string, key: string): Promise<string> {
  const out: string[] = [];
  for (const seg of key.split('/')) {
    const names = await readdir(join(vaultRoot, ...out)).catch(() => [] as string[]);
    out.push(names.includes(seg) ? seg : (names.find((n) => foldPath(n) === foldPath(seg)) ?? seg));
  }
  return out.join('/');
}
