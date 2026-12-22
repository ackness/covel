/** Edit-distance helper for near-miss hints on unknown names and fields. */

/** Optimal string alignment distance (adjacent transpositions count as 1). */
export function editDistance(a: string, b: string): number {
  const [m, n] = [a.length, b.length];
  if (!m) return n;
  if (!n) return m;
  let p2 = Array.from({ length: n + 1 }, () => 0);
  let p1 = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = Array.from({ length: n + 1 }, () => 0);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const [ca, cb] = [a.charCodeAt(i - 1), b.charCodeAt(j - 1)];
      let d = Math.min(p1[j]! + 1, cur[j - 1]! + 1, p1[j - 1]! + +(ca !== cb));
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      )
        d = Math.min(d, p2[j - 2]! + 1);
      cur[j] = d;
    }
    [p2, p1, cur] = [p1, cur, p2];
  }
  return p1[n]!;
}

/** Up to `limit` candidates within a small edit distance, best match first. */
export function nearest(
  query: string,
  candidates: Iterable<string>,
  limit = 3,
): string[] {
  // Nobody mistypes a name this long, and comparing it would take a while.
  if (query.length > 200) return [];
  const q = query.toLowerCase();
  const hits: { name: string; score: number }[] = [];
  for (const name of new Set(candidates)) {
    const c = name.toLowerCase();
    let score: number | undefined;
    if (q === c) {
      score = query === name ? 0 : 0.5;
    } else {
      const min = Math.min(q.length, c.length);
      const max =
        min <= 2
          ? 0
          : min <= 4
            ? 1
            : min <= 8
              ? 2
              : Math.min(3, Math.floor(min / 3));
      if (max && Math.abs(q.length - c.length) <= max) {
        const d = editDistance(q, c);
        if (d <= max) score = d;
      }
    }
    if (score !== undefined) hits.push({ name, score });
  }
  hits.sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : 1));
  return hits.slice(0, limit).map((h) => h.name);
}

/** Hint for a field name that a spec does not have; undefined when it has it. */
export const fieldHint = (
  name: string,
  fields: Readonly<Record<string, unknown>>,
): string | undefined =>
  Object.hasOwn(fields, name)
    ? undefined
    : hintOf(nearest(name, Object.keys(fields), 1));

export const hintOf = (names: readonly string[]): string | undefined =>
  !names.length
    ? undefined
    : names.length === 1
      ? `did you mean "${names[0]}"?`
      : `did you mean one of: ${names.map((c) => `"${c}"`).join(", ")}?`;
