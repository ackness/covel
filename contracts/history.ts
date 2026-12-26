import { z } from "zod";
import { defineContract } from "#kernel";
import { episodeSummarySchema, selectCoveringSummaries, stripFacts, type StoredSummary } from "./compaction.ts";
import type { Message } from "./model.ts";

const MAX_EXPAND_SPAN = 20;
const MAX_SNIPPET_CHARS = 240;
const MAX_PLAYER_CHARS = 120;

export const historyHitSchema = z.object({
  turn: z.int().min(0),
  score: z.number(),
  player: z.string().optional(),
  snippet: z.string(),
});

export const historyTurnSchema = z.object({
  turn: z.int().min(0),
  player: z.string().optional(),
  story: z.string(),
});

export const history = defineContract("history@1", {
  methods: {
    search: {
      description: "Search player-visible story turns on the active branch and list frozen episode summaries.",
      input: z.object({
        query: z.string().max(200).default(""),
        limit: z.int().min(1).max(50).default(20),
        cursor: z.int().min(0).default(0),
      }),
      output: z.object({
        totalTurns: z.int().min(0),
        episodes: z.array(episodeSummarySchema),
        totalHits: z.int().min(0),
        nextCursor: z.int().min(0).nullable(),
        hits: z.array(historyHitSchema),
      }),
      effect: "read",
      callers: ["player"],
    },
    expand: {
      description: "Expand a bounded range of verbatim player-visible turns [from, until) on the active branch.",
      input: z
        .object({
          from: z.int().min(0),
          until: z.int().min(1),
        })
        .refine((v) => v.until > v.from && v.until - v.from <= MAX_EXPAND_SPAN, `Range must be 1..${MAX_EXPAND_SPAN} turns`),
      output: z.object({
        totalTurns: z.int().min(0),
        from: z.int().min(0),
        until: z.int().min(0),
        turns: z.array(historyTurnSchema),
      }),
      effect: "read",
      callers: ["player"],
    },
  },
});

export type HistoryTurn = z.infer<typeof historyTurnSchema>;

const PLAYER_PREFIX = /^\[(?:player|gm|spectator)\]\s*/i;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_RUN = /[\p{L}\p{N}]+/gu;

/** Extracts player-visible prompt text, hiding narrator-only `[facts]` and internal `[event]` JSON payloads. */
export function projectPlayerPrompt(raw: string): string | undefined {
  const clean = stripFacts(raw).trim();
  if (!clean || clean.startsWith("[event]")) return undefined;
  const text = clean.replace(PLAYER_PREFIX, "").trim();
  return text || undefined;
}

/** Projects a standard narrator `talk` array (system + user/assistant pairs) into player-visible turns. */
export function projectTalkTurns(talk: readonly Message[], startTurn = 0): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  const startIdx = startTurn === 0 && talk[0]?.role === "system" ? 1 : 0;
  for (let i = startIdx, turn = startTurn; i + 1 < talk.length; i += 2, turn++) {
    const user = talk[i]!, assistant = talk[i + 1]!;
    if (user.role !== "user" || assistant.role !== "assistant") continue;
    const player = projectPlayerPrompt(user.text);
    turns.push({ turn, ...(player ? { player } : {}), story: assistant.text });
  }
  return turns;
}

/** Tokenizes multilingual text (Unicode NFKC, Latin/Cyrillic words, CJK bigrams + optional single-char unigrams). */
export function tokenizeMultilingual(raw: string, includeSingleCjk = false): string[] {
  const norm = raw.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];
  for (const m of norm.matchAll(CJK_RUN)) {
    const run = m[0];
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
      if (includeSingleCjk) for (const ch of run) tokens.push(ch);
    }
  }
  const nonCjk = norm.replace(CJK_RUN, " ");
  for (const m of nonCjk.matchAll(WORD_RUN)) tokens.push(m[0]);
  return tokens;
}

function makeSnippet(text: string, queryNorm: string, terms: readonly string[]): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  const lower = clean.normalize("NFKC").toLowerCase();
  let hit = queryNorm ? lower.indexOf(queryNorm) : -1;
  if (hit < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
    }
  }
  const start = hit > 40 ? Math.max(0, hit - 60) : 0;
  const slice = clean.slice(start, start + MAX_SNIPPET_CHARS);
  return `${start > 0 ? "..." : ""}${slice}${start + MAX_SNIPPET_CHARS < clean.length ? "..." : ""}`;
}

/** Searches projected player-visible turns using BM25-style multilingual scoring + exact phrase boost. */
export function searchHistoryTurns(
  turns: readonly HistoryTurn[],
  storedSummaries: readonly StoredSummary[],
  input: { query: string; limit: number; cursor: number },
) {
  const episodes = selectCoveringSummaries(storedSummaries).map(({ depth, from, until, text }) => ({ depth, from, until, text }));
  const qRaw = input.query.trim();
  if (!qRaw) {
    return { totalTurns: turns.length, episodes, totalHits: 0, nextCursor: null, hits: [] };
  }
  const qNorm = qRaw.normalize("NFKC").toLowerCase();
  const qTerms = [...new Set(tokenizeMultilingual(qRaw))];
  const qTermSet = new Set(qTerms);
  const hasSingleCjk = qTerms.some((t) => {
    CJK_RUN.lastIndex = 0;
    return t.length === 1 && CJK_RUN.test(t);
  });
  CJK_RUN.lastIndex = 0;

  // Compute document token frequencies and corpus DF in one pass.
  const docs: { turn: HistoryTurn; len: number; tf: Map<string, number>; exact: boolean }[] = [];
  const df = new Map<string, number>();
  let totalLen = 0;
  for (const turn of turns) {
    const combined = turn.player ? `${turn.player}\n${turn.story}` : turn.story;
    const norm = combined.normalize("NFKC").toLowerCase();
    const exact = norm.includes(qNorm);
    const toks = tokenizeMultilingual(combined, hasSingleCjk);
    totalLen += toks.length;
    let tf: Map<string, number> | undefined;
    if (qTermSet.size > 0) {
      for (const tok of toks) {
        if (!qTermSet.has(tok)) continue;
        tf ??= new Map();
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
    }
    if (exact || (tf && tf.size > 0)) {
      if (tf) for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
      docs.push({ turn, len: Math.max(1, toks.length), tf: tf ?? new Map(), exact });
    }
  }

  const N = Math.max(1, turns.length);
  const avgLen = Math.max(1, totalLen / N);
  const k1 = 1.2, b = 0.75;
  const scored = docs
    .map(({ turn, len, tf, exact }) => {
      let score = exact ? 4 : 0;
      for (const term of qTerms) {
        const f = tf.get(term) ?? 0;
        if (f === 0) continue;
        const n = df.get(term) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avgLen)));
      }
      return { turn, score: Math.round(score * 1000) / 1000 };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score || b.turn.turn - a.turn.turn);

  const page = scored.slice(input.cursor, input.cursor + input.limit);
  const nextCursor = input.cursor + page.length < scored.length ? input.cursor + page.length : null;
  const clipPlayer = (s?: string) => (!s ? undefined : s.length <= MAX_PLAYER_CHARS ? s : `${s.slice(0, MAX_PLAYER_CHARS - 3)}...`);
  return {
    totalTurns: turns.length,
    episodes,
    totalHits: scored.length,
    nextCursor,
    hits: page.map(({ turn, score }) => ({
      turn: turn.turn,
      score,
      ...(turn.player ? { player: clipPlayer(turn.player) } : {}),
      snippet: makeSnippet(turn.story || turn.player || "", qNorm, qTerms),
    })),
  };
}

/** Shared `history@1` provider for all standard `talk` + `summary` narrators using O(range) `state.slice` for expand. */
export function talkHistoryMethods() {
  type HistCtx = {
    state: {
      get(key: "talk"): Promise<Message[]>;
      get(key: "summary"): Promise<StoredSummary[]>;
      len(key: "talk"): Promise<number>;
      slice(key: "talk", start?: number, end?: number): Promise<Message[]>;
    };
  };
  return {
    async search(input: { query: string; limit: number; cursor: number }, ctx: HistCtx) {
      const [talk, summaries] = await Promise.all([ctx.state.get("talk"), ctx.state.get("summary")]);
      return searchHistoryTurns(projectTalkTurns(talk), summaries, input);
    },
    async expand({ from, until }: { from: number; until: number }, ctx: HistCtx) {
      const talkLen = await ctx.state.len("talk");
      const totalTurns = talkLen > 1 ? Math.floor((talkLen - 1) / 2) : 0;
      const start = Math.min(from, totalTurns);
      const end = Math.min(until, totalTurns);
      if (end <= start) return { totalTurns, from: start, until: start, turns: [] };
      const sliced = await ctx.state.slice("talk", 1 + start * 2, 1 + end * 2);
      return { totalTurns, from: start, until: end, turns: projectTalkTurns(sliced, start) };
    },
  };
}
