import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MiniSearch from 'minisearch';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contentHash } from '../content-hash.js';
import type { ServerContext } from '../context.js';
import { buildAttachmentIndex } from '../index/resolve.js';
import type { IndexedNote } from '../index/types.js';
import { HISTORY_DIR, Journal } from '../journal.js';
import { PERMISSIVE_POLICY } from '../policy.js';
import { appendNote } from './append_note.js';
import { listWrites } from './list_writes.js';
import { undoWrite } from './undo_write.js';

function buildCtx(
  vaultRoot: string,
  notes: Array<{
    id: string;
    title: string;
    body: string;
    tags?: string;
    fmKeys?: string;
    fm?: Record<string, unknown> | null;
    raw?: string;
  }>,
): ServerContext {
  const index = new MiniSearch<IndexedNote>({
    idField: 'id',
    fields: ['title', 'body', 'tags', 'fmKeys'],
    storeFields: ['id', 'title', 'tags', 'sizeBytes', 'mtimeMs'],
    searchOptions: { boost: { title: 3, tags: 2, body: 1 }, fuzzy: 0.2, prefix: true },
  });
  const notesMap = new Map<string, IndexedNote>();
  const docs: IndexedNote[] = notes.map((n) => ({
    id: n.id,
    title: n.title,
    body: n.body,
    tags: n.tags ?? '',
    fmKeys: n.fmKeys ?? '',
    fm: n.fm ?? null,
    raw: n.raw ?? n.body,
    tasks: [],
    sizeBytes: Buffer.byteLength(n.raw ?? n.body, 'utf8'),
    mtimeMs: Date.now(),
  }));
  index.addAll(docs);
  for (const doc of docs) notesMap.set(doc.id, doc);
  return {
    vaultRoot,
    index,
    notes: notesMap,
    generation: 0,
    backlinks: new Map(),
    attachments: buildAttachmentIndex([]),
    unresolved: new Map(),
    policy: PERMISSIVE_POLICY,
  };
}

let vaultRoot: string;

const NOTE_WITH_FM = `---
title: Test Note
tags: [work]
---
# Hello

Body line one.
`;

const NOTE_WITHOUT_FM = `# No Frontmatter

Just a body here.
`;

beforeAll(async () => {
  vaultRoot = await mkdtemp(join(tmpdir(), 'seekstone-append-note-'));
  await writeFile(join(vaultRoot, 'with-fm.md'), NOTE_WITH_FM, 'utf8');
  await writeFile(join(vaultRoot, 'without-fm.md'), NOTE_WITHOUT_FM, 'utf8');
});

afterAll(async () => {
  await rm(vaultRoot, { recursive: true, force: true });
});

describe('appendNote', () => {
  it('preserves frontmatter byte-for-byte and appends content after body', async () => {
    await writeFile(join(vaultRoot, 'with-fm.md'), NOTE_WITH_FM, 'utf8');
    const ctx = buildCtx(vaultRoot, [
      {
        id: 'with-fm.md',
        title: 'Test Note',
        body: '# Hello\n\nBody line one.\n',
        raw: NOTE_WITH_FM,
      },
    ]);

    const result = await appendNote(ctx, { path: 'with-fm.md', content: 'Appended line.' });

    const written = await readFile(join(vaultRoot, 'with-fm.md'), 'utf8');

    // Frontmatter block must be byte-identical to original
    const fmEnd = NOTE_WITH_FM.indexOf('---\n', 4) + 4;
    const originalFm = NOTE_WITH_FM.slice(0, fmEnd);
    const writtenFm = written.slice(0, fmEnd);
    expect(writtenFm).toBe(originalFm);

    // Appended content must appear in the file
    expect(written).toContain('Appended line.');

    // bytesWritten matches the actual file content
    expect(result.bytesWritten).toBe(Buffer.byteLength(written, 'utf8'));
    expect(result.path).toBe('with-fm.md');
  });

  it('appends content to note without frontmatter', async () => {
    await writeFile(join(vaultRoot, 'without-fm.md'), NOTE_WITHOUT_FM, 'utf8');
    const ctx = buildCtx(vaultRoot, [
      { id: 'without-fm.md', title: 'No Frontmatter', body: NOTE_WITHOUT_FM, raw: NOTE_WITHOUT_FM },
    ]);

    await appendNote(ctx, { path: 'without-fm.md', content: 'Appended to no-fm note.' });

    const written = await readFile(join(vaultRoot, 'without-fm.md'), 'utf8');
    expect(written).toContain('# No Frontmatter');
    expect(written).toContain('Appended to no-fm note.');
  });

  it('bytesWritten matches Buffer.byteLength of the written file', async () => {
    await writeFile(join(vaultRoot, 'with-fm.md'), NOTE_WITH_FM, 'utf8');
    const ctx = buildCtx(vaultRoot, [
      {
        id: 'with-fm.md',
        title: 'Test Note',
        body: '# Hello\n\nBody line one.\n',
        raw: NOTE_WITH_FM,
      },
    ]);

    const result = await appendNote(ctx, { path: 'with-fm.md', content: 'Size check.' });
    const written = await readFile(join(vaultRoot, 'with-fm.md'), 'utf8');
    expect(result.bytesWritten).toBe(Buffer.byteLength(written, 'utf8'));
  });

  it('updates the in-memory cache (ctx.notes)', async () => {
    await writeFile(join(vaultRoot, 'with-fm.md'), NOTE_WITH_FM, 'utf8');
    const ctx = buildCtx(vaultRoot, [
      {
        id: 'with-fm.md',
        title: 'Test Note',
        body: '# Hello\n\nBody line one.\n',
        raw: NOTE_WITH_FM,
      },
    ]);

    await appendNote(ctx, { path: 'with-fm.md', content: 'Cache update check.' });

    const cached = ctx.notes.get('with-fm.md');
    expect(cached).toBeDefined();
    expect(cached?.body).toContain('Cache update check.');
    expect(cached?.raw).toContain('Cache update check.');
  });

  it('recomputes cached tasks when the append adds a checkbox', async () => {
    await writeFile(join(vaultRoot, 'with-fm.md'), NOTE_WITH_FM, 'utf8');
    const ctx = buildCtx(vaultRoot, [
      {
        id: 'with-fm.md',
        title: 'Test Note',
        body: '# Hello\n\nBody line one.\n',
        raw: NOTE_WITH_FM,
      },
    ]);

    await appendNote(ctx, { path: 'with-fm.md', content: '- [ ] appended task' });

    const cached = ctx.notes.get('with-fm.md');
    expect(cached?.tasks).toHaveLength(1);
    expect(cached?.tasks[0]).toMatchObject({ state: ' ', text: 'appended task' });
  });

  it('throws "Path outside vault" for path traversal', async () => {
    const ctx = buildCtx(vaultRoot, []);
    await expect(appendNote(ctx, { path: '../outside.md', content: 'Bad.' })).rejects.toThrow(
      'Path outside vault',
    );
  });
});

describe('appendNote re-check before the rename (SHA-670)', () => {
  async function journaled() {
    const vault = await mkdtemp(join(tmpdir(), 'seekstone-append-recheck-'));
    const journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1000 });
    const ctx: ServerContext = { ...buildCtx(vault, []), journal };
    const manifest = () => readFile(join(vault, HISTORY_DIR, 'manifest.jsonl'), 'utf8');
    return { vault, ctx, journal, manifest };
  }

  it('keeps an outside edit, fails with hash_conflict and voids its journal row', async () => {
    const { vault, ctx, manifest } = await journaled();
    await writeFile(join(vault, 'other.md'), 'other\n', 'utf8');
    await writeFile(join(vault, 'note.md'), 'one\n', 'utf8');
    await appendNote(ctx, { path: 'other.md', content: 'more' }); // seq 1
    const edited = 'one\nedited outside\n';
    const beforeRename = () => writeFile(join(vault, 'note.md'), edited, 'utf8');
    const err = await appendNote(ctx, { path: 'note.md', content: 'two' }, { beforeRename }).catch(
      (e: Error) => JSON.parse(e.message),
    );
    expect(err).toEqual({
      error: 'hash_conflict',
      stage: 'write',
      path: 'note.md',
      expected: contentHash('one\n'),
      actual: contentHash(edited),
      hint: 'The note changed on disk while this write was in progress, and nothing was written. Re-read it and retry.',
    });
    expect(await readFile(join(vault, 'note.md'), 'utf8')).toBe(edited);

    // Its row (seq 2) is void: not listed, skipped by the default undo, nothing to undo by seq.
    const row2 = JSON.parse((await manifest()).split('\n')[1] ?? '');
    expect(row2).toMatchObject({ seq: 2, tool: 'void', files: [] });
    expect(listWrites(ctx, {})).toMatchObject({ writes: [{ seq: 1 }], total: 1 });
    const undoErr = await undoWrite(ctx, { seq: 2 }).catch((e: Error) => JSON.parse(e.message));
    expect(undoErr).toMatchObject({ error: 'nothing_to_undo', seq: 2 });
    await expect(undoWrite(ctx, {})).resolves.toMatchObject({ seq: 1 });
    expect(await readFile(join(vault, 'note.md'), 'utf8')).toBe(edited);
    await rm(vault, { recursive: true, force: true });
  });

  it('without an outside edit, the result and the journal row are as before', async () => {
    const { vault, ctx, journal, manifest } = await journaled();
    await writeFile(join(vault, 'note.md'), 'one\n', 'utf8');
    const result = await appendNote(ctx, { path: 'note.md', content: 'two' });
    const after = 'one\n\ntwo';
    expect(await readFile(join(vault, 'note.md'), 'utf8')).toBe(after);
    expect(result).toEqual({ path: 'note.md', bytesWritten: 8, contentHash: contentHash(after) });
    const text = await manifest();
    const { ts } = JSON.parse(text);
    const files = [
      { path: 'note.md', preHash: contentHash('one\n'), postHash: contentHash(after) },
    ];
    const row = { seq: 1, ts, tool: 'append_note', files, session: journal.session, client: null };
    expect(text).toBe(`${JSON.stringify({ ...row, sessionStart: true })}\n`);
    await rm(vault, { recursive: true, force: true });
  });
});

describe('appendNote that fails at the byte cap keeps older undo history (SHA-723)', () => {
  // Three 10-byte notes; the cap holds two pre-images.
  async function atCap() {
    const vault = await mkdtemp(join(tmpdir(), 'seekstone-append-cap-'));
    const journal = await Journal.open(vault, { maxBytes: 20, maxEntries: 1000 });
    const ctx: ServerContext = { ...buildCtx(vault, []), journal };
    for (const name of ['a', 'b', 'c']) {
      await writeFile(join(vault, `${name}.md`), `${name.repeat(9)}\n`, 'utf8');
    }
    await appendNote(ctx, { path: 'a.md', content: 'more' }); // seq 1
    await appendNote(ctx, { path: 'b.md', content: 'more' }); // seq 2
    expect(journal.storedBytes).toBe(20);
    return { vault, ctx };
  }
  const undoable = (ctx: ServerContext) =>
    Object.fromEntries(listWrites(ctx, {}).writes.map((w) => [w.seq, w.undoable]));

  it('after a re-check conflict', async () => {
    const { vault, ctx } = await atCap();
    const beforeRename = () => writeFile(join(vault, 'c.md'), 'edited outside\n', 'utf8');
    const err = await appendNote(ctx, { path: 'c.md', content: 'more' }, { beforeRename }).catch(
      (e: Error) => JSON.parse(e.message),
    );
    expect(err).toMatchObject({ error: 'hash_conflict', path: 'c.md' });
    expect(undoable(ctx)).toEqual({ 1: true, 2: true });
    await expect(undoWrite(ctx, { seq: 1 })).resolves.toMatchObject({ seq: 1 });
    expect(await readFile(join(vault, 'a.md'), 'utf8')).toBe(`${'a'.repeat(9)}\n`);
    await rm(vault, { recursive: true, force: true });
  });

  it('after a failed rename', async () => {
    const { vault, ctx } = await atCap();
    const renameFn = () =>
      Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(appendNote(ctx, { path: 'c.md', content: 'more' }, { renameFn })).rejects.toThrow(
      'disk full',
    );
    expect(await readFile(join(vault, 'c.md'), 'utf8')).toBe(`${'c'.repeat(9)}\n`);
    // The row stays (only a conflict voids it), but older entries keep their pre-images.
    expect(undoable(ctx)).toEqual({ 1: true, 2: true, 3: true });
    await expect(undoWrite(ctx, { seq: 1 })).resolves.toMatchObject({ seq: 1 });
    await rm(vault, { recursive: true, force: true });
  });
});
