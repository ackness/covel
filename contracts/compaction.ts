import { z } from "zod";
import type { Message } from "./model.ts";

/** Keep at least the two most recent turn pairs verbatim, and wait until a chunk has accumulated. */
export const KEEP_RECENT_PAIRS = 2;
export const MIN_COMPACT_PAIRS = 6;
const MAX_COMPACT_EXCERPT_CHARS = 220_000;

export const compactAtSchema = z
  .int()
  .min(1000)
  .max(500_000)
  .default(24_000)
  .describe("Compact older passages once uncompacted conversation length reaches this many characters");

/** Immutable episode/act summary covering complete 0-based turn pairs `[from, until)` in a narrator's talk stream. */
export const episodeSummarySchema = z.strictObject({
  depth: z.union([z.literal(1), z.literal(2)]).default(1),
  from: z.int().min(0),
  until: z.int().min(1),
  text: z.string(),
});
/** Accepts both immutable episode summaries and legacy rolling `{ upTo, text }` snapshots from earlier saves. */
export const summarySchema = z.union([
  episodeSummarySchema,
  z.strictObject({ upTo: z.int().min(1), text: z.string() }),
]);
export type EpisodeSummary = z.infer<typeof episodeSummarySchema>;
export type StoredSummary = z.infer<typeof summarySchema>;

/** Strips narrator-only `[facts]` blocks before condensing history so hidden facts never leak into summaries. */
export function stripFacts(text: string): string {
  const cut = text.indexOf("\n\n[facts]\n");
  return cut < 0 ? text : text.slice(0, cut);
}

/** Projects user/backlog lines safely for compaction: removes `[facts]` blocks and raw internal `[event] {...}` payloads. */
function sanitizeCompactionText(text: string): string {
  const clean = stripFacts(text).trim();
  if (!clean || clean.startsWith("[event]")) return "";
  return clean;
}

/** Normalizes stored summaries (handling legacy `{ upTo }` snapshots alongside immutable episodes). */
export function normalizeSummaries(stored: readonly StoredSummary[]): EpisodeSummary[] {
  let legacy: EpisodeSummary | undefined;
  const episodes: EpisodeSummary[] = [];
  for (const item of stored) {
    if ("upTo" in item) {
      const until = Math.floor((item.upTo - 1) / 2);
      if (until >= 1) legacy = { depth: 1, from: 0, until, text: item.text };
    } else if (item.until > item.from) {
      episodes.push(item);
    }
  }
  return legacy ? [legacy, ...episodes] : episodes;
}

/**
 * Selects non-overlapping covering summaries in chronological order (preferring higher depth when intervals overlap).
 * Guarantees prompt prefixes stay monotonically append-only across Episode compactions.
 */
export function selectCoveringSummaries(stored: readonly StoredSummary[]): EpisodeSummary[] {
  const all = normalizeSummaries(stored);
  if (all.length === 0) return [];
  const byStart = new Map<number, EpisodeSummary>();
  for (const s of all) {
    const prev = byStart.get(s.from);
    if (!prev || s.depth > prev.depth || (s.depth === prev.depth && s.until >= prev.until)) byStart.set(s.from, s);
  }
  const starts = [...byStart.keys()].sort((a, b) => a - b);
  const chosen: EpisodeSummary[] = [];
  let cursor = 0;
  for (const start of starts) {
    if (start < cursor) continue;
    const ep = byStart.get(start)!;
    chosen.push(ep);
    cursor = ep.until;
  }
  return chosen;
}

export const coveredPairsOf = (stored: readonly StoredSummary[]): number => selectCoveringSummaries(stored).at(-1)?.until ?? 0;

/**
 * Assembles cache-friendly prompt messages: fixed system prompt, then one independent user/assistant pair per immutable
 * summary (preserving exact byte prefixes for earlier episodes when a new episode is appended), then recent verbatim turns.
 */
export function buildCompactedMessages(
  talk: readonly Message[],
  stored: readonly StoredSummary[],
  format: { prefix: (ep: EpisodeSummary) => string; ack: string },
): Message[] {
  const covering = selectCoveringSummaries(stored);
  if (covering.length === 0 || talk.length === 0) return [...talk];
  const covered = covering.at(-1)!.until;
  const out: Message[] = [talk[0]!];
  for (const ep of covering) {
    out.push({ role: "user", text: format.prefix(ep) });
    out.push({ role: "assistant", text: format.ack });
  }
  out.push(...talk.slice(1 + covered * 2));
  return out;
}

export type CompactParams = {
  talk: readonly Message[];
  stored: readonly StoredSummary[];
  compactAt: number;
  signal: AbortSignal;
  language: string;
  t: (key: string, values?: Record<string, string | number>) => string;
  compact: (messages: Message[]) => Promise<string>;
  labels?: { user?: string; assistant?: string };
};

/**
 * Freezes ~60% of older uncompacted turn pairs into a new immutable Depth-1 Episode summary.
 * Never mutates earlier episodes, never loses raw talk, propagates cancellation, and degrades gracefully on model error.
 */
export async function maybeCompactTalk(params: CompactParams): Promise<EpisodeSummary | undefined> {
  const { talk, stored, compactAt, signal, language, t, compact, labels } = params;
  const covered = coveredPairsOf(stored);
  const startIdx = 1 + covered * 2;
  const uncompacted = talk.slice(startIdx);
  const pairs = Math.floor(uncompacted.length / 2);
  if (pairs < MIN_COMPACT_PAIRS) return undefined;
  const chars = uncompacted.reduce((total, message) => total + message.text.length, 0);
  if (chars < compactAt) return undefined;

  const maxTake = Math.max(1, Math.min(pairs - KEEP_RECENT_PAIRS, Math.ceil(pairs * 0.6)));
  const userLabel = labels?.user ?? "Player";
  const assistantLabel = labels?.assistant ?? "Story";
  const langName = new Intl.DisplayNames("en", { type: "language" }).of(language) ?? language;
  const formatExcerpt = (count: number) =>
    talk
      .slice(startIdx, startIdx + count * 2)
      .flatMap((m) => {
        if (m.role === "user") {
          const text = sanitizeCompactionText(m.text);
          return text ? [`${userLabel}: ${text}`] : [];
        }
        return [`${assistantLabel}: ${m.text}`];
      })
      .join("\n\n");
  const buildPrompt = (count: number): string | undefined => {
    const excerpt = formatExcerpt(count);
    if (excerpt.length > MAX_COMPACT_EXCERPT_CHARS) return undefined;
    try {
      return t("compact_episode", { from: covered + 1, until: covered + count, excerpt });
    } catch {
      return undefined;
    }
  };

  const sliceChars = talk.slice(startIdx, startIdx + maxTake * 2).reduce((n, m) => n + m.text.length, 0);
  let takePairs = maxTake;
  let prompt = sliceChars <= MAX_COMPACT_EXCERPT_CHARS ? buildPrompt(takePairs) : undefined;
  if (!prompt) {
    const one = buildPrompt(1);
    if (!one) return undefined;
    let lo = 1, hi = maxTake;
    prompt = one;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = buildPrompt(mid);
      if (candidate) ((lo = mid), (prompt = candidate));
      else hi = mid - 1;
    }
    takePairs = lo;
  }

  try {
    const clean = (
      await compact([
        { role: "system", text: t("compact_rules", { language: langName }) },
        { role: "user", text: prompt },
      ])
    ).trim();
    if (!clean) return undefined;
    return { depth: 1, from: covered, until: covered + takePairs, text: clean };
  } catch (error) {
    if (signal.aborted) throw error;
    // A failed compaction never blocks or loses the story turn.
    return undefined;
  }
}

/** Condenses an oversized visible backlog (e.g. a silent actor in narrator-cast) while keeping recent beats verbatim. */
export async function compactBacklog(params: {
  entries: readonly string[];
  compactAt: number;
  signal: AbortSignal;
  language: string;
  t: (key: string, values?: Record<string, string | number>) => string;
  compact: (messages: Message[]) => Promise<string>;
}): Promise<string> {
  const { entries, compactAt, signal, language, t, compact } = params;
  const joined = entries.join("\n\n");
  if (entries.length < 4 || joined.length < compactAt) return joined;
  const take = Math.max(1, Math.min(entries.length - KEEP_RECENT_PAIRS, Math.ceil(entries.length * 0.6)));
  const excerpt = entries.slice(0, take).map(sanitizeCompactionText).filter(Boolean).join("\n\n");
  if (!excerpt || excerpt.length > MAX_COMPACT_EXCERPT_CHARS) return joined;
  const langName = new Intl.DisplayNames("en", { type: "language" }).of(language) ?? language;
  try {
    const prompt = t("compact_episode", { from: 1, until: take, excerpt });
    const clean = (
      await compact([
        { role: "system", text: t("compact_rules", { language: langName }) },
        { role: "user", text: prompt },
      ])
    ).trim();
    if (!clean) return joined;
    return `${t("summary_prefix", { summary: clean })}\n\n${entries.slice(take).join("\n\n")}`;
  } catch (error) {
    if (signal.aborted) throw error;
    return joined;
  }
}

/** Builds the Story summary side-panel card when at least one immutable episode summary exists. */
export function summaryPanelBlocks(stored: readonly StoredSummary[]) {
  const covering = selectCoveringSummaries(stored);
  if (covering.length === 0) return [];
  const turns = covering.at(-1)!.until;
  return [
    {
      place: "panel" as const,
      block: {
        type: "card" as const,
        title: { key: "summary_title" },
        text: covering.map((ep) => ep.text).join("\n\n"),
        rows: [{ name: { key: "summary_covered" }, value: { key: "summary_turns", values: { count: turns } } }],
      },
    },
  ];
}
