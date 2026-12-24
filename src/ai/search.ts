/** Word matching shared by diagram discovery and example retrieval. */

/** Words that describe every entry, so matching on them ranks nothing. */
const STOPWORDS = new Set([
  "a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "with", "my",
  "diagram", "diagrams", "chart", "charts", "drawing", "draw", "make", "create", "show",
]);

/** Lower-case words. A tight `&` joins, so `P&ID` is the word `pid`. */
const words = (text: string): string[] =>
  text.toLowerCase().replace(/(\S)&(?=\S)/g, "$1").match(/[\p{L}\p{N}]+/gu) ?? [];

export function searchTerms(query: string): string[] {
  return [...new Set(words(query))].filter(
    (word) => !STOPWORDS.has(word) && !/^[a-z0-9]$/.test(word)
  );
}

const isAscii = (word: string): boolean => /^[a-z0-9]+$/.test(word);

/** `families` → `family`, `breakers` → `breaker`; short words stay whole. */
function singular(word: string): string {
  if (word.length < 5 || /(?:ss|us|is)$/.test(word)) return word;
  return word.replace(/ies$/, "y").replace(/s$/, "");
}

/**
 * Whether `text` contains a word starting with `term`. Matching at word starts
 * keeps `ats` out of `chats`. Scripts written without spaces have no word
 * starts, so those match anywhere, in either direction.
 */
export function matchesTerm(text: string, term: string): boolean {
  if (!isAscii(term)) {
    return words(text).some((word) => !isAscii(word) && (word.includes(term) || term.includes(word)));
  }
  const stem = singular(term);
  return words(text).some((word) => word.startsWith(stem));
}
