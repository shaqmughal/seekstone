import MiniSearch from 'minisearch';

// Script extensions (scx) cover marks the scripts share, such as the long
// vowel mark (ー). They also cover punctuation and combining marks that Latin
// text uses, like the middle dot, so those can't start a run. No `g` on
// HAS_CJK_RE: `test` would keep state between calls.
const HAS_CJK_RE = /(?![\p{M}\p{P}])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/u;
const CJK_RUN_RE = /(?![\p{M}\p{P}])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+/gu;

export const splitWords = MiniSearch.getDefault('tokenize') as (text: string) => string[];

export function hasCjk(text: string): boolean {
  return HAS_CJK_RE.test(text);
}

/** `text` split into words, composed and in lower case, to compare one with another. */
export function comparableWords(text: string): string[] {
  return splitWords(text.normalize('NFC').toLowerCase()).filter((word) => word !== '');
}

/** Overlapping character pairs: 天気予報 gives 天気, 気予, 予報. One character gives itself. */
function pairsOf(run: string): string[] {
  const pairs: string[] = [];
  let prev = '';
  for (const char of run) {
    if (prev !== '') pairs.push(prev + char);
    prev = char;
  }
  return pairs.length > 0 ? pairs : [run];
}

/** The pairs in every Chinese and Japanese run of `word`. */
export function cjkPairs(word: string): string[] {
  return (word.normalize('NFC').match(CJK_RUN_RE) ?? []).flatMap(pairsOf);
}

/**
 * MiniSearch's default tokenizer, plus character pairs for Chinese and
 * Japanese. Those scripts put no spaces between words, so the default makes a
 * whole run one term, and prefix search finds only what it starts with.
 *
 * The index also holds the last character of each run. Every other character
 * starts a pair, so prefix search finds a single character there.
 *
 * Latin text and digits after a run become terms of their own in the body, as
 * if spaces surrounded them. In a title that would make 入門Obsidian match a
 * search for Obsidian as well as the title Obsidian does, so titles, tags and
 * property names keep each word whole instead. The body does too when a word
 * starts with Latin text or digits. When it starts with Chinese or Japanese it
 * can be a full sentence, and its pairs already cover it.
 *
 * Text with none of these characters gets exactly the default terms.
 */
export function tokenizeForIndex(text: string, field?: string): string[] {
  const words = splitWords(text);
  if (!HAS_CJK_RE.test(text)) return words;
  const inBody = field === 'body';
  const terms: string[] = [];
  for (const word of words) {
    let end = 0;
    let startsWithRun = false;
    let last = '';
    for (const { 0: match, index } of word.matchAll(CJK_RUN_RE)) {
      if (index === 0) startsWithRun = true;
      // Prefix search finds what comes before the first run in the whole word.
      else if (inBody && end > 0 && index > end) terms.push(word.slice(end, index));
      end = index + match.length;
      // macOS can hand back decomposed file names (か + ゙ for が).
      let prev = '';
      for (const char of match.normalize('NFC')) {
        if (prev !== '') terms.push(prev + char);
        prev = char;
      }
      terms.push(prev);
      last = prev;
    }
    if (inBody && end > 0 && end < word.length) terms.push(word.slice(end));
    if (!startsWithRun || (!inBody && word !== last)) terms.push(word);
  }
  return terms;
}

/**
 * Query terms: each word, plus the pairs and other pieces of a word with
 * Chinese or Japanese in it. A repeated piece counts once, or a long query
 * would cost a lookup for each repeat.
 */
export function tokenizeQuery(query: string): string[] {
  const words = splitWords(query);
  if (!HAS_CJK_RE.test(query)) return words;
  const pieces = new Set<string>();
  const terms = words.filter((word) => {
    if (!HAS_CJK_RE.test(word)) return true;
    pieces.add(word);
    for (const other of word.split(CJK_RUN_RE)) if (other !== '') pieces.add(other);
    for (const pair of cjkPairs(word)) pieces.add(pair);
    return false;
  });
  return [...terms, ...pieces];
}

/**
 * MiniSearch's `fuzzy` option: allow typos in a fifth of a term's letters. A
 * character pair allows none, but MiniSearch counts UTF-16 units and would
 * allow one in a pair with a rare character such as 𩸽.
 */
export function typoAllowance(term: string): number {
  return term.length > 2 && HAS_CJK_RE.test(term) && [...term].length <= 2 ? 0 : 0.2;
}
