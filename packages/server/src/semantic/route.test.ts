import { describe, expect, it } from 'vitest';
import { queryWords, routeToLexical } from './route.js';

describe('routeToLexical', () => {
  it('routes a query that IS a top-hit title', () => {
    expect(routeToLexical('Chateaubriant', ['Encyclopedia/C/Chateaubriant.md'])).toBe(true);
    expect(
      routeToLexical('french revolutionary wars', ['Notes/French Revolutionary Wars.md']),
    ).toBe(true);
  });

  it('does not route a query that merely contains a title', () => {
    expect(routeToLexical('green gemstones', ['Notes/Green.md'])).toBe(false);
    expect(routeToLexical('emerald beryl', ['Encyclopedia/E/Emerald.md'])).toBe(false);
  });

  it('counts Chinese and Japanese text as part of the title', () => {
    expect(routeToLexical('Obsidianの設定', ['Notes/Obsidian.md'])).toBe(false);
    expect(routeToLexical('Obsidian 插件设置', ['Notes/Obsidian.md'])).toBe(false);
    expect(routeToLexical('東京2024 大阪1998', ['東京1998 大阪2024.md'])).toBe(false);
    expect(routeToLexical('Obsidianの設定', ['Notes/Obsidianの設定.md'])).toBe(true);
    expect(routeToLexical('Obsidianガイド', ['Obsidianガイド.md'.normalize('NFD')])).toBe(true);
  });

  it('only inspects the top N hits and handles empty inputs', () => {
    expect(routeToLexical('handel', [])).toBe(false);
    expect(routeToLexical('', ['Notes/A.md'])).toBe(false);
    expect(
      routeToLexical('handel', ['Notes/A.md', 'Notes/B.md', 'Notes/C.md', 'S/Handel.md']),
    ).toBe(false);
  });
});

describe('queryWords', () => {
  it('lowercases and splits on non-word characters', () => {
    expect(queryWords('Émile Zola’s "J’accuse"')).toEqual(
      'Émile Zola’s "J’accuse"'.toLowerCase().split(/\W+/).filter(Boolean),
    );
    expect(queryWords('  hello,  world!  ')).toEqual(['hello', 'world']);
    expect(queryWords('')).toEqual([]);
  });
});
