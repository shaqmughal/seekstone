import fc from 'fast-check';
import MiniSearch from 'minisearch';
import { describe, expect, it } from 'vitest';
import { tokenizeForIndex, tokenizeQuery } from './tokenize.js';

// Fixed seed keeps CI deterministic, as in the core property tests.
fc.configureGlobal({ seed: 42, numRuns: 200 });

describe('tokenizeForIndex', () => {
  it.each([
    ['天気予報', ['天気', '気予', '予報', '報'], ['天気', '気予', '予報', '報', '天気予報']],
    ['AI設定', ['設定', '定', 'AI設定'], ['設定', '定', 'AI設定']],
    ['入門Obsidian', ['入門', '門', 'Obsidian'], ['入門', '門', '入門Obsidian']],
    ['第3章', ['第', '3', '章'], ['第', '章', '第3章']],
    // 𩸽 (hokke, a fish) takes two UTF-16 code units.
    ['𩸽', ['𩸽'], ['𩸽']],
  ])('splits %s for the body and for a title', (text, body, title) => {
    expect(tokenizeForIndex(text, 'body')).toEqual(body);
    expect(tokenizeForIndex(text, 'title')).toEqual(title);
  });

  it('gives composed and decomposed kana the same terms', () => {
    const terms = tokenizeForIndex('ガイド', 'body');
    expect(tokenizeForIndex('ガイド'.normalize('NFD'), 'body')).toEqual(terms);
  });
});

describe('tokenizeQuery', () => {
  it.each([
    ['天気予報', ['天気予報', '天気', '気予', '予報']],
    ['AI設定', ['AI設定', 'AI', '設定']],
    ['𩸽を焼く', ['𩸽を焼く', '𩸽を', 'を焼', '焼く']],
    // Pieces of Japanese words count once. Other words keep MiniSearch's behavior.
    ['天気 天気 rain rain', ['rain', 'rain', '天気']],
  ])('splits %s', (query, terms) => {
    expect(tokenizeQuery(query)).toEqual(terms);
  });
});

it('splits text without Chinese or Japanese exactly as MiniSearch does', () => {
  const splitWords = MiniSearch.getDefault('tokenize') as (text: string) => string[];
  fc.assert(
    fc.property(fc.string({ unit: 'binary' }), (raw) => {
      // Keep the punctuation and combining marks that Latin text uses too.
      const text = `${raw} foo\u00b7foo x\u0305`.replace(
        /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/gu,
        (char) => (/[\p{P}\p{M}]/u.test(char) ? char : ' '),
      );
      expect(tokenizeForIndex(text)).toEqual(splitWords(text));
      expect(tokenizeQuery(text)).toEqual(splitWords(text));
    }),
  );
});
