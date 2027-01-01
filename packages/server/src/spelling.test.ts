import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerContext } from './context.js';
import { dispatch, HANDLED_TOOLS, WRITE_TOOLS } from './dispatch.js';
import { buildIndex } from './index/build.js';
import { Journal } from './journal.js';
import type { Logger } from './log.js';
import {
  assertWritable,
  isReadable,
  parseWritePolicy,
  readScopeWalk,
  reservedFolder,
  type WritePolicy,
} from './policy.js';
import { scopeWarnings } from './scope-warnings.js';
import { diskSpelling, foldedForms, foldSpelling } from './spelling.js';
import { resolveVaultPath } from './vault-path.js';

vi.mock('./spelling.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./spelling.js')>();
  return { ...mod, diskSpelling: vi.fn(mod.diskSpelling) };
});

const MARK = 'zzmarkqq';
const quiet = {
  level: 'error',
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
} as Logger;
const read = (globs: string) => parseWritePolicy({ SEEKSTONE_READ_PATHS: globs });
const write = (globs: string) => parseWritePolicy({ SEEKSTONE_WRITE_PATHS: globs });

let vault: string;
const at = (rel: string) => join(vault, rel);

async function put(rel: string, body: string): Promise<void> {
  await mkdir(join(at(rel), '..'), { recursive: true });
  await writeFile(at(rel), body, 'utf8');
}

beforeEach(async () => {
  vault = await realpath(await mkdtemp(join(tmpdir(), 'seekstone-spelling-')));
  await put('Open/a.md', '# A\n');
  await put('Secret/x.md', `# ${MARK} head\nBody ${MARK}\n\n- [ ] ${MARK} task\n`);
});

afterEach(async () => {
  vi.mocked(diskSpelling).mockReset();
  await rm(vault, { recursive: true, force: true });
});

async function ctxFor(policy: WritePolicy): Promise<ServerContext> {
  const ctx: ServerContext = {
    vaultRoot: vault,
    ...(await buildIndex(vault, readScopeWalk(policy))),
    policy,
  };
  ctx.journal = await Journal.open(vault, { maxBytes: 1e9, maxEntries: 1e6 });
  return ctx;
}

/** Calls that would return, or change, the note at `p`. */
const calls = (p: string): Array<[string, Record<string, unknown>]> => [
  ['search', { query: MARK }],
  ['context_pack', { query: MARK }],
  ['query_notes', {}],
  ['list_notes', {}],
  ['list_tags', {}],
  ['list_tasks', {}],
  ['vault_stats', {}],
  ['read_note', { path: p }],
  ['read_notes', { items: [{ path: p }] }],
  ['outline_note', { path: p }],
  ['get_links', { path: p }],
  ['get_backlinks', { path: p }],
  ['resolve_note', { reference: 'x' }],
  ['get_periodic_note', { date: '2026-01-02' }],
  ['list_writes', {}],
  ['append_note', { path: p, content: 'y' }],
  ['create_note', { path: p, content: 'y', overwrite: true }],
  [
    'patch_note',
    { path: p, target: { heading: `${MARK} head` }, operation: 'append', content: 'y' },
  ],
  ['patch_frontmatter', { path: p, patch: { a: 1 } }],
  ['replace_in_note', { path: p, find: 'Body', replace: 'B' }],
  ['rename_heading', { path: p, oldHeading: `${MARK} head`, newHeading: 'h' }],
  ['update_task', { path: p, line: 4, state: 'x' }],
  ['move_note', { from: p, to: 'Open/moved.md' }],
  ['move_note', { from: 'Open/a.md', to: p, overwrite: true }],
  ['delete_note', { path: p }],
  ['append_periodic_note', { date: '2026-01-03', content: 'y' }],
  ['undo_write', {}],
];

/** Tools whose calls above don't name the note. */
const NOT_AIMED = new Set(['append_periodic_note', 'undo_write']);

const SPELLINGS = [
  'Secret/x.md',
  'secret/x.md',
  'SECRET/X.md',
  '\u017fecret/x.md',
  './secret/x.md',
  'Open/../secret/x.md',
  'secret//x.md',
];

describe('a respelled path stays out of an excluded folder', () => {
  it('the calls cover every handled tool', () => {
    const called = new Set(calls('x').map(([t]) => t));
    expect(HANDLED_TOOLS.filter((t) => !called.has(t))).toEqual([]);
  });

  it.each(['!Secret/**', '!secret/**', '**,!SECRET/**'])('read scope %s', async (globs) => {
    const before = await readFile(at('Secret/x.md'), 'utf8');
    const ctx = await ctxFor(read(globs));
    expect([...ctx.notes.keys()]).toEqual(['Open/a.md']);
    for (const path of [...SPELLINGS, at('secret/x.md')]) {
      for (const [tool, args] of calls(path)) {
        const res = await dispatch(ctx, tool, args, quiet);
        const text = res.content.map((c) => c.text).join('\n');
        expect(text.replaceAll(JSON.stringify(args), ''), `${tool} ${path}`).not.toContain(MARK);
        if (WRITE_TOOLS.has(tool) && !NOT_AIMED.has(tool)) {
          expect(res.isError, `${tool} ${path}`).toBe(true);
        }
      }
      expect(await readFile(at('Secret/x.md'), 'utf8')).toBe(before);
    }
  });

  it.each(['!Secret/**', '!secret/**'])('write scope %s', async (globs) => {
    const before = await readFile(at('Secret/x.md'), 'utf8');
    const ctx = await ctxFor(write(globs));
    for (const path of [...SPELLINGS, at('Secret/x.md'), at('secret/x.md')]) {
      for (const [tool, args] of calls(path)) {
        if (!WRITE_TOOLS.has(tool) || NOT_AIMED.has(tool)) continue;
        const res = await dispatch(ctx, tool, args, quiet);
        expect(res.isError, `${tool} ${path}`).toBe(true);
        expect(res.content.map((c) => c.text).join(''), `${tool} ${path}`).toContain(
          'outside SEEKSTONE_WRITE_PATHS',
        );
      }
      expect(await readFile(at('Secret/x.md'), 'utf8')).toBe(before);
    }
  });

  it('answers a respelled hidden note like a missing one', () => {
    const ctx = { vaultRoot: vault, policy: read('!Secret/**') };
    const error = (p: string) => {
      try {
        return resolveVaultPath(ctx, p);
      } catch (e) {
        return (e as Error).message.replace(at(p), 'PATH');
      }
    };
    expect(error('secret/x.md')).toBe("ENOENT: no such file or directory, open 'PATH'");
    expect(error('secret/nope.md')).toBe(error('secret/x.md'));
  });
});

describe('scope globs and spelling', () => {
  it.each([
    ['!Stra\u00dfe/**', 'STRASSE/x.md'],
    ['!STRASSE/**', 'stra\u00dfe/x.md'],
    ['!Stra\u1e9ee/**', 'strasse/x.md'],
    ['!Caf\u00e9/**', 'Cafe\u0301/x.md'],
    ['!\u039f\u0394\u039f\u03a3/**', '\u03bf\u03b4\u03bf\u03c2/x.md'],
    // The same letter with its two marks in either order.
    ['!\u03b1\u0345\u0301/**', '\u03ac\u0345/x.md'],
    // Σ at the end of a word folds differently from Σ inside one.
    ['!\u039f\u0394\u039f\u03a3*/**', '\u03bf\u03b4\u03bf\u03c3\u03b1/x.md'],
    ['!Secret/**', 'Sec\u200cret/x.md'],
    ['!Secret/**', 'secret. /x.md'],
    ['!Notes/Secret.md', 'notes/secret.md'],
    ['!\\Private/**', 'private/x.md'],
    ['Notes/!(Secret)/**', 'Notes/secret/x.md'],
    ['Notes/!(Secret)/**', 'Notes/Secret./x.md'],
    ['Notes/[^S]*/**', 'Notes/secret/x.md'],
    // The pattern as written still counts, not only its folded form.
    ['![^a-z]*/**', 'Secret/x.md'],
    ['Notes/!(Secret)/**', 'notes/Open/x.md'],
    ['!caf?/**', 'CAFE\u0301/x.md'],
    // A decomposed letter in a character class.
    ['![E\u0301]cole/**', '\u00c9cole/x.md'],
    ['![E\u0301]cole/**', 'e\u0301cole/x.md'],
    // Long s folds to s, alone or at either end of a range.
    ['![\u017f]ecret/**', 'Secret/x.md'],
    ['![\u017f]ecret/**', 'secret/x.md'],
    ['![\u017f-\u0180]ecret/**', 'secret/x.md'],
    ['![\u0170-\u017f]ecret/**', 'secret/x.md'],
    ['![\u0170-\u017f]ecret/**', '\u0179ecret/x.md'],
    ['![a-\u017f-b]ecret/**', 'SECRET/x.md'],
    ['![\u00c0-\u00dd-\u00ff]ecret/**', '-ECRET/x.md'],
    // A folder whose name is in brackets.
    ['![\u00c9cole]/**', '[E\u0301cole]/x.md'],
    ['![\u00c9cole]/**', '[\u00e9cole]/x.md'],
    ['![\u00c9cole] notes/**', '[E\u0301cole] notes/x.md'],
    // A negation in an allow-list holds for both readings.
    ['[\u017f]x/!(P)/**', '\u017fx/p/b.md'],
  ])('%s hides %s', (globs, path) => expect(isReadable(read(globs), path)).toBe(false));

  it.each([
    ['!Secret/**', 'Secrets/x.md'],
    ['!Secret/**', 'Open/Secret/x.md'],
    ['Notes/!(Secret)/**', 'Notes/Open/x.md'],
    ['Notes/!(Secret)/**,Open/**', 'Open/x.md'],
    ['Notes/[^S]*/**', 'Notes/Open/x.md'],
    ['Open/**', 'Open/Stra\u00dfe.md'],
    ['Open/**', 'Open/sub/../a.md'],
    // `\\W` keeps its meaning when the glob is folded, and `!` in a name is just a name.
    ['!\\W*/**', 'Open/x.md'],
    ['Vol!./*.md', 'Vol!./a.md'],
    // A character class keeps its meaning too.
    ['Notes/[[:upper:]]*/!(Private)/**', 'Notes/Zebra/Open/a.md'],
    ['Notes/[Z-_]*/!(Private)/**', 'Notes/Zebra/Open/a.md'],
    ['Notes/[A-Z]*/!(Private)/**', 'Notes/Zebra/Open/a.md'],
    ['![\u017f]ecret/**', 'Open/x.md'],
  ])('%s still shows %s', (globs, path) => expect(isReadable(read(globs), path)).toBe(true));

  it('an allow-list keeps its exact spelling', () => {
    expect(isReadable(read('Open/**'), 'open/a.md')).toBe(false);
  });

  it('resolves dot segments, and never matches an absolute path', () => {
    expect(isReadable(read('!Secret/**'), 'Open/../Secret/x.md')).toBe(false);
    expect(isReadable(read('Open/**'), 'Open/../Secret/x.md')).toBe(false);
    expect(isReadable(read('!Secret/**'), '/v/Secret/x.md')).toBe(false);
    expect(isReadable(read('!Secret/**'), 'C:\\v\\Secret\\x.md')).toBe(false);
  });

  it('checks the name on disk when the typed one matches an allow-list', () => {
    // `s*/**` doesn't list Secret/, but a disk that ignores case opens it.
    const folds = existsSync(at('secret/x.md'));
    const ctx = { vaultRoot: vault, policy: read('s*/**') };
    if (folds) {
      expect(() => resolveVaultPath(ctx, 'secret/x.md')).toThrow('ENOENT');
      expect(() => assertWritable(ctx.policy, 'secret/new.md', vault)).toThrow(
        'Write not permitted',
      );
    } else {
      expect(resolveVaultPath(ctx, 'secret/x.md')).toBe(at('secret/x.md'));
    }
  });

  it.each([
    ['open/**', 'open/a.md', 'Open/a.md'],
    ['caf\u00e9/**', 'caf\u00e9/a.md', 'cafe\u0301/a.md'],
    ['open/!(private)/**', 'open/b/a.md', 'Open/b/a.md'],
    ['open/a.md', 'open/a.md', 'Open/a.md'],
  ])('%s still allows its folder when the disk spells it another way', (globs, typed, disk) => {
    vi.mocked(diskSpelling).mockReturnValue(disk);
    expect(() => assertWritable(write(globs), typed, vault)).not.toThrow();
    expect(() => assertWritable(read(globs), typed, vault)).not.toThrow();
    expect(resolveVaultPath({ vaultRoot: vault, policy: read(globs) }, typed)).toBe(at(typed));
  });

  it.each([
    ['s*/**', 'secret/a.md', 'Secret/a.md'],
    ['open/!(private)/**', 'open/PRIVAT~1/a.md', 'open/Private/a.md'],
    ['!Secret/**', 'SECRET~1/a.md', 'Secret/a.md'],
    ['!Secret/**', 'Open/a.md', undefined],
  ])('%s refuses %s when the disk says %s', (globs, typed, disk) => {
    vi.mocked(diskSpelling).mockReturnValue(disk);
    expect(() => assertWritable(write(globs), typed, vault)).toThrow('Write not permitted');
    expect(() => resolveVaultPath({ vaultRoot: vault, policy: read(globs) }, typed)).toThrow(
      'ENOENT',
    );
  });

  it('allows an absolute path to a note inside the scope', () => {
    expect(() => assertWritable(write('Open/**'), at('Open/a.md'), vault)).not.toThrow();
    expect(() => assertWritable(write('!Secret/**'), at('Open/new.md'), vault)).not.toThrow();
  });
});

describe('reserved folders and spelling', () => {
  it.each([
    ['.tra\u017fh/x.md', '.trash'],
    ['.\u017feek\u017ftone/history/m', '.seekstone'],
    ['.tra\u200csh/x.md', '.trash'],
    ['notes/../.Tra\u017fh./x.md', '.trash'],
  ])('%s is in %s', (path, folder) => {
    expect(reservedFolder(path)).toBe(folder);
    expect(() => assertWritable({ readOnly: false }, path, vault)).toThrow(`inside ${folder}/`);
  });
});

it('refuses a short name for a reserved folder, with no scope set', () => {
  vi.mocked(diskSpelling).mockReturnValue('.trash/x.md');
  expect(() => assertWritable({ readOnly: false }, 'TRASH~1/x.md', vault)).toThrow(
    'inside .trash/',
  );
  expect(() => assertWritable({ readOnly: false }, 'TRASH~1/x.md', vault, '.trash')).not.toThrow();
});

it('lists and undoes a write made by absolute path under a read scope', async () => {
  const ctx = await ctxFor(read('!Secret/**'));
  await put('Open/b.md', '# B\n');
  await dispatch(ctx, 'append_note', { path: 'Open/b.md', content: 'kept' }, quiet);
  await dispatch(ctx, 'append_note', { path: at('Open/a.md'), content: 'undone' }, quiet);
  const listed = await dispatch(ctx, 'list_writes', {}, quiet);
  expect(JSON.parse(listed.content[0]?.text ?? '').total).toBe(2);
  expect((await dispatch(ctx, 'undo_write', {}, quiet)).isError).toBeFalsy();
  expect(await readFile(at('Open/a.md'), 'utf8')).toBe('# A\n');
  expect(await readFile(at('Open/b.md'), 'utf8')).toContain('kept');
});

describe.each([
  ['no scope', {}],
  ['a read scope', { SEEKSTONE_READ_PATHS: 'Open/**' }],
  ['a write scope', { SEEKSTONE_WRITE_PATHS: 'Open/**' }],
])('writes by absolute path with %s', (_, env) => {
  it('update the index under the vault-relative name', async () => {
    await put('Open/link.md', '[[a#New]]\n');
    const ctx = await ctxFor(parseWritePolicy(env));
    const names = [...ctx.notes.keys()].sort();
    const ok = async (tool: string, args: Record<string, unknown>) =>
      expect((await dispatch(ctx, tool, args, quiet)).isError, tool).toBeFalsy();
    const path = at('Open/a.md');
    await ok('create_note', { path, content: '# New\n', overwrite: true });
    await ok('append_note', { path, content: 'more' });
    expect([...ctx.notes.keys()].sort()).toEqual(names);
    expect(ctx.journal?.since(0).map((e) => e.files[0]?.path)).toEqual(['Open/a.md', 'Open/a.md']);
    await ok('rename_heading', { path, oldHeading: 'New', newHeading: 'Newer' });
    expect(await readFile(at('Open/link.md'), 'utf8')).toBe('[[a#Newer]]\n');
    await ok('move_note', { from: path, to: at('Open/c.md') });
    expect(ctx.notes.has('Open/c.md')).toBe(true);
    await ok('delete_note', { path: at('Open/c.md') });
    await ok('delete_note', { path: at('Open/link.md') });
    expect([...ctx.notes.keys()].sort()).toEqual(names.filter((n) => !n.startsWith('Open/')));
  });

  it('still refuse a path outside the vault', async () => {
    const ctx = await ctxFor(parseWritePolicy(env));
    const res = await dispatch(
      ctx,
      'create_note',
      { path: `${vault}-other/x.md`, content: 'x' },
      quiet,
    );
    expect(res.isError).toBe(true);
    expect(existsSync(`${vault}-other`)).toBe(false);
  });
});

it('does not warn about files the write scope excludes in another case', async () => {
  const env = { SEEKSTONE_READ_PATHS: 'Open/**', SEEKSTONE_WRITE_PATHS: '!secret/**' };
  expect(await scopeWarnings(vault, parseWritePolicy(env))).toEqual([]);
});

describe('foldedForms', () => {
  it('drops trailing dots and spaces, and a stream suffix only on Windows', () => {
    expect(foldedForms('A/B.md', false)).toEqual(['a/b.md']);
    expect(foldedForms('A. /B.md', false)).toEqual(['a. /b.md', 'a/b.md']);
    expect(foldedForms('A: b/C.md', false)).toEqual(['a: b/c.md']);
    expect(foldedForms('A::$INDEX_ALLOCATION/B.md::$DATA', true)).toEqual([
      'a::$index_allocation/b.md::$data',
      'a/b.md',
    ]);
  });

  it('gives different names different forms', () => {
    const names = ['a.md', 'b.md', '.a.md', 'a/b.md', 'a.b.md', 'e.md', 'é.md'];
    expect(new Set(names.map(foldSpelling)).size).toBe(names.length);
  });
});

describe('diskSpelling', () => {
  it('gives the name on disk, and keeps missing parts as typed', () => {
    expect(diskSpelling(vault, at('Secret/x.md'))).toBe('Secret/x.md');
    expect(diskSpelling(vault, at('Secret/New/y.md'))).toBe('Secret/New/y.md');
    if (existsSync(at('secret/X.md'))) {
      expect(diskSpelling(vault, at('secret/X.md'))).toBe('Secret/x.md');
      expect(diskSpelling(vault, at('secret/New/y.md'))).toBe('Secret/New/y.md');
    }
  });

  it('is undefined outside the vault, and keeps the typed path when the vault is gone', () => {
    expect(diskSpelling(vault, join(vault, '..'))).toBeUndefined();
    const gone = join(vault, 'gone');
    expect(diskSpelling(gone, join(gone, 'x.md'))).toBe('x.md');
  });
});
