import { realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches plain ASCII
const ASCII = /^[\x00-\x7f]*$/;
/** Characters HFS+ skips when it compares names. */
const IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * One form for every spelling a disk may treat as the same name: letter case,
 * Unicode form, and wider folds such as `ß` and `SS`. It may join names a disk
 * keeps apart, so never allow a path on it alone. Lower, upper, lower: `ẞ` only reaches `ss` by way of `ß`.
 */
export function foldSpelling(path: string): string {
  if (ASCII.test(path)) return path.toLowerCase();
  return path
    .replace(IGNORED, '')
    .normalize('NFD')
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .normalize('NFC');
}

/**
 * The folded spellings of `path` to test against a folded pattern: as written,
 * and with what Windows drops from each name (trailing dots and spaces, and a
 * `:stream` suffix, which is an ordinary part of a name elsewhere).
 */
export function foldedForms(path: string, windows = process.platform === 'win32'): string[] {
  const folded = foldSpelling(path);
  const base = windows ? folded.replace(/:[^/]*/g, '') : folded;
  const trimmed = base.replace(/[. ]+(?=\/|$)/g, '');
  return trimmed === folded ? [folded] : [folded, trimmed];
}

/**
 * `abs` as a vault-relative path in the disk's own spelling, which also expands
 * Windows short names (`SECRET~1`). Parts that don't exist yet stay as typed.
 * Undefined when the disk can't say or the path leads out of the vault; a
 * caller checking a scope must then refuse.
 */
export function diskSpelling(vaultRoot: string, abs: string): string | undefined {
  const root = realpathOrMissing(vaultRoot);
  if (root === undefined) return undefined;
  let at = abs;
  let real = root === null ? null : realpathOrMissing(at);
  while (root !== null && real === null && at !== vaultRoot && dirname(at) !== at) {
    at = dirname(at);
    real = realpathOrMissing(at);
  }
  if (real === undefined) return undefined;
  // Nothing exists, not even the vault: the typed spelling is all there is.
  const rel = relative(root ?? vaultRoot, real === null ? abs : resolve(real, relative(at, abs)));
  return rel === '..' || rel.startsWith(`..${sep}`) ? undefined : rel.split(sep).join('/');
}

/** The real path, null when it doesn't exist, undefined for any other error. */
function realpathOrMissing(path: string): string | null | undefined {
  try {
    return realpathSync.native(path);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}
