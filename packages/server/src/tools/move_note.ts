import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  type AtomicWriteDeps,
  atomicWrite,
  recheck,
  renameWithRetry,
  WriteConflictError,
} from '../atomic-write.js';
import { assertHashMatch, contentHash } from '../content-hash.js';
import type { ServerContext } from '../context.js';
import {
  addNoteBacklinks,
  clearInboundBacklinks,
  removeNoteBacklinks,
} from '../index/backlinks.js';
import { buildDoc, removeDoc, upsertDoc } from '../index/doc.js';
import { buildResolveMaps } from '../index/resolve.js';
import { type PlannedFile, preflight, stopped } from '../multi-write.js';
import { assertWritable, canWrite } from '../policy.js';
import { keyOnDisk, resolveVaultPath, vaultRelative } from '../vault-path.js';
import { hasMarkdownLinkTo, rewriteNoteLinks } from './rewrite_links.js';

export const MoveNoteInput = z.object({
  from: z.string().describe('Vault-relative path of the note to move.'),
  to: z.string().describe('Vault-relative destination path.'),
  overwrite: z
    .boolean()
    .default(false)
    .describe('Overwrite the destination if it exists. Defaults to false.'),
  rewriteLinks: z
    .boolean()
    .default(true)
    .describe(
      'Rewrite wikilinks and markdown links in other notes that point at the moved note, so nothing breaks. Defaults to true; pass false to move the file only.',
    ),
  prevHash: z
    .string()
    .optional()
    .describe(
      'Optional compare-and-swap guard on the source note: the contentHash from a prior read. Fails with hash_conflict on mismatch.',
    ),
});
export type MoveNoteInput = z.input<typeof MoveNoteInput>;

export interface MoveNoteResult {
  from: string;
  to: string;
  /** Referencing notes whose content was rewritten. */
  notesRewritten: number;
  /** Individual links rewritten across those notes. */
  linksRewritten: number;
  /** Referencing notes left untouched because SEEKSTONE_WRITE_PATHS excludes them. */
  skipped?: string[];
  /** sha-256 (hex) of the note at its new path — a move never changes content, so this is usable as prevHash for a chained edit at `to`. */
  contentHash: string;
}

/**
 * Move a note and rewrite the links that point at it. Every file is compared
 * with what the move is based on before any file changes, and again right
 * before its own rename (SHA-673), so an outside save is kept and reported as
 * `hash_conflict`. `deps` are `atomicWrite`'s test seams, used for the note's
 * own rename too; production callers pass nothing.
 */
export async function moveNote(
  ctx: ServerContext,
  rawInput: MoveNoteInput,
  deps?: AtomicWriteDeps,
): Promise<MoveNoteResult> {
  // Parse here (not only in dispatch) so defaults like rewriteLinks apply to
  // direct callers too — same pattern as periodic_note.
  const input = MoveNoteInput.parse(rawInput);
  // A source in .trash/ is a restore of a deleted note, so it is allowed unless
  // a read scope is set: the note may come from a folder the scope hides. The
  // destination may not be in .trash/ and neither end may be in .seekstone/.
  const restore = ctx.policy.readGlobs === undefined ? '.trash' : undefined;
  assertWritable(ctx.policy, input.from, ctx.vaultRoot, restore);
  assertWritable(ctx.policy, input.to, ctx.vaultRoot);
  const absFrom = resolveVaultPath(ctx, input.from);
  const absTo = resolveVaultPath(ctx, input.to);

  // Read the source bytes up front: they are the CAS identity, the result
  // hash (a rename never changes content), and the truth the index entry at
  // the new path is rebuilt from (more reliable than a possibly-lagging
  // ctx.notes cache).
  let raw: string;
  try {
    raw = await readFile(absFrom, 'utf8');
  } catch {
    throw new Error(`Note not found: ${input.from}`);
  }
  if (input.prevHash !== undefined) assertHashMatch(raw, input.prevHash, input.from);

  // Pre-image of the destination (only ever non-null with overwrite: true).
  let existingAtTo: string | null = null;
  try {
    existingAtTo = await readFile(absTo, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existingAtTo !== null && !input.overwrite) {
    throw new Error(`Destination already exists: ${input.to}. Pass overwrite: true to replace it.`);
  }

  // Vault keys for both ends, resolved once and used for the index, the link
  // text, the journal and the result. `./dst.md` becomes `dst.md`, and a
  // respelled name that the filesystem folds onto an existing entry becomes
  // that entry's name. Names are matched by directory entry, never by inode,
  // so a hard link stays a note of its own. An exact indexed key costs nothing.
  const fromKey = await entryKey(ctx, absFrom, restore);
  const givenKey = vaultRelative(ctx.vaultRoot, absTo);
  let toKey = givenKey;
  // The existing entry `to` overwrites, if any.
  let replacedKey: string | undefined;
  // True when `to` is another spelling of the source: one file, not two.
  let sameFile = false;
  if (existingAtTo !== null) {
    replacedKey = await entryKey(ctx, absTo);
    if (replacedKey === fromKey) {
      // `to` names the source itself. The same spelling moves nothing; a
      // different one is a rename of one file (a case change), journaled as
      // a plain move so undo renames it back.
      if (givenKey === fromKey) return unmoved(fromKey, raw);
      replacedKey = undefined;
      existingAtTo = null;
      sameFile = true;
      // One file means one folder: the rename changes only the file name, so
      // the folder keeps its spelling on disk (`sub/a.md` -> `SUB/A.md` lands
      // at `sub/A.md`). Vault keys always use `/`.
      const slash = fromKey.lastIndexOf('/');
      const name = givenKey.slice(givenKey.lastIndexOf('/') + 1);
      toKey = slash === -1 ? name : `${fromKey.slice(0, slash + 1)}${name}`;
      // Only the folder was respelled: the name on disk doesn't change.
      if (toKey === fromKey) return unmoved(fromKey, raw);
      // The combined key is the name written, so the policy checks it too.
      assertWritable(ctx.policy, toKey, ctx.vaultRoot);
    } else {
      toKey = replacedKey;
    }
  }

  // Snapshot pre-move state: link resolution before/after the move differs,
  // and the rewriter needs both views to rewrite only what breaks.
  const preNotes = new Map(ctx.notes);

  // Candidate referencing notes: wikilink sources from the backlink index,
  // plus a scan for markdown links (which the backlink index doesn't cover).
  // The moved note's own outgoing links are untouched by design — wikilinks
  // are path-independent, and rewriting its relative markdown links is a
  // separate concern from "don't orphan the note in the graph".
  const linkers = [...(ctx.backlinks.get(fromKey) ?? [])];
  const candidates = new Set<string>();
  if (input.rewriteLinks) {
    for (const ref of linkers) candidates.add(ref.path);
    for (const [path, doc] of preNotes) {
      if (path === fromKey || candidates.has(path)) continue;
      if (hasMarkdownLinkTo(doc.raw, path, fromKey)) candidates.add(path);
    }
    candidates.delete(fromKey);
    // With overwrite, the old destination is discarded. Rewriting its links
    // would write its stale bytes back over the moved note.
    candidates.delete(toKey);
  }

  // Compute every link rewrite against the post-move resolution view BEFORE
  // touching disk, so the whole operation can be journaled under one seq
  // (undo restores all touched files or none) before the first byte changes.
  const postNotes = new Map(preNotes);
  postNotes.delete(fromKey);
  postNotes.set(toKey, buildDoc(toKey, raw));

  const rewrites: { path: string; pre: string; content: string; count: number }[] = [];
  const skipped: string[] = [];
  for (const path of [...candidates].sort()) {
    const doc = preNotes.get(path);
    if (doc === undefined) continue;
    if (!canWrite(ctx.policy, path, ctx.vaultRoot)) {
      // Not writable (out of write scope, or through a symlink): leave the
      // note untouched but report it, so the caller knows which references
      // were NOT updated.
      skipped.push(path);
      continue;
    }
    const { content, count } = rewriteNoteLinks(doc.raw, path, fromKey, toKey, preNotes, postNotes);
    rewrites.push({ path, pre: doc.raw, content, count });
  }

  let seq: number | undefined;
  if (ctx.journal) {
    const txn = ctx.journal.begin('move_note');
    await txn.add(fromKey, raw, null);
    await txn.add(toKey, existingAtTo, raw);
    for (const r of rewrites) if (r.count > 0) await txn.add(r.path, r.pre, r.content);
    seq = (await txn.commit()).seq;
  }

  // Rename onto the replaced entry's own name: NTFS would take `to`'s spelling.
  const dest = toKey === givenKey ? absTo : join(ctx.vaultRoot, toKey);
  const ends: PlannedFile[] = [{ key: fromKey, abs: absFrom, expect: raw }];
  if (!sameFile) ends.push({ key: toKey, abs: dest, expect: existingAtTo });
  const linked = rewrites.filter((r) => r.count > 0);
  await preflight(
    ctx,
    seq,
    [
      ...ends,
      ...linked.map((r) => ({ key: r.path, abs: join(ctx.vaultRoot, r.path), expect: r.pre })),
    ],
    deps?.renameRetry,
  );

  const newDirs = missingDirs(dirname(absTo));
  await mkdir(dirname(absTo), { recursive: true }).catch(async (err) => {
    // Nothing has moved, so the journal must not list a move.
    if (seq !== undefined) await ctx.journal?.voidEntry(seq);
    throw err;
  });
  await deps?.beforeRename?.();
  let checking = fromKey;
  try {
    await renameWithRetry(absFrom, dest, {
      ...deps?.renameRetry,
      renameFn: deps?.renameFn,
      check: () => {
        for (const { key, abs, expect } of ends) {
          checking = key;
          recheck(abs, expect);
        }
      },
    });
  } catch (err) {
    if (!(err instanceof WriteConflictError)) throw err;
    await removeEmptyDirs(newDirs);
    throw await stopped(ctx, seq, [checking], [], []);
  }
  const written = [fromKey, toKey];

  // Drop the old entry. removeDoc clears the moved note's own outgoing refs
  // first, while that entry is still readable. Inbound refs stay under the
  // old key until the linkers are re-registered below, so they aren't parked.
  removeDoc(ctx, fromKey, { parkInbound: false });
  const relink = [...linkers, ...((replacedKey && ctx.backlinks.get(replacedKey)) || [])];
  if (replacedKey !== undefined) removeDoc(ctx, replacedKey, { parkInbound: false });
  if (upsertDoc(ctx, buildDoc(toKey, raw))) addNoteBacklinks(ctx, toKey, raw);

  // One resolution snapshot for both loops below: they change note content
  // but never which paths exist or their aliases.
  const maps = rewrites.length + relink.length > 0 ? buildResolveMaps(ctx.notes) : undefined;

  let notesRewritten = 0;
  let linksRewritten = 0;

  // The linker that changed since the pre-flight. Nothing is written after it,
  // but the loop goes on: the note has moved, so every linker's backlinks
  // still need the new resolution.
  let conflict: string | undefined;

  for (const { path, pre, content, count } of rewrites) {
    let landed = false;
    if (count > 0 && conflict === undefined) {
      try {
        await atomicWrite(join(ctx.vaultRoot, path), content, { ...deps, expect: pre });
        landed = true;
        written.push(path);
      } catch (err) {
        if (!(err instanceof WriteConflictError)) throw err;
        conflict = path;
      }
    }
    const doc = ctx.notes.get(path);
    if (doc === undefined && !landed) continue;
    // Re-register this note's backlinks against post-move resolution even
    // when nothing was rewritten (basename links now resolve to the new
    // path); remove reads the old raw, so call it before updating the entry.
    removeNoteBacklinks(ctx, path, maps);
    if (landed) {
      const admitted = upsertDoc(ctx, buildDoc(path, content));
      notesRewritten++;
      linksRewritten += count;
      if (admitted) addNoteBacklinks(ctx, path, content, maps);
    } else if (doc !== undefined) {
      addNoteBacklinks(ctx, path, doc.raw, maps);
    }
  }

  // Notes that linked to the old path but weren't rewritten (rewriteLinks:
  // false, or outside the write scope) may still resolve to the new path, by
  // basename for example. So may the replaced note's linkers. Re-register them
  // before dropping the old key.
  const rewritten = new Set(rewrites.map((r) => r.path));
  for (const ref of relink) {
    const doc = ctx.notes.get(ref.path);
    if (doc === undefined || rewritten.has(ref.path)) continue;
    rewritten.add(ref.path);
    removeNoteBacklinks(ctx, ref.path, maps);
    addNoteBacklinks(ctx, ref.path, doc.raw, maps);
  }

  // Nothing resolves to the old path anymore — drop the stale key.
  clearInboundBacklinks(ctx, fromKey);

  if (conflict !== undefined) {
    const notWritten = linked.map((r) => r.path).filter((p) => !written.includes(p));
    throw await stopped(ctx, seq, [conflict], written, notWritten);
  }

  const result: MoveNoteResult = {
    from: fromKey,
    to: toKey,
    notesRewritten,
    linksRewritten,
    contentHash: contentHash(raw),
  };
  if (skipped.length > 0) result.skipped = skipped;
  return result;
}

/**
 * The vault key of an existing file: the exact key when it is indexed (no
 * syscalls), otherwise the directory entry the path lands on.
 */
async function entryKey(ctx: ServerContext, abs: string, allow?: '.trash'): Promise<string> {
  const key = vaultRelative(ctx.vaultRoot, abs);
  const found = ctx.notes.has(key) ? key : await keyOnDisk(ctx.vaultRoot, key);
  if (found === key) return key;
  // foldPath may fold differently from the filesystem: the folded name must be
  // writable and the file the path opened, or the journal would be wrong.
  assertWritable(ctx.policy, found, ctx.vaultRoot, allow);
  const a = await lstat(abs, { bigint: true });
  const b = await lstat(join(ctx.vaultRoot, found), { bigint: true });
  if (a.ino !== b.ino || a.dev !== b.dev)
    throw new Error(`${key} and ${found} are different files`);
  return found;
}

/**
 * The folders `mkdir` will have to make for `dir`, deepest first. Not read from
 * `mkdir`'s result: comparing that path with ours left the folders on Windows.
 */
function missingDirs(dir: string): string[] {
  const missing: string[] = [];
  for (let d = dir; !existsSync(d) && dirname(d) !== d; d = dirname(d)) missing.push(d);
  return missing;
}

/**
 * Remove the folders a stopped move made, deepest first. `rmdir` keeps any
 * that has content. Another move that is about to use one fails and writes
 * nothing.
 */
async function removeEmptyDirs(dirs: string[]): Promise<void> {
  try {
    for (const d of dirs) await rmdir(d);
  } catch {
    // Something was saved there meanwhile, or it is already gone.
  }
}

/** A move onto the note's own name: nothing changes on disk or in the index. */
function unmoved(key: string, raw: string): MoveNoteResult {
  return {
    from: key,
    to: key,
    notesRewritten: 0,
    linksRewritten: 0,
    contentHash: contentHash(raw),
  };
}
