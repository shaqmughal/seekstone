import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ServerContext } from '../context.js';
import { indexNotes } from '../index/build.js';
import { buildAttachmentIndex } from '../index/resolve.js';
import { PERMISSIVE_POLICY } from '../policy.js';
import { search } from './search.js';

// Fixed seed keeps CI deterministic, as in the core property tests.
fc.configureGlobal({ seed: 42, numRuns: 200 });

/** Paths of the hits for `query`, best first, in a vault of `notes` (path to text). */
function hits(notes: Record<string, string>, query: string): string[] {
  const files = Object.entries(notes).map(([relPath, raw]) => ({
    relPath,
    raw,
    sizeBytes: Buffer.byteLength(raw),
    mtimeMs: 0,
  }));
  const ctx: ServerContext = {
    ...indexNotes(files),
    vaultRoot: '/vault',
    generation: 0,
    attachments: buildAttachmentIndex([]),
    policy: PERMISSIVE_POLICY,
  };
  return search(ctx, { query, limit: 10 }).map((h) => h.path);
}

describe('finding Japanese and Chinese text', () => {
  it('finds a note by any piece of its unspaced text', () => {
    const text = fc
      .array(fc.constantFrom(...'明日は晴れ時々くもり', ...'バーベキューで𩸽を焼く'), {
        minLength: 1,
        maxLength: 12,
      })
      .map((chars) => chars.join(''));
    fc.assert(
      fc.property(text, text, text, (before, piece, after) => {
        expect(hits({ 'a.md': before + piece + after }, piece)).toEqual(['a.md']);
      }),
    );
  });

  it('does not match a note that shares only one character with the query', () => {
    expect(hits({ 'a.md': '明日の天気を調べる' }, '元気')).toEqual([]);
  });

  it('allows a typo in a title, but not in a character pair', () => {
    expect(hits({ '新幹線.md': '' }, '新乾線')).toEqual(['新幹線.md']);
    expect(hits({ 'a.md': '魚𩸽が好き' }, '𩸽を')).toEqual([]);
  });
});

describe('ranking', () => {
  // Has every pair of 明日の天気 and of ガイド, but neither phrase.
  const apart = { '明日のガイとイドと昨日の天気.md': '' };

  it.each<[string, string, Record<string, string>, Record<string, string>]>([
    ['a phrase in the body', '明日の天気', { 'a.md': '明日の天気を調べる' }, apart],
    ['a phrase in a title', '明日の天気', { 'これは明日の天気.md': '' }, apart],
    ['a phrase in a tag', '明日の天気', { 'a.md': '---\ntags: [明日の天気]\n---\n' }, apart],
    ['a phrase in a property', '明日の天気', { 'a.md': '---\n明日の天気: 1\n---\n' }, apart],
    ['a phrase typed with punctuation', '明日の天気。', { 'a.md': '明日の天気を調べる' }, apart],
    ['decomposed text', 'ガイド', { 'a.md': 'ガイドを読む'.normalize('NFD') }, apart],
    ['Chinese', '北京市天气', { 'a.md': '北京市天气预报' }, { '北京市交通与城市天气.md': '' }],
    ['a mixed word', 'iPhoneの設定', { 'a.md': 'iPhoneの設定' }, { 'Androidの設定.md': '' }],
    ['more of the words', '図書館 天気', { 'a.md': '図書館と天気' }, { '図書館.md': '' }],
    ['a Latin word too', 'Obsidian 設定', { 'a.md': 'Obsidian 設定' }, { '設定.md': '設定' }],
    [
      'a decomposed Latin word too',
      'café 天気'.normalize('NFD'),
      { 'a.md': 'café 天気'.normalize('NFD') },
      { '天気.md': '天気' },
    ],
    [
      'an exact title',
      '天気',
      { 'a.md': '---\ntitle: 天気\n---\n' },
      { '天気予報.md': '天気予報について' },
    ],
    [
      'a file name over the same title',
      'Obsidianの設定',
      { 'Obsidianの設定.md': '---\ntitle: Usage\n---\nObsidianの設定' },
      { 'a.md': '---\ntitle: Obsidianの設定\n---\n' },
    ],
  ])('puts %s first', (_what, query, winner, rival) => {
    expect(hits({ ...rival, ...winner }, query)).toEqual([
      ...Object.keys(winner),
      ...Object.keys(rival),
    ]);
  });

  it('does not reorder a query without Chinese or Japanese', () => {
    // The middle dot is punctuation that Japanese and Latin text share.
    const notes = { 'project.md': 'project project', 'a.md': 'project alpha' };
    expect(hits(notes, 'project\u00b7alpha')).toEqual(['project.md', 'a.md']);
  });
});
