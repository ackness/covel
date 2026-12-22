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
const W_TITLE = 3;
const W_KEYS = 2.5;
const W_TEXT = 1;

const CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RUN =
  /[^\s\p{P}\p{S}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

interface IndexedDoc {
  readonly ref: string;
  readonly title: ReadonlyMap<string, number>;
  readonly keys: ReadonlyMap<string, number>;
  readonly text: ReadonlyMap<string, number>;
  readonly titleLen: number;
  readonly keysLen: number;
  readonly textLen: number;
}

export function createSearch(
  docs: readonly SearchDoc[],
): (query: string, limit: number) => SearchHit[] {
  const n = docs.length;
  if (n === 0) return () => [];

  const indexed: IndexedDoc[] = [];
  const df = new Map<string, number>();
  let totalTitle = 0;
  let totalKeys = 0;
  let totalText = 0;

  for (const doc of docs) {
    const title = countTokens(tokenize(doc.title, true));
    const keys = countTokens(tokenize((doc.keys ?? []).join(" "), true));
    const text = countTokens(tokenize(doc.text, true));

    totalTitle += title.len;
    totalKeys += keys.len;
    totalText += text.len;

    const seen = new Set<string>([
      ...title.counts.keys(),
      ...keys.counts.keys(),
      ...text.counts.keys(),
    ]);
    for (const term of seen) df.set(term, (df.get(term) ?? 0) + 1);

    indexed.push({
      ref: doc.ref,
      title: title.counts,
      keys: keys.counts,
      text: text.counts,
      titleLen: title.len,
      keysLen: keys.len,
      textLen: text.len,
    });
  }

  const avgTitle = totalTitle / n || 1;
  const avgKeys = totalKeys / n || 1;
  const avgText = totalText / n || 1;

  return (query: string, limit: number): SearchHit[] => {
    if (limit <= 0) return [];
    const terms = [...new Set(tokenize(query, false))];
    if (terms.length === 0) return [];

    const hits: SearchHit[] = [];
    for (const doc of indexed) {
      let score = 0;
      const bTitle = 1 - B + B * (doc.titleLen / avgTitle);
      const bKeys = 1 - B + B * (doc.keysLen / avgKeys);
      const bText = 1 - B + B * (doc.textLen / avgText);

      for (const term of terms) {
        const docFreq = df.get(term);
        if (docFreq === undefined) continue;
        const tfTitle = doc.title.get(term) ?? 0;
        const tfKeys = doc.keys.get(term) ?? 0;
        const tfText = doc.text.get(term) ?? 0;
        if (tfTitle === 0 && tfKeys === 0 && tfText === 0) continue;

        const weightedTf =
          (W_TITLE * tfTitle) / bTitle +
          (W_KEYS * tfKeys) / bKeys +
          (W_TEXT * tfText) / bText;
        // +1 keeps IDF positive even in tiny corpora where a term is in every doc.
        const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
        score += (idf * weightedTf * (K1 + 1)) / (weightedTf + K1);
      }

      if (score > 0) hits.push({ ref: doc.ref, score });
    }

    hits.sort(
      (a, b) =>
        b.score - a.score || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0),
    );
    return hits.slice(0, limit);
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

function countTokens(tokens: readonly string[]): {
  readonly counts: Map<string, number>;
  readonly len: number;
} {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { counts, len: tokens.length };
}
