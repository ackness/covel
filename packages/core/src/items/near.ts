/**
 * Small edit-distance helper for near-miss hints on unknown names and fields.
 */

/** Optimal string alignment distance (counts adjacent transpositions as 1). */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev2 = Array.from({ length: n + 1 }, () => 0);
  let prev1 = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = Array.from({ length: n + 1 }, () => 0);

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let best = Math.min(
        prev1[j]! + 1,
        curr[j - 1]! + 1,
        prev1[j - 1]! + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        best = Math.min(best, prev2[j - 2]! + 1);
      }
      curr[j] = best;
    }
    [prev2, prev1, curr] = [prev1, curr, prev2];
  }
  return prev1[n]!;
}

export function maxNearDistance(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  if (minLen <= 2) return 0;
  if (minLen <= 4) return 1;
  if (minLen <= 8) return 2;
  return Math.min(3, Math.floor(minLen / 3));
}

export function nearScore(
  query: string,
  candidate: string,
): number | undefined {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (q === c) return query === candidate ? 0 : 0.5;
  const limit = maxNearDistance(q, c);
  if (limit === 0 || Math.abs(q.length - c.length) > limit) return undefined;
  const dist = editDistance(q, c);
  return dist <= limit ? dist : undefined;
}

export function findNearNames(
  query: string,
  candidates: Iterable<string>,
  limit = 3,
): string[] {
  const hits: { name: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const name of candidates) {
    if (seen.has(name)) continue;
    seen.add(name);
    const score = nearScore(query, name);
    if (score !== undefined) hits.push({ name, score });
  }
  hits.sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : 1));
  return hits.slice(0, limit).map((hit) => hit.name);
}

export function didYouMean(
  query: string,
  candidates: Iterable<string>,
): string | undefined {
  const near = findNearNames(query, candidates, 1);
  return near[0] !== undefined ? `did you mean "${near[0]}"?` : undefined;
}

export function formatDidYouMean(
  candidates: readonly string[],
): string | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return `did you mean "${candidates[0]}"?`;
  const quoted = candidates.map((c) => `"${c}"`).join(", ");
  return `did you mean one of: ${quoted}?`;
}
