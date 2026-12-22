/** Temporary BM25 search until src/search.ts lands from core-items (2-line swap). */
export interface SearchDoc {
  readonly ref: string;
  readonly title: string;
  readonly text: string;
  readonly keys?: readonly string[];
}

export type CreateSearchFn = (
  docs: readonly SearchDoc[],
) => (query: string, limit: number) => { readonly ref: string; readonly score: number }[];

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function tokenize(text: string): string[] {
  const out: string[] = [];
  let word = "";
  let cjk = "";
  const flush = () => {
    if (word) (out.push(word), (word = ""));
    if (cjk.length === 1) out.push(cjk);
    else for (let i = 0; i < cjk.length - 1; i++) out.push(cjk.slice(i, i + 2));
    cjk = "";
  };
  for (const ch of text.normalize("NFKC").toLowerCase()) {
    if (CJK.test(ch)) {
      if (word) (out.push(word), (word = ""));
      cjk += ch;
    } else if (/[\p{L}\p{N}_-]/u.test(ch)) {
      if (cjk) flush();
      word += ch;
    } else flush();
  }
  flush();
  return out;
}

export const createSearch: CreateSearchFn = (docs) => {
  const indexed = docs.map((d) => {
    const body = tokenize(d.text);
    const counts = new Map<string, number>();
    for (const t of body) counts.set(t, (counts.get(t) ?? 0) + 1);
    return {
      ref: d.ref,
      title: new Set(tokenize(d.title)),
      keys: new Set((d.keys ?? []).flatMap(tokenize)),
      counts,
      len: body.length,
    };
  });
  const df = new Map<string, number>();
  for (const d of indexed) {
    for (const t of new Set([...d.title, ...d.keys, ...d.counts.keys()]))
      df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avg = indexed.reduce((s, d) => s + d.len, 0) / Math.max(indexed.length, 1);

  return (query, limit) => {
    if (limit <= 0) return [];
    const terms = [...new Set(tokenize(query))];
    const hits: { ref: string; score: number }[] = [];
    for (const d of indexed) {
      let score = 0;
      for (const t of terms) {
        const freq = df.get(t);
        if (!freq) continue;
        const idf = Math.log(1 + (indexed.length - freq + 0.5) / (freq + 0.5));
        const tf = d.counts.get(t) ?? 0;
        const body = tf > 0 ? (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (d.len / Math.max(avg, 1)))) : 0;
        const boost = (d.title.has(t) ? 3 : 0) + (d.keys.has(t) ? 2.5 : 0);
        if (body > 0 || boost > 0) score += idf * (body + boost);
      }
      if (score > 0) hits.push({ ref: d.ref, score });
    }
    return hits.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref)).slice(0, limit);
  };
};
