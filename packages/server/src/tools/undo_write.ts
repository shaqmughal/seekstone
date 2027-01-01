import { lstat, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWrite } from '../atomic-write.js';
import { contentHash } from '../content-hash.js';
import type { ServerContext } from '../context.js';
import { addNoteBacklinks, removeNoteBacklinks, restoreInboundRefs } from '../index/backlinks.js';
import { buildDoc, removeDoc, upsertDoc } from '../index/doc.js';
import { isVoid, type JournalEntry } from '../journal.js';
import { assertWritable, canWrite, isWritable, reservedOnDisk } from '../policy.js';
import { hasDotSegment } from '../symlinks.js';
import { isVisible, keyOnDisk, resolveVaultPath, vaultRelative } from '../vault-path.js';
import { planSessionUndo, respellings, spellingKey, type UndoPlan } from './undo-plan.js';

export const UndoWriteInput = z.object({
  seq: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Journal entry to revert (from list_writes). Defaults to the most recent undoable write.',
    ),
  force: z
    .boolean()
    .default(false)
    .describe(
      'Restore even if a file changed after the journaled write. The clobbered state is journaled first, so nothing is lost. Defaults to false — conflicts are refused.',
    ),
  // The ticket's union of 'current', 'last' and an 8-hex id, as one string
  // pattern so the served schema stays a plain string (tool-schema-sync).
  session: z
    .string()
    .regex(/^(current|last|[0-9a-f]{8})$/)
    .optional()
    .describe(
      'Preview only for now (needs dryRun: true): revert every write from one server session: current, last (the previous one), or an id from list_writes.',
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe('Report what would be restored and what conflicts, without writing.'),
});
export type UndoWriteInput = z.input<typeof UndoWriteInput>;

/** Only `path` is given for a `.trash/` path under a read scope. */
export interface UndoConflict {
  path: string;
  /** Hash the file had right after the journaled write (null = did not exist). */
  expectedHash?: string | null;
  /** Hash the file has now (null = does not exist). */
  actualHash?: string | null;
  expectedBytes?: number | null;
  actualBytes?: number | null;
}

export interface UndoWriteResult {
  /** The entry that was reverted. */
  seq: number;
  /** The journal entry recording this undo — undo it to redo. */
  undoSeq: number;
  tool: string;
  /** No hash for a `.trash/` path under a read scope. */
  restored: { path: string; restoredHash?: string | null }[];
  /** Conflicts overridden with force: true (their clobbered state is journaled under undoSeq). */
  overrode?: UndoConflict[];
}

/**
 * Revert a journaled write by restoring every touched file's pre-image.
 * The conflict check is all-or-nothing: the current state of every file is
 * checked against the entry's postHash first (CAS against the journal), and
 * any mismatch refuses the whole undo with a structured `undo_conflict`
 * unless `force` is set. The restore is not: it writes the files one at a
 * time, so a failure partway through can leave some restored and others not
 * (WRITE-SAFETY §9).
 * The undo is itself journaled, so undoing the undo redoes the write.
 */
export async function undoWrite(
  ctx: ServerContext,
  rawInput: UndoWriteInput,
): Promise<UndoWriteResult> {
  const input = UndoWriteInput.parse(rawInput);
  // Without this, a caller's session would be ignored and the newest write undone.
  if (input.session !== undefined) {
    throw new Error('undoWrite reverts one write: use undoSession for a session.');
  }
  if (input.dryRun) throw new Error('dryRun previews a session undo: pass session with it.');
  const journal = await openJournal(ctx);

  // Entries that touched a path outside SEEKSTONE_READ_PATHS are invisible:
  // skipped as "latest", and not found by seq (SHA-291 D3).
  const visible = ctx.policy.readGlobs ? (p: string) => isVisible(ctx, p) : undefined;
  let entry: JournalEntry | undefined;
  if (input.seq === undefined) {
    entry = journal.latestUndoable(visible);
    if (!entry) throw new Error('No undoable writes in the journal.');
  } else {
    entry = journal.get(input.seq);
    if (entry && visible && !entry.files.every((f) => visible(f.path))) entry = undefined;
    if (!entry) throw new Error(`Journal entry ${input.seq} not found.`);
    if (isVoid(entry)) throw nothingToUndo(entry.seq);
    if (!journal.isUndoable(entry)) throw evicted(entry.seq);
  }

  // Policy applies to every path the undo will write, before anything moves.
  // These paths come from the journal, not the caller, so `.trash/` is allowed:
  // undoing a restore puts Seekstone's own earlier state back, the same as
  // delete_note's move into `.trash/`. `.seekstone/` stays refused.
  for (const f of entry.files) assertWritable(ctx.policy, f.path, ctx.vaultRoot, '.trash');

  // The journal's own `.trash/` paths may be opened here, though no caller's may.
  const open = (path: string) => resolveVaultPath(ctx, path, '.trash');
  // Under a read scope they may hold a deleted note the scope hides, so results
  // name the path without a hash or size.
  const sealed = (path: string) =>
    ctx.policy.readGlobs !== undefined && reservedOnDisk(ctx.vaultRoot, path) !== undefined;

  // Current state vs. what the journal says the write left behind.
  const current = new Map<string, string | null>();
  const conflicts: UndoConflict[] = [];
  const renamed = new Set<string>();
  for (const f of entry.files) {
    const abs = open(f.path);
    let cur: string | null = null;
    try {
      cur = await readFile(abs, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // A case rename journals one file under two names. Where the filesystem
    // folds case, the old name still opens the file, but it is gone.
    const newName = cur !== null && f.postHash === null && (await renamedAway(ctx, entry, f.path));
    if (newName) {
      cur = null;
      renamed.add(newName);
    }
    current.set(f.path, cur);
    const actualHash = cur === null ? null : contentHash(cur);
    if (actualHash !== f.postHash) {
      if (sealed(f.path)) conflicts.push({ path: f.path });
      else
        conflicts.push({
          path: f.path,
          expectedHash: f.postHash,
          actualHash,
          expectedBytes: f.postHash === null ? null : await postBytes(journal, f.postHash),
          actualBytes: cur === null ? null : Buffer.byteLength(cur, 'utf8'),
        });
    }
  }
  if (conflicts.length > 0 && !input.force) {
    throw new Error(
      JSON.stringify({
        error: 'undo_conflict',
        seq: entry.seq,
        conflicts,
        hint: 'A file changed after this write (by you or another tool). Re-check it, then pass force: true to restore anyway — the current state is journaled first.',
      }),
    );
  }

  // Load every pre-image before touching disk so a missing blob aborts cleanly.
  const preimages = new Map<string, string | null>();
  for (const f of entry.files) {
    try {
      preimages.set(f.path, f.preHash === null ? null : await journal.preimage(f.preHash));
    } catch (err) {
      // Another server process on this vault evicted it since we last looked.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw evicted(entry.seq);
      throw err;
    }
  }

  // Journal the undo (current state → pre-image) — undoing it redoes the write.
  const txn = journal.begin('undo_write', entry.seq);
  for (const f of entry.files) {
    await txn.add(f.path, current.get(f.path) ?? null, preimages.get(f.path) ?? null);
  }
  const undoEntry = await txn.commit();

  // On disk, restores go before removals, so a failure partway never leaves a
  // moved note at neither name. The new name of a case rename is the one
  // exception: it is the old name's directory entry, so it goes first.
  const removals = entry.files.filter((f) => preimages.get(f.path) == null);
  const restores = entry.files.filter((f) => preimages.get(f.path) != null);
  const removedKeys: string[] = [];
  for (const f of removals) removedKeys.push(await indexKey(ctx, open(f.path)));
  const remove = (f: { path: string }) => rm(open(f.path), { force: true });
  for (const f of removals) if (renamed.has(f.path)) await remove(f);
  const restored = new Set<string>();
  for (const f of restores) {
    const abs = open(f.path);
    await mkdir(dirname(abs), { recursive: true });
    await atomicWrite(abs, preimages.get(f.path) as string);
    const id = await fileId(abs);
    if (id !== undefined) restored.add(`${id}\0${await indexKey(ctx, abs)}`);
  }
  for (const f of removals) {
    if (renamed.has(f.path)) continue;
    // An entry journaled before SHA-661 can name one file twice (`./x.md`
    // removed, `x.md` restored). Removing it would delete what was restored.
    // Same file and same key, so a filesystem that reports inode 0 for every
    // file can't make two notes look like one.
    const abs = open(f.path);
    const id = await fileId(abs);
    if (id !== undefined && restored.has(`${id}\0${await indexKey(ctx, abs)}`)) continue;
    await remove(f);
  }

  // In the index, removals go first: a restored note's inbound refs are read
  // once the removed note can no longer claim them.
  for (const key of removedKeys) removeDoc(ctx, key);
  for (const f of restores) {
    const pre = preimages.get(f.path) as string;
    // A note put back into .trash/ stays out of the index, as the walker
    // and watcher leave it out.
    if (f.path.endsWith('.md') && reservedOnDisk(ctx.vaultRoot, f.path) === undefined) {
      const key = await indexKey(ctx, open(f.path));
      // A note back under a key the index doesn't hold or park (the old name
      // of a move) takes its inbound refs from the linking notes' text.
      const relink = !ctx.notes.has(key) && ctx.parkedPaths?.has(key) !== true;
      removeNoteBacklinks(ctx, key);
      if (upsertDoc(ctx, buildDoc(key, pre))) {
        if (relink) restoreInboundRefs(ctx.backlinks, ctx.notes, key);
        addNoteBacklinks(ctx, key, pre);
      }
    }
  }

  const result: UndoWriteResult = {
    seq: entry.seq,
    undoSeq: undoEntry.seq,
    tool: entry.tool,
    restored: entry.files.map((f) => {
      if (sealed(f.path)) return { path: f.path };
      const pre = preimages.get(f.path) ?? null;
      return { path: f.path, restoredHash: pre === null ? null : contentHash(pre) };
    }),
  };
  if (conflicts.length > 0) result.overrode = conflicts;
  return result;
}

/**
 * Plan reverting every write of one server session (`current`, `last` or an
 * id). Preview only for now (part B2 applies it): it never writes.
 */
export async function undoSession(
  ctx: ServerContext,
  session: string,
  input: { seq?: number; dryRun: boolean },
): Promise<UndoPlan & { session: string; client: string | null; writes: number }> {
  if (input.seq !== undefined) throw new Error('Pass seq or session, not both.');
  const journal = await openJournal(ctx);
  const all = journal.since(0);
  const visible = (p: string) => !ctx.policy.readGlobs || isVisible(ctx, p);
  // Only rows list_writes shows name or count a session; hidden ones still go to the planner.
  const listed = (e: JournalEntry) => !isVoid(e) && e.files.every((f) => visible(f.path));
  // `last` skips rows from before sessions were recorded (they have none).
  const other = (e: JournalEntry) => e.session !== undefined && e.session !== journal.session;
  const id =
    session === 'current'
      ? journal.session
      : session === 'last'
        ? all.findLast((e) => other(e) && listed(e))?.session
        : session;
  if (id === undefined) throw new Error('No earlier session has writes in the journal.');
  // Void rows stay in: one may carry the session's start mark (no files, so no groups).
  // `./A.md` and `A.md` are one file, so paths are planned in their normal form.
  // One journaled as absolute before the vault moved is outside it now; an error
  // here could name a hidden note, so it is planned as unwritable instead.
  const norm = (p: string) => vaultRelative(ctx.vaultRoot, resolve(ctx.vaultRoot, p));
  const scoped = ctx.policy.readGlobs !== undefined || ctx.policy.writeGlobs !== undefined;
  const inVault = (p: string) => p !== '..' && !p.startsWith('../') && !isAbsolute(p);
  const entries = all
    .filter((e) => e.session === id)
    .map((e) => ({ ...e, files: e.files.map((f) => ({ ...f, path: norm(f.path) })) }));
  if (!entries.some(listed) && id !== journal.session) {
    throw new Error(`Session ${id} not found in the journal (list_writes shows sessions).`);
  }
  if (!input.dryRun) {
    const hint = 'Session undo can only preview for now. Pass dryRun: true.';
    throw new Error(JSON.stringify({ error: 'session_undo_apply_unavailable', hint }));
  }
  // Read in parallel: one after another, 50 paths cost 50 thread-pool trips.
  const paths = new Set(entries.flatMap((e) => e.files.map((f) => f.path)).filter(visible));
  const current = new Map<string, string | null>();
  const blocked = new Set<string>();
  await Promise.all(
    [...paths].map(async (p) => {
      try {
        current.set(p, contentHash(await readFile(resolveVaultPath(ctx, p, '.trash'), 'utf8')));
      } catch (err) {
        // ENOTDIR: a folder on the way is a file now, so the note is gone too.
        const { code } = err as NodeJS.ErrnoException;
        const gone = code === 'ENOENT' || code === 'ENOTDIR';
        current.set(p, gone ? null : UNREADABLE);
        if (gone && (await underFile(join(ctx.vaultRoot, p)))) blocked.add(p);
      }
    }),
  );
  const respelled = await respelledPaths(
    ctx,
    new Set(entries.flatMap((e) => e.files.map((f) => f.path))),
    visible,
  );
  const plan = planSessionUndo(entries, {
    currentHash: (p) => current.get(p) ?? null,
    hasPreimage: (h) => journal.hasPreimage(h),
    respelled: (p) => respelled.has(p),
    blocked: (p) => blocked.has(p),
    visible,
    // What undoing the write would check, so the plan never promises a refused restore.
    // An indexed note crosses no link (see resolveVaultPath), so without a scope
    // it skips the disk lookups, which are slow on Windows. A scope needs them:
    // the index may spell a folder as the glob does, not as the disk does.
    writable: (p) =>
      inVault(p) &&
      (!scoped && ctx.notes.has(p) && !hasDotSegment(p)
        ? isWritable(ctx.policy, p)
        : canWrite(ctx.policy, p, ctx.vaultRoot, '.trash')),
  });
  const client = entries.findLast((e) => listed(e) && typeof e.client === 'string')?.client ?? null;
  const writes = entries.filter(listed).length;
  return { session: id, client, writes, ...plan };
}

/** Matches no hash, so a path that can't be read is planned as changed. */
const UNREADABLE = 'unreadable';

/** Whether the nearest thing that exists above a missing path is a file, not a folder. */
async function underFile(abs: string): Promise<boolean> {
  for (let dir = dirname(abs); dir !== dirname(dir); dir = dirname(dir)) {
    try {
      return !(await stat(dir)).isDirectory();
    } catch {
      // Missing too: look one level up.
    }
  }
  return false;
}

/**
 * Paths the session may have written as one file under two spellings (see
 * `respellings`). When one of them is hidden, all count without a look at the
 * disk, or the plan would show whether the hidden file exists.
 */
async function respelledPaths(
  ctx: ServerContext,
  paths: Set<string>,
  visible: (path: string) => boolean,
): Promise<Set<string>> {
  const spellings = new Map<string, string[]>();
  for (const p of paths) {
    const key = spellingKey(p);
    const same = spellings.get(key);
    if (same === undefined) spellings.set(key, [p]);
    else same.push(p);
  }
  const out = new Set<string>();
  for (const same of spellings.values()) {
    if (same.length === 1) continue;
    const ids = same.every(visible)
      ? await Promise.all(same.map((p) => fileId(join(ctx.vaultRoot, p))))
      : same.map(() => undefined);
    for (const p of respellings(same, ids)) out.add(p);
  }
  return out;
}

/** The journal, refreshed with what other server processes wrote; throws when off. */
async function openJournal(ctx: ServerContext): Promise<NonNullable<ServerContext['journal']>> {
  const journal = ctx.journal;
  if (!journal) {
    throw new Error(
      ctx.historyOffReason !== undefined
        ? `${ctx.historyOffReason} Nothing to undo.`
        : 'Write journal is disabled (SEEKSTONE_HISTORY=0); nothing to undo.',
    );
  }
  // Another server process on this vault may have written since we last looked.
  await journal.refresh();
  return journal;
}

/** A file's identity (device and inode), or undefined when nothing is there. */
async function fileId(abs: string): Promise<string | undefined> {
  const st = await lstat(abs, { bigint: true }).catch(() => undefined);
  return st === undefined ? undefined : `${st.dev}:${st.ino}`;
}

/**
 * The index key for a journaled path (`./x.md`, `X.md`). Use the disk's
 * spelling only if the path exists, so a missing `X.md` can't fold onto `x.md`.
 */
async function indexKey(ctx: ServerContext, abs: string): Promise<string> {
  const key = vaultRelative(ctx.vaultRoot, abs);
  if (ctx.notes.has(key)) return key;
  const st = await lstat(abs).catch(() => undefined);
  return st === undefined ? key : keyOnDisk(ctx.vaultRoot, key);
}

/**
 * When `path` is the old name of a case rename in `entry`, the new name: the
 * other file the entry wrote that lands on the same directory entry.
 */
async function renamedAway(
  ctx: ServerContext,
  entry: JournalEntry,
  path: string,
): Promise<string | undefined> {
  const key = await indexKey(ctx, resolveVaultPath(ctx, path, '.trash'));
  for (const g of entry.files) {
    if (g.path === path || g.postHash === null) continue;
    if ((await indexKey(ctx, resolveVaultPath(ctx, g.path, '.trash'))) === key) return g.path;
  }
  return undefined;
}

function evicted(seq: number): Error {
  return new Error(
    JSON.stringify({
      error: 'entry_evicted',
      seq,
      hint: 'Its pre-image was evicted by the retention cap (SEEKSTONE_HISTORY_MAX_SIZE); it can no longer be undone.',
    }),
  );
}

/** Undo by seq on a void row (a write whose journal append failed). */
function nothingToUndo(seq: number): Error {
  return new Error(
    JSON.stringify({
      error: 'nothing_to_undo',
      seq,
      hint: 'That write failed before it changed anything, and its journal row was rolled back. There is nothing to undo.',
    }),
  );
}

/**
 * Byte count of the post-write state, if the journal still holds it (it does
 * whenever a later entry journaled that state as ITS pre-image); otherwise
 * null — the diff summary is best-effort metadata.
 */
async function postBytes(
  journal: NonNullable<ServerContext['journal']>,
  hash: string,
): Promise<number | null> {
  try {
    return Buffer.byteLength(await journal.preimage(hash), 'utf8');
  } catch {
    return null;
  }
}
