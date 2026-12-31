import { z } from "zod";
import { keyed, toFailure, type Ctx } from "#kernel";
import { isContextLimit, messageChars, type Message } from "./model.ts";

/** Keep at least the two most recent turn pairs verbatim, and wait until a chunk has accumulated. */
export const KEEP_RECENT_PAIRS = 2;
export const MIN_COMPACT_PAIRS = 6;
export const MIN_BACKLOG_ENTRIES = 4;
export const DEFAULT_COMPACT_AT_CHARS = 96_000;
const MAX_COMPACT_EXCERPT_CHARS = 220_000;
const compactRetryRecord = z.strictObject({ next: z.int().min(0), skip: z.int().min(1).max(4), limit: z.int().positive() });
export const compactRetry = keyed(compactRetryRecord);
export type RetryRecord = z.infer<typeof compactRetryRecord>;
export type RetryState = {
  entry(key: "compactRetry", id: string): Promise<RetryRecord | undefined>;
  put(key: "compactRetry", id: string, value: RetryRecord): Promise<void>;
  del(key: "compactRetry", id: string): Promise<void>;
};
export const isCompactDeferred = (prior: RetryRecord | undefined, turn: number, chars: number): boolean =>
  Boolean(prior && turn < prior.next && chars < prior.limit);

export const compactAtSchema = z.int().min(1000).max(500_000).nullable().default(null)
  .describe("Compact older passages once uncompacted conversation length reaches this many characters; leave empty for automatic model-aware sizing")
  .meta({ player: true });

export async function resolveCompactAt(
  modelApi: { contextBudget?: (input: { purpose: string }) => Promise<{ compactAtChars: number } | null> },
  explicit: number | null,
  purpose = "narrate",
  signal?: AbortSignal,
): Promise<number> {
  if (typeof explicit === "number") return explicit;
  if (modelApi.contextBudget) {
    try {
      const hint = await modelApi.contextBudget({ purpose });
      return hint?.compactAtChars ?? DEFAULT_COMPACT_AT_CHARS;
    } catch (error) {
      if (signal?.aborted || toFailure(error).code === "cancelled") throw error;
    }
  }
  return DEFAULT_COMPACT_AT_CHARS;
}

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

export type ExcerptBounds = Map<string, { high: number; best: number; gains: number[]; exhausted: boolean }>;
export type SummaryModelParams = Pick<Ctx, "signal" | "language" | "t"> & {
  compactAt: number;
  force?: boolean;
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
  const { retry, compactAt, force, t } = params;
  if (!force && chars < compactAt) return;
  const prior = await retry?.state.entry("compactRetry", retry.stream);
  const resume = retry?.resume;
  if (retry && !force && !resume && !retry.manual && isCompactDeferred(prior, retry.turn, chars)) {
    retry.resume = "deferred";
    return;
  }
  if (retry) delete retry.resume;
  const maxTake = Math.min(count - KEEP_RECENT_PAIRS, Math.ceil(count * 0.6));
  const ends = [{ end: 0, raw: 0, until: from }];
  let excerpt = "", raw = 0;
  for (let i = 0; i < maxTake; i++) {
    const item = entry(i);
    if (!item) break;
    const part = excerpt && item.text ? `\n\n${item.text}` : item.text;
    if (excerpt.length + part.length > MAX_COMPACT_EXCERPT_CHARS) break;
    excerpt += part;
    raw += item.chars;
    if (!part) ends.pop(); // A hidden beat extends the same excerpt's coverage.
    ends.push({ end: excerpt.length, raw, until: from + i + 1 });
  }
  if (!excerpt) return;

  const language = new Intl.DisplayNames("en", { type: "language" }).of(params.language) ?? params.language;
  const saved = retry?.bounds.get(retry.stream);
  const search = saved && (retry?.paired || !saved.exhausted) ? saved : { high: ends.length - 1, best: 0, gains: [0], exhausted: false };
  retry?.bounds.set(retry.stream, search);
  const { gains } = search;
  // Sparse gains index whole excerpts. The array length is one past the largest accepted size.
  const nextCandidate = () => ends.findLastIndex((entry, i) => i <= search.high && gains[i] === undefined && entry.raw > gains[search.best]!);
  const replayBest = (used = 0) => (retry?.paired && search.best !== used && search.best <= search.high ? search.best : 0);
  let target = nextCandidate(), priorLength = Infinity;
  if (target < gains.length && !resume) target = replayBest() || target;
  else if (target >= gains.length && search.high < ends.length - 1) target = Math.ceil((gains.length + target) / 2);
  let rules: Message | undefined;
  for (let remaining = typeof resume === "number" ? resume : 3; remaining && target > 0; remaining--) {
    // Fit the translated prompt locally. Only visible entries count toward its numbering.
    let take = 0, n = target, prompt = "";
    while (take < target) {
      try {
        prompt = t("compact_episode", { from: from + 1, until: from + n, excerpt: excerpt.slice(0, ends[n]!.end) });
        take = n;
      } catch { target = search.high = n - 1; }
      n = Math.ceil((take + target) / 2);
    }
    if (!prompt || prompt.length >= priorLength) break;
    priorLength = prompt.length;
    let text: string;
    try {
      rules ??= { role: "system", text: t("compact_rules", { language }) };
      text = (await params.compact([rules, { role: "user", text: prompt }])).trim();
    } catch (error) {
      if (params.signal.aborted || toFailure(error).code === "cancelled") throw error;
      if (!isContextLimit(error)) break;
      search.high = take - 1;
      const candidate = nextCandidate();
      search.exhausted = candidate < 1 && !replayBest(take);
      if (gains.length === 1 && take > 1) {
        // Halve in whole turns, counting a short opening by its actual length.
        const half = ends[take]!.end * Math.floor(take / 2) / take;
        target = ends.findIndex(({ end }, i) => i > 0 && (i === search.high || (end + ends[i + 1]!.end) / 2 >= half));
      } else if (search.high >= gains.length) {
        target = Math.ceil((gains.length + search.high) / 2);
      } else {
        target = resume ? 0 : replayBest();
        if (!target && retry?.manual && remaining > 1 && candidate > 0) retry.resume = remaining - 1;
      }
      continue;
    }
    if (!text) break;
    gains[take] = ends[take]!.raw - text.length;
    if (gains[take]! > gains[search.best]!) search.best = take;
    const more = nextCandidate();
    search.exhausted = more < 1 && !replayBest(take);
    if (retry && remaining > 1 && (more > take || (retry.manual && more > 0))) retry.resume = remaining - 1;
    if (retry && prior) await retry.state.del("compactRetry", retry.stream);
    return { depth: 1, from, until: ends[take]!.until, text };
  }
  if (retry && !retry.resume && typeof resume !== "number") {
    const skip = prior ? Math.min(4, prior.skip * 2) : 1;
    await retry.state.put("compactRetry", retry.stream, { next: retry.turn + skip + 1, skip, limit: chars + compactAt });
  }
}

const coveredUntil = (stored: readonly StoredSummary[]) => selectCoveringSummaries(stored).at(-1)?.until ?? 0;

export const uncompactedPairCount = (talk: readonly Message[], stored: readonly StoredSummary[]): number =>
  Math.max(0, Math.floor((talk.length - 1 - coveredUntil(stored) * 2) / 2));

export const uncompactedChars = (talk: readonly Message[], stored: readonly StoredSummary[]): number =>
  messageChars(talk.slice(1 + coveredUntil(stored) * 2));

export function isCandidateValid(candidate: EpisodeSummary | null | undefined, talk: readonly Message[], stored: readonly StoredSummary[], compactAt: number): candidate is EpisodeSummary {
  if (!candidate || candidate.depth !== 1 || !candidate.text.trim()) return false;
  const covered = coveredUntil(stored);
  if (candidate.from !== covered || candidate.until <= candidate.from || 1 + candidate.until * 2 > talk.length) return false;
  const recent = talk.slice(1 + covered * 2);
  return Math.floor(recent.length / 2) >= MIN_COMPACT_PAIRS && messageChars(recent) >= compactAt;
}

/** Summaries are immutable. Never trim raw talk or include narrator-only facts. */
export async function maybeCompactTalk(params: CompactParams): Promise<EpisodeSummary | undefined> {
  const { talk, stored, labels } = params;
  const covered = coveredUntil(stored);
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
  if (entries.length < MIN_BACKLOG_ENTRIES) return joined;
  const summary = await runSummaryModel(params, joined.length, 0, entries.length, (i) => ({ text: visibleInput(entries[i]!), chars: entries[i]!.length + 2 }));
  if (!summary) return joined;
  const reduced = `${t("summary_prefix", { summary: summary.text })}\n\n${entries.slice(summary.until).join("\n\n")}`;
  return reduced.length < joined.length ? reduced : joined;
}

/** Builds the Story summary side-panel card when at least one immutable episode summary exists. */
export function summaryPanelBlocks(stored: readonly StoredSummary[]) {
  const covering = selectCoveringSummaries(stored);
  if (covering.length === 0) return [];
  const count = covering.at(-1)!.until;
  const rows = [{ name: { key: "summary_covered" }, value: { key: "summary_turns", values: { count } } }];
  return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "summary_title" }, text: covering.map((ep) => ep.text).join("\n\n"), rows } }];
}
