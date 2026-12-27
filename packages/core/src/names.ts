/**
 * Whether every word of a search is somewhere in the given texts, in any order. With someone's
 * nickname and full name among them, "Bobby", "Robert Bibby" and "Bobby Bibby" all find them.
 */
export function matchesWords(query: string, texts: (string | null | undefined)[]): boolean {
  const text = texts.filter(Boolean).join('\n').toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}
