import { z } from "zod";
import { keyed, type Ctx } from "#kernel";
import { isContextLimit, messageChars, type Message } from "./model.ts";

/** Keep at least the two most recent turn pairs verbatim, and wait until a chunk has accumulated. */
export const KEEP_RECENT_PAIRS = 2;
export const MIN_COMPACT_PAIRS = 6;
const MAX_COMPACT_EXCERPT_CHARS = 220_000;
export const compactRetry = keyed(z.strictObject({ next: z.int().min(0), skip: z.int().min(1).max(4), limit: z.int().positive() }));
export type RetryState = Pick<Ctx<{}, { compactRetry: typeof compactRetry }>["state"], "entry" | "put" | "del">;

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

/** Both summaries and history search exclude private facts and internal events. */
export function visibleInput(text: string): string {
  const clean = text.split("\n\n[facts]\n", 1)[0]!.trim();
  return clean.startsWith("[event]") ? "" : clean;
}

/** Normalizes stored summaries (handling legacy `{ upTo }` snapshots alongside immutable episodes). */
export function normalizeSummaries(stored: readonly StoredSummary[]): EpisodeSummary[] {
  const episodes = stored.filter((s): s is EpisodeSummary => "from" in s && s.until > s.from);
  // A legacy snapshot must include the system prompt and at least one complete pair.
  const legacy = stored.findLast((s) => "upTo" in s && s.upTo >= 3);
  if (legacy && "upTo" in legacy) episodes.unshift({ depth: 1, from: 0, until: Math.floor((legacy.upTo - 1) / 2), text: legacy.text });
  return episodes;
}

/** Keep non-overlapping episodes in chronological order. */
export function selectCoveringSummaries(stored: readonly StoredSummary[]): EpisodeSummary[] {
  const all = normalizeSummaries(stored);
  if (all.length < 2) return all;
  // Deeper, longer summaries win at the same start. Keep the latest on exact ties.
  all.reverse().sort((a, b) => a.from - b.from || b.depth - a.depth || b.until - a.until);
  const chosen: EpisodeSummary[] = [];
  for (const episode of all) {
    if (episode.from >= (chosen.at(-1)?.until ?? 0)) chosen.push(episode);
  }
  return chosen;
}

/** One message pair per immutable episode keeps earlier prompt prefixes byte-identical. */
export function buildCompactedMessages(
  talk: readonly Message[],
  stored: readonly StoredSummary[],
  format: { prefix: (ep: EpisodeSummary) => string; ack: string },
): Message[] {
  const covering = selectCoveringSummaries(stored);
  if (covering.length === 0 || talk.length === 0) return [...talk];
  const summaries = covering.flatMap<Message>((ep) => [
    { role: "user", text: format.prefix(ep) },
    { role: "assistant", text: format.ack },
  ]);
  return [talk[0]!, ...summaries, ...talk.slice(1 + covering.at(-1)!.until * 2)];
}

export type ExcerptBounds = Map<string, { accepted: number; high: number; shorter?: number; exhausted: boolean }>;
export type SummaryModelParams = Pick<Ctx, "signal" | "language" | "t"> & {
  compactAt: number;
  retry?: { state: RetryState; stream: string; turn: number; bounds: ExcerptBounds; paired: boolean; manual?: boolean; resume?: "deferred" | number };
  compact: (messages: Message[]) => Promise<string>;
};

export type CompactParams = SummaryModelParams & {
  talk: readonly Message[];
  stored: readonly StoredSummary[];
  labels?: { user?: string; assistant?: string };
};

/** Freeze a prefix of whole turns or visible beats. Keep the two newest entries verbatim. */
async function runSummaryModel(
  params: SummaryModelParams, chars: number, from: number, count: number, entry: (i: number) => { text: string; chars: number } | undefined,
): Promise<EpisodeSummary | undefined> {
  const { retry, compactAt, t } = params;
  if (chars < compactAt) return;
  const prior = await retry?.state.entry("compactRetry", retry.stream);
  const resume = retry?.resume;
  if (retry && !resume && !retry.manual && prior && retry.turn < prior.next && chars < prior.limit) {
    retry.resume = "deferred";
    return;
  }
  if (retry) delete retry.resume;
  const maxTake = Math.min(count - KEEP_RECENT_PAIRS, Math.ceil(count * 0.6));
  const ends: number[] = [];
  let excerpt = "";
  for (let i = 0; i < maxTake; i++) {
    const item = entry(i);
    if (!item) break;
    const part = excerpt && item.text ? `\n\n${item.text}` : item.text;
    if (excerpt.length + part.length > MAX_COMPACT_EXCERPT_CHARS) break;
    excerpt += part;
    ends.push(excerpt.length);
  }
  if (!excerpt) return;

  const language = new Intl.DisplayNames("en", { type: "language" }).of(params.language) ?? params.language;
  const first = ends.findIndex(Boolean) + 1;
  const saved = retry?.bounds.get(retry.stream);
  const pending = saved && saved.high >= first && (saved.accepted < saved.high || (retry?.paired && saved.accepted === saved.high));
  let { accepted = 0, shorter } = pending ? saved : {};
  // Two summaries must fit together. A retry may need the other stream's last success again.
  const low = Math.max(first, retry?.paired && !resume ? accepted : accepted + 1);
  let high = pending ? saved.high : saved?.shorter ?? ends.length;
  let target = pending ? Math.ceil((low + high) / 2) : high;
  let priorLength = Infinity;
  for (let remaining = typeof resume === "number" ? resume : 3; remaining && low <= high; remaining--) {
    // Fit the translated template locally before asking the model.
    let take = low - 1, n = target, prompt = "";
    while (take < target) {
      try {
        prompt = t("compact_episode", { from: from + 1, until: from + n, excerpt: excerpt.slice(0, ends[n - 1]) });
        take = n;
      } catch { target = high = n - 1; }
      n = Math.ceil((take + target) / 2);
    }
    if (!prompt || prompt.length >= priorLength) break;
    priorLength = prompt.length;
    let text: string;
    try {
      text = (await params.compact([
        { role: "system", text: t("compact_rules", { language }) },
        { role: "user", text: prompt },
      ])).trim();
    } catch (error) {
      if (params.signal.aborted) throw error;
      if (!isContextLimit(error)) break;
      high = ends.indexOf(ends[take - 1]!); // Hidden beats can share the same visible endpoint.
      retry?.bounds.set(retry.stream, { accepted, high, shorter, exhausted: high < first });
      if (retry?.manual && remaining > 1 && high < low && shorter) retry.resume = remaining - 1;
      target = Math.ceil((low + high) / 2);
      if (!accepted && take > 1) {
        // Halve in whole turns, counting a short opening by its actual length.
        const half = ends[take - 1]! * Math.floor(take / 2) / take;
        const split = ends.findIndex((end) => end >= half);
        const nearest = !ends[split - 1] || ends[split]! - half < half - ends[split - 1]! ? split + 1 : split;
        target = Math.min(high, nearest);
      }
      continue;
    }
    if (!text) break;
    // Compare with the raw turn the story would regain, excluding summary-only labels.
    const covered = ends.lastIndexOf(ends[take - 1]!) + 1;
    const previous = ends.indexOf(ends[take - 1]!);
    if (previous !== accepted) shorter = previous >= first && text.length > entry(previous)!.chars ? previous : undefined;
    retry?.bounds.set(retry.stream, { accepted: covered, high, shorter, exhausted: covered >= high });
    if (retry && remaining > 1 && (covered < high || (retry.manual && shorter))) retry.resume = remaining - 1;
    if (retry && prior) await retry.state.del("compactRetry", retry.stream);
    return { depth: 1, from, until: from + take, text };
  }
  if (retry && !retry.resume && typeof resume !== "number") {
    const skip = prior ? Math.min(4, prior.skip * 2) : 1;
    await retry.state.put("compactRetry", retry.stream, { next: retry.turn + skip + 1, skip, limit: chars + compactAt });
  }
}

/** Summaries are immutable. Never trim raw talk or include narrator-only facts. */
export async function maybeCompactTalk(params: CompactParams): Promise<EpisodeSummary | undefined> {
  const { talk, stored, labels } = params;
  const covered = selectCoveringSummaries(stored).at(-1)?.until ?? 0;
  const recent = talk.slice(1 + covered * 2);
  const pairs = Math.floor(recent.length / 2);
  if (pairs < MIN_COMPACT_PAIRS) return;
  return runSummaryModel(params, messageChars(recent), covered, pairs, (i) => {
    const input = recent[i * 2]!, reply = recent[i * 2 + 1]!;
    if (input.role !== "user" || reply.role !== "assistant") return;
    const user = visibleInput(input.text);
    const action = user ? `${labels?.user ?? "Player"}: ${user}\n\n` : "";
    return { text: `${action}${labels?.assistant ?? "Story"}: ${reply.text}`, chars: input.text.length + reply.text.length };
  });
}

/** Condenses only the beats visible to a silent actor. */
export async function compactBacklog(params: SummaryModelParams & { entries: readonly string[] }): Promise<string> {
  const { entries, t } = params;
  const joined = entries.join("\n\n");
  if (entries.length < 4) return joined;
  const summary = await runSummaryModel(params, joined.length, 0, entries.length, (i) => ({ text: visibleInput(entries[i]!), chars: entries[i]!.length + 2 }));
  if (!summary) return joined;
  const reduced = `${t("summary_prefix", { summary: summary.text })}\n\n${entries.slice(summary.until).join("\n\n")}`;
  return reduced.length < joined.length ? reduced : joined;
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
