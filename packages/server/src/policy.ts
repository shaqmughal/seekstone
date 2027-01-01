import { posix, relative, resolve, sep } from 'node:path';
import type { WalkOptions } from '@seekstone/core/walk';
import picomatch from 'picomatch';
import { envFlag } from './env.js';
import { diskSpelling, foldedForms, foldSpelling } from './spelling.js';
import { crossesLink, symlinkWriteError } from './symlinks.js';

/**
 * Path policy: read-only mode plus read- and write-path scoping, parsed once
 * at boot. Three env vars:
 *
 *   SEEKSTONE_READ_ONLY=1         — write tools are unregistered from
 *                                   tools/list AND rejected at dispatch.
 *   SEEKSTONE_READ_PATHS=<glob,>  — comma-separated vault-relative globs;
 *                                   files outside them are invisible: never
 *                                   indexed or watched, and a direct read
 *                                   fails the same way a missing file does.
 *   SEEKSTONE_WRITE_PATHS=<glob,> — comma-separated vault-relative globs;
 *                                   writes are permitted only under matching
 *                                   paths (e.g. "journal/**,inbox/*.md").
 *
 * A path is writable only if it is also readable (SHA-291, decision D1), so
 * the write scope is the intersection of both glob sets; unset write paths
 * mean "everything readable". Read-only wins over both. Unset read paths =
 * the whole vault.
 *
 * Read scope is enforced in two places: the index build and watcher (excluded
 * files never enter the index) and `resolveVaultPath` (every tool that reads
 * a file by path goes through it). Write scope is enforced at dispatch and in
 * every write handler via `assertWritable`.
 */
export interface WritePolicy {
  readOnly: boolean;
  /** Vault-relative glob allowlist; undefined = all paths writable. */
  writeGlobs?: string[];
  /** Vault-relative glob allowlist; undefined = whole vault readable. */
  readGlobs?: string[];
}

/** Default policy for contexts built without env config (tests, benches). */
export const PERMISSIVE_POLICY: WritePolicy = { readOnly: false };

/**
 * Split a comma-separated glob list, keeping commas inside `{a,b}` brace
 * sets: "Encyclopedia/{A,B}/**,inbox/*.md" is two globs, not three.
 */
export function splitGlobs(raw: string | undefined): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of raw ?? '') {
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((g) => g.trim()).filter((g) => g.length > 0);
}

export function parseWritePolicy(env: Record<string, string | undefined>): WritePolicy {
  // Fail closed (SHA-635): blank means off, but a value we don't recognize
  // turns read-only on, since whoever set it most likely meant read-only.
  const rawReadOnly = env.SEEKSTONE_READ_ONLY ?? '';
  const policy: WritePolicy = {
    readOnly: rawReadOnly.trim() === '' ? false : envFlag(rawReadOnly, true),
  };
  const writeGlobs = splitGlobs(env.SEEKSTONE_WRITE_PATHS);
  if (writeGlobs.length > 0) policy.writeGlobs = writeGlobs;
  const readGlobs = splitGlobs(env.SEEKSTONE_READ_PATHS);
  if (readGlobs.length > 0) policy.readGlobs = readGlobs;
  return policy;
}

/** Paths `normalizeRel` would change. Most don't need it, and it is slower than the match. */
const UNNORMALIZED = /\\|^$|(?:^|\/)(?:\/|\.\.?(?:\/|$))/;

/** Normalize a vault-relative path for glob matching (Windows separators, `./`, `a/../`). */
function normalizeRel(relPath: string): string {
  return UNNORMALIZED.test(relPath) ? posix.normalize(relPath.replaceAll('\\', '/')) : relPath;
}

/** An absolute path can't be compared with vault-relative globs. */
const ABSOLUTE = /^(?:[\\/]|[A-Za-z]:[\\/])/;

/**
 * Split a glob list into include and exclude patterns. A leading `!` makes a
 * glob an exclusion, so "**,!Journal/**" means "everything except Journal".
 * With only exclusions, the include set is everything. (picomatch alone would
 * OR the patterns, letting `notes/**` re-admit what `!notes/private/**`
 * removed; fast-glob, which walks the vault, treats `!` as an exclusion, and
 * both layers must agree.)
 */
export function splitGlobSet(globs: string[]): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const g of globs) {
    if (g.startsWith('!')) {
      const rest = g.slice(1).trim();
      if (rest.length > 0) exclude.push(rest);
    } else {
      include.push(g);
    }
  }
  return { include: include.length > 0 ? include : ['**'], exclude };
}

/**
 * Compiled matchers, keyed by the glob array so each set compiles once per
 * process. Keying by the array (not the policy object) keeps policies plain,
 * comparable data while still paying picomatch's compile cost only once.
 */
type Matcher = (p: string, onDisk?: boolean) => boolean;
const matchers = new WeakMap<string[], Matcher>();

const compile = (glob: string | string[], nocase = false) =>
  // dot:true so notes under dot-folders still match `**` patterns.
  picomatch(glob, { dot: true, nocase });

/**
 * `glob` as patterns for folded paths, to match in any case. Folding a
 * character class would change what it means (`\W`, `[[:upper:]]`) or break it
 * (`[Z-_]`), so the first pattern only composes it (NFC). When the glob has a
 * letter in a class that case alone doesn't reach (`ſ` and `s`), a second
 * pattern adds its folded form. That one can misread a folder named `[École]`,
 * so callers go by the stricter answer of the two.
 */
function foldedGlobs(glob: string): string[] {
  const parts = glob.split(/(\\[DWSB]|(?<!\\)\[\^?\]?(?:\\.|\[:\w+:\]|[^\]\\])*\])/);
  const fold = (cls: (part: string) => string) =>
    parts.map((part, i) => (i % 2 === 1 ? cls(part) : foldSpelling(part))).join('');
  const composed = fold((part) => part.normalize('NFC'));
  const widened = fold((part) => widenClass(part.normalize('NFC')));
  return widened === composed ? [composed] : [composed, widened];
}

/** Add the folded form of each letter, beside any range it is part of. */
function widenClass(cls: string): string {
  // A negated class already matches more without them.
  if (/^(?:\\|\[\^)/.test(cls)) return cls;
  return cls.replace(/(-)?([\u0080-\u{10ffff}])(?=(-)?)/gu, (m, before, char, after) => {
    const folded = foldSpelling(char);
    if (folded === char || [...folded].length !== 1) return m;
    return after && !before ? folded + char : m + folded;
  });
}

/** Glob syntax that matches what something is not: `!(a)`, `[^a]`, `(?!a)`, `(?<!a)`. */
const NEGATION = /!\(|\[\^|\(\?<?!/;

/**
 * One allow glob. It matches the path as written. A negation must hold for the
 * folded spellings too, or `Notes/!(Secret)/**` would let `Notes/secret/` in.
 *
 * `onDisk` paths carry the disk's spelling of a path that already matched as
 * typed. The folders the glob spells out may differ there in case or Unicode
 * form (`journal/**` for a folder stored as `Journal`), so they are read as the
 * glob writes them. Wildcards stay exact: `sec*` doesn't reach `Secret`.
 */
function includeMatcher(glob: string): Matcher {
  const exact = compile(glob);
  const folded = NEGATION.test(glob) ? foldedGlobs(glob).map((g) => compile(g, true)) : [];
  const base = picomatch.scan(glob).base.split('/').filter(Boolean);
  const foldedBase = foldSpelling(base.join('/'));
  return (path, onDisk = false) => {
    let p = path;
    if (onDisk && base.length > 0) {
      const names = path.split('/');
      if (foldSpelling(names.slice(0, base.length).join('/')) === foldedBase) {
        p = [...base, ...names.slice(base.length)].join('/');
      }
    }
    return (
      exact(p) &&
      (folded.length === 0 || foldedForms(p).every((f) => folded.every((match) => match(f))))
    );
  };
}

/**
 * macOS and Windows open `Secret/x.md` for `secret/x.md` too, so an exclusion
 * also matches the folded spellings of a path.
 */
function matcherFor(globs: string[]): Matcher {
  let m = matchers.get(globs);
  if (m === undefined) {
    const { include, exclude } = splitGlobSet(globs);
    const includes = include.map(includeMatcher);
    const excluded = compile(exclude);
    const excludedFolded = compile(exclude.flatMap(foldedGlobs), true);
    m = (p, onDisk) =>
      includes.some((inc) => inc(p, onDisk)) &&
      (exclude.length === 0 || !(excluded(p) || foldedForms(p).some((f) => excludedFolded(f))));
    matchers.set(globs, m);
  }
  return m;
}

function inScope(globs: string[], relPath: string, onDisk = false): boolean {
  return !ABSOLUTE.test(relPath) && matcherFor(globs)(normalizeRel(relPath), onDisk);
}

/**
 * True when `relPath` is inside the read scope (always true when unscoped).
 * Pass `onDisk` for the disk's spelling of a path whose typed spelling passed.
 */
export function isReadable(policy: WritePolicy, relPath: string, onDisk = false): boolean {
  if (!policy.readGlobs) return true;
  return inScope(policy.readGlobs, relPath, onDisk);
}

export function isWritable(policy: WritePolicy, relPath: string): boolean {
  if (policy.readOnly) return false;
  if (!isReadable(policy, relPath)) return false;
  if (!policy.writeGlobs) return true;
  return inScope(policy.writeGlobs, relPath);
}

/**
 * Top-level folders no write tool may touch: the write journal lives in
 * `.seekstone/history/` and `delete_note` moves notes into `.trash/`. Letting
 * an agent write there would let it overwrite or delete its own undo history.
 */
const RESERVED_FOLDERS = ['.seekstone', '.trash'] as const;
export type ReservedFolder = (typeof RESERVED_FOLDERS)[number];

/**
 * The reserved folder `inputPath` falls inside, or undefined. The path is
 * normalized the way `containVaultPath` resolves it, so `notes/../.trash/x`
 * counts. With `vaultRoot`, absolute paths inside the vault are caught too.
 * The comparison folds the spelling (`foldSpelling`) and drops trailing dots
 * and spaces, as Windows does, because Windows and default macOS file systems
 * would put `.Trash./x` in the same folder as `.trash/x`. The check is on the
 * path as written. `assertWritable` refuses any path that crosses a symlink,
 * so a link can't lead a write into a reserved folder either (SHA-575).
 */
export function reservedFolder(inputPath: string, vaultRoot?: string): ReservedFolder | undefined {
  // Every write goes through here. Normalizing can only drop segments, never
  // create a name, so a path that doesn't mention either folder can't be in
  // one; skipping the path work keeps the common case at a string scan.
  const lower = foldSpelling(inputPath);
  if (!lower.includes('.seekstone') && !lower.includes('.trash')) return undefined;
  const rel =
    vaultRoot === undefined
      ? posix.normalize(inputPath.replaceAll('\\', '/'))
      : relative(vaultRoot, resolve(vaultRoot, inputPath));
  // Drop an NTFS stream suffix too: on Windows `.trash::$INDEX_ALLOCATION`
  // names the `.trash` directory itself.
  const first = foldSpelling(rel.split(/[\\/]/, 1)[0] ?? '')
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '');
  return RESERVED_FOLDERS.find((f) => f === first);
}

/**
 * `reservedFolder` for a journaled path, which may use a Windows short name
 * (`TRASH~1`). Only the disk can expand one.
 */
export function reservedOnDisk(vaultRoot: string, path: string): ReservedFolder | undefined {
  const folder = reservedFolder(path, vaultRoot);
  if (folder !== undefined || !path.includes('~')) return folder;
  const spelling = diskSpelling(vaultRoot, resolve(vaultRoot, path));
  return spelling === undefined ? undefined : reservedFolder(spelling);
}

/**
 * Throw with an actionable message when the policy forbids writing `relPath`.
 * Call from write handlers with the final vault-relative path — after any
 * internal path computation (e.g. periodic-note date resolution) and before
 * the first disk read, so a refused write never reveals whether a file exists.
 * Pass `vaultRoot` so an absolute path into a reserved folder is refused too.
 * `allow` exempts one reserved folder: without a read scope, `move_note` passes
 * `.trash` for its source, because moving a trashed note back out restores it, and
 * `undo_write` passes it for the journal entry's paths, which come from
 * Seekstone's own history rather than the caller.
 *
 * Last, a path that crosses a symlink below the vault root is refused:
 * Seekstone doesn't follow symlinks (SHA-575). For a new file the check stops
 * at the first folder that doesn't exist yet. A path that escapes the vault
 * as written is left to `containVaultPath`'s error. The scopes and reserved
 * folders are then checked again on the disk's own spelling of the path, for
 * respellings the text alone doesn't show, such as a Windows short name.
 */
export function assertWritable(
  policy: WritePolicy,
  relPath: string,
  vaultRoot: string,
  allow?: ReservedFolder,
): void {
  if (policy.readOnly) {
    throw new Error('Server is read-only (SEEKSTONE_READ_ONLY=1); write tools are disabled.');
  }
  const scoped = policy.readGlobs !== undefined || policy.writeGlobs !== undefined;
  const abs = resolve(vaultRoot, relPath);
  assertInScope(policy, relPath, scoped ? relative(vaultRoot, abs) : relPath);
  const reserved = reservedFolder(relPath, vaultRoot);
  if (reserved !== undefined && reserved !== allow) throw reservedError(relPath, reserved);
  if (crossesLink(vaultRoot, abs) !== undefined) {
    throw symlinkWriteError(relPath);
  }
  if (!scoped && !relPath.includes('~')) return;
  // Left to containVaultPath's error.
  if (abs !== vaultRoot && !abs.startsWith(vaultRoot.endsWith(sep) ? vaultRoot : vaultRoot + sep))
    return;
  const spelling = diskSpelling(vaultRoot, abs);
  // The disk couldn't say what this path is, so it can't be checked.
  if (spelling === undefined) throw new Error(`Write not permitted: can't check "${relPath}".`);
  assertInScope(policy, relPath, spelling, true);
  const reservedOnDisk = reservedFolder(spelling);
  if (reservedOnDisk !== undefined && reservedOnDisk !== allow) {
    throw reservedError(relPath, reservedOnDisk);
  }
}

function reservedError(relPath: string, folder: ReservedFolder): Error {
  return new Error(
    `Write not permitted: "${relPath}" is inside ${folder}/, which Seekstone reserves for write history and deleted notes.`,
  );
}

/** Refuse `relPath` when `spelling`, one way to write it, is outside a scope. */
function assertInScope(
  policy: WritePolicy,
  relPath: string,
  spelling: string,
  onDisk = false,
): void {
  if (!isReadable(policy, spelling, onDisk)) {
    throw new Error(
      `Write not permitted: "${relPath}" is outside SEEKSTONE_READ_PATHS (${policy.readGlobs?.join(', ')}).`,
    );
  }
  if (policy.writeGlobs && !inScope(policy.writeGlobs, spelling, onDisk)) {
    throw new Error(
      `Write not permitted: "${relPath}" is outside SEEKSTONE_WRITE_PATHS (${policy.writeGlobs?.join(', ')}).`,
    );
  }
}

/**
 * True when `assertWritable` would let `relPath` be written. For paths a tool
 * picks itself (the notes a move or heading rename rewrites), which it skips
 * and reports instead of failing the whole call.
 */
export function canWrite(
  policy: WritePolicy,
  relPath: string,
  vaultRoot: string,
  allow?: ReservedFolder,
): boolean {
  try {
    assertWritable(policy, relPath, vaultRoot, allow);
    return true;
  } catch {
    return false;
  }
}

/**
 * A glob set as walker options. The globs keep the walk out of excluded folders
 * spelled as written; `keep` drops files under any other spelling, so the walk
 * and a direct read agree.
 */
export function scopeWalk(globs: string[]): WalkOptions {
  return {
    ...splitGlobSet(globs),
    keep: (relPath) => inScope(globs, relPath) && reservedFolder(relPath) === undefined,
  };
}

/** The read scope as walker options. Undefined when unscoped (the walker's default). */
export function readScopeWalk(policy: WritePolicy): WalkOptions | undefined {
  return policy.readGlobs ? scopeWalk(policy.readGlobs) : undefined;
}
