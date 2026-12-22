/**
 * Small dependency-free BM25F search over items and records: word tokens for
 * spaced scripts, character bigrams for Chinese, Japanese and Korean, with
 * higher weight for matches in title and keys.
 */

export interface SearchDoc {
  readonly ref: string;
  readonly title: string;
  readonly text: string;
  readonly keys?: readonly string[];
}

export interface SearchHit {
  readonly ref: string;
  readonly score: number;
}

const K1 = 1.2;
const B = 0.75;
const FIELDS: readonly {
  readonly weight: number;
  readonly read: (doc: SearchDoc) => string;
}[] = [
  { weight: 3, read: (doc) => doc.title },
  { weight: 2.5, read: (doc) => (doc.keys ?? []).join(" ") },
  { weight: 1, read: (doc) => doc.text },
];

const CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RUN =
  /[^\s\p{P}\p{S}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export function createSearch(
  docs: readonly SearchDoc[],
): (query: string, limit: number) => SearchHit[] {
  const total = docs.length;
  const indexed = docs.map((doc) => ({
    ref: doc.ref,
    fields: FIELDS.map(({ read }) => tokenize(read(doc), true)),
  }));
  const averages = FIELDS.map(
    (_, i) =>
      indexed.reduce((sum, doc) => sum + doc.fields[i]!.length, 0) / total || 1,
  );
  // Per term, how often each document has it, weighted by field and length.
  const postings = new Map<string, Map<string, number>>();
  for (const { ref, fields } of indexed)
    fields.forEach((tokens, i) => {
      const length = 1 - B + B * (tokens.length / averages[i]!);
      for (const token of tokens) {
        const found = postings.get(token) ?? new Map<string, number>();
        postings.set(token, found);
        found.set(ref, (found.get(ref) ?? 0) + FIELDS[i]!.weight / length);
      }
    });

  return (query, limit) => {
    const scores = new Map<string, number>();
    for (const term of new Set(tokenize(query, false))) {
      const found = postings.get(term);
      if (!found) continue;
      // +1 keeps this positive in tiny corpora where every document matches.
      const rarity = Math.log(
        1 + (total - found.size + 0.5) / (found.size + 0.5),
      );
      for (const [ref, count] of found)
        scores.set(
          ref,
          (scores.get(ref) ?? 0) + (rarity * count * (K1 + 1)) / (count + K1),
        );
    }
    return [...scores]
      .map(([ref, score]) => ({ ref, score }))
      .sort((a, b) => b.score - a.score || (a.ref < b.ref ? -1 : 1))
      .slice(0, Math.max(0, limit));
  };
}

/**
 * Tokenizes spaced scripts into lowercased words and CJK runs into bigrams.
 * Documents also emit CJK unigrams so single-character CJK queries still match,
 * while multi-character CJK queries emit bigrams only for precision.
 */
function tokenize(input: string, forIndex: boolean): string[] {
  const clean = input.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];

  for (const match of clean.matchAll(WORD_RUN)) {
    tokens.push(match[0]);
  }

  for (const match of clean.matchAll(CJK_RUN)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.push(`${chars[i]!}${chars[i + 1]!}`);
    }
    if (forIndex) {
      for (const ch of chars) tokens.push(ch);
    }
  }

  return tokens;
}
