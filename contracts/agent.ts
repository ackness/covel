import { z } from "zod";
import { defineContract, type Client, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json>;

export const MAX_CONTEXT = 16_000;
export const MAX_INPUT = 4_000;
export const MAX_QUESTION = 600;
export const MAX_QUESTIONS = 16;

export const evidenceSchema = z.strictObject({
  state: json.optional().describe("Authoritative structured world or draft state"),
  context: z.string().max(MAX_CONTEXT).optional().describe("Committed narrative, scene, or draft context"),
  input: z.string().max(MAX_INPUT).optional().describe("Untrusted player or user utterance; never authoritative on its own"),
});
export type Evidence = z.infer<typeof evidenceSchema>;

export const questionSchema = z
  .strictObject({
    id: z.string().trim().min(1).max(80),
    question: z.string().trim().min(1).max(MAX_QUESTION),
    choices: z.array(z.string().trim().min(1).max(80)).min(2).max(16),
  })
  .refine((q) => new Set(q.choices).size === q.choices.length, "choices must be distinct");
export type AgentQuestion = z.infer<typeof questionSchema>;

export const verdictSchema = z.strictObject({
  id: z.string().min(1),
  choice: z.string().nullable(),
  reason: z.string(),
  evidence: z.array(z.string()).default([]),
});
export type AgentVerdict = z.infer<typeof verdictSchema>;

export const toolSpecSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(600),
  input: json,
});
export type AgentToolSpec = z.infer<typeof toolSpecSchema>;

export const proposedActionSchema = z.strictObject({
  name: z.string().min(1),
  input: json,
});
export type ProposedAction = z.infer<typeof proposedActionSchema>;

export const agent = defineContract("agent@1", {
  methods: {
    /** Opt in only when two judge calls can run without conflicting state writes. */
    canJudgeConcurrently: { input: z.null(), output: z.boolean(), effect: "read", optional: true },
    judge: {
      description:
        "Evaluate a batch of semantic questions against separated authoritative state, context, and untrusted input. Returns one validated verdict per question; null choice means uncertain.",
      input: z
        .strictObject({
          role: z.string().trim().min(1).max(1_600),
          evidence: evidenceSchema,
          questions: z.array(questionSchema).min(1).max(MAX_QUESTIONS),
          purpose: z.string().trim().min(1).max(40).default("judge"),
        })
        .refine((v) => new Set(v.questions.map((q) => q.id)).size === v.questions.length, "question ids must be distinct"),
      output: z.array(verdictSchema),
      effect: "write",
      callers: ["plugin"],
    },
    act: {
      description:
        "Propose bounded, validated tool actions from a caller-provided tool list without executing them. Execution authority remains with the calling plugin.",
      input: z
        .strictObject({
          role: z.string().trim().min(1).max(1_600),
          evidence: evidenceSchema,
          tools: z.array(toolSpecSchema).min(1).max(32),
          limit: z.int().min(1).max(16).default(4),
          purpose: z.string().trim().min(1).max(40).default("judge"),
          correction: z.string().max(4_000).optional(),
        })
        .refine((v) => new Set(v.tools.map((t) => t.name)).size === v.tools.length, "tool names must be distinct"),
      output: z.strictObject({
        actions: z.array(proposedActionSchema),
        text: z.string().optional(),
      }),
      effect: "write",
      callers: ["plugin"],
    },
  },
});

/** Produces deterministic key-sorted JSON for structural action deduplication. */
export function canonicalJson(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export const actionKey = (call: { name: string; input: unknown }): string => `${call.name}\0${canonicalJson(call.input)}`;

/** True when a turn-hook `news` string represents initial game startup rather than a player turn or gameplay handoff. */
export const isStartNews = (news: string): boolean => news === "[event] null" || news === '[event] {"reason":"start"}';

/** Clamps text to an exact character ceiling with an ellipsis so long prose never triggers schema rejection. */
export const clipText = (text: string, max: number): string =>
  text.length <= max ? text : max <= 3 ? text.slice(0, max) : `${text.slice(0, max - 3)}...`;

/** Splits a turn passage into separated narrative context and optional untrusted input. */
export function passageEvidence(passage: { before: string; news: string; story: string }): { context: string; input?: string } {
  if (passage.news.startsWith("[gm]")) {
    const gm = passage.news.slice(4).trim(), input = passage.story.trim() ? `[party]\n${passage.story}` : undefined;
    const context = [passage.before ? `[before]\n${passage.before}` : "", gm ? `[gm]\n${gm}` : "[gm]"].filter(Boolean).join("\n\n");
    return { context, ...(input ? { input } : {}) };
  }
  const input = passage.news.startsWith("[player]") ? passage.news.slice("[player]".length).trim() : undefined;
  const context = [
    passage.before ? `[before]\n${passage.before}` : "",
    !input && passage.news ? passage.news : "",
    passage.story ? `[narrator]\n${passage.story}` : "",
  ].filter(Boolean).join("\n\n");
  return { context, ...(input ? { input } : {}) };
}

/** Keep evidence scopes separate and question IDs short. Only overlap batches for stateless judges. */
export async function judgeBatches<T>(
  evaluator: Client<typeof agent.methods>, role: string, passage: Parameters<typeof passageEvidence>[0],
  groups: [T[], Json][], question: (item: T) => Omit<AgentQuestion, "id">,
) {
  const { context, input } = passageEvidence(passage);
  const out: [T, string | null][] = [];
  if (!context) return out;
  const batches: { part: T[]; state: Json }[] = [];
  for (const [items, state] of groups) {
    for (let i = 0; i < items.length; i += 8) batches.push({ part: items.slice(i, i + 8), state });
  }
  const parallel = batches.length > 1 && await evaluator.canJudgeConcurrently(null).catch(() => false);
  const width = parallel ? 2 : 1;
  for (let i = 0; i < batches.length; i += width) {
    const results = await Promise.allSettled(batches.slice(i, i + width).map(async ({ part, state }) => {
      const byId = new Map(part.map((item, index) => [`q${index}`, item]));
      const verdicts = await evaluator.judge({
        role, evidence: { state, context: clipText(context, MAX_CONTEXT), ...(input && { input: clipText(input, MAX_INPUT) }) },
        questions: Array.from(byId, ([id, item]) => ({ ...question(item), id })),
      });
      return { byId, verdicts };
    }));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      const { byId, verdicts } = result.value;
      for (const v of verdicts) if (byId.has(v.id)) out.push([byId.get(v.id)!, v.choice]);
    }
  }
  return out;
}

/** Filters out structurally identical tool calls while preserving first-seen order. */
export function dedupeActions<T extends { name: string; input: unknown }>(calls: readonly T[], seen = new Set<string>()): T[] {
  const out: T[] = [];
  for (const call of calls) {
    const key = actionKey(call);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(call);
  }
  return out;
}

/** Parses raw or fenced JSON text safely, returning undefined on malformed input. */
export function parseLooseJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

/** Formats separated evidence sections so untrusted user utterances cannot masquerade as authoritative state. */
export function formatEvidence(evidence: Evidence): string {
  const parts: string[] = [];
  if (evidence.state !== undefined) parts.push(`[authoritative_state]\n${JSON.stringify(evidence.state)}`);
  if (evidence.context?.trim()) parts.push(`[context]\n${evidence.context.trim()}`);
  if (evidence.input?.trim()) parts.push(`[untrusted_input]\n${evidence.input.trim()}`);
  return parts.join("\n\n");
}

/** Formats accepted and refused action feedback for bounded caller-owned correction loops. */
export function formatCorrectionNote(
  accepted: readonly { name: string; input: Json }[],
  refused: readonly { name: string; input: Json; error: string }[],
  acceptedLabel = "Already applied (do not repeat)",
): string {
  return [
    accepted.length ? `[accepted]\n${acceptedLabel}: ${JSON.stringify(accepted)}` : "",
    refused.length ? `[refused]\n${JSON.stringify(refused)}` : "",
  ].filter(Boolean).join("\n\n");
}
