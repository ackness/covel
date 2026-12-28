import { z } from "zod";
import { definePlugin, every, fail, toFailure, type Ctx, type Json } from "#kernel";
import { agent, dedupeActions, formatEvidence, parseLooseJson, type AgentQuestion, type AgentToolSpec, type AgentVerdict, type ProposedAction } from "#contracts/agent";
import { model, type Message } from "#contracts/model";

const SUBMIT_TOOL = "submit_verdicts";
const MAX_REASON = 240;
const MAX_EVIDENCE_ITEMS = 6;
const MAX_EVIDENCE_LEN = 160;

const rawVerdictSchema = z.object({
  id: z.string().trim().min(1),
  choice: z.string().trim().nullable(),
  reason: z.string().default(""),
  evidence: z.array(z.string()).default([]),
});
const rawBatchSchema = z.object({ verdicts: z.array(rawVerdictSchema) });
const submitToolSchema = z.toJSONSchema(rawBatchSchema, { io: "input" }) as Json;

const uses = { models: every(model) };
type C = Ctx<typeof uses>;

const isAbort = (ctx: C, error: unknown) =>
  ctx.signal.aborted || toFailure(error).code === "cancelled" || (error instanceof Error && error.name === "AbortError");
const cleanProse = (text: string) => text.trim().replace(/[.!?]+$/, "").toLowerCase();
const isBareProse = (res: { text: string; toolCalls: readonly unknown[] }) => {
  const clean = cleanProse(res.text);
  return res.toolCalls.length === 0 && Boolean(clean && clean !== "none");
};
const uncertain = (questions: readonly AgentQuestion[], reason = ""): AgentVerdict[] =>
  questions.map((q) => ({ id: q.id, choice: null, reason, evidence: [] }));

function parseToolPayload(raw: Json): { ok: true; value: Json } | { ok: false } {
  if (typeof raw !== "string") return { ok: true, value: raw };
  const parsed = parseLooseJson(raw);
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed as Json };
}

function extractVerdicts(
  reply: { text: string; toolCalls: readonly { name: string; input: Json }[] },
  questions: readonly AgentQuestion[],
): { ok: true; verdicts: AgentVerdict[] } | { ok: false } {
  const call = reply.toolCalls.find((c) => c.name === SUBMIT_TOOL);
  const candidate = call
    ? (() => {
        const parsed = parseToolPayload(call.input);
        return parsed.ok ? parsed.value : undefined;
      })()
    : parseLooseJson(reply.text);
  const parsed = rawBatchSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false };

  const qMap = new Map(questions.map((q) => [q.id, q]));
  const byId = new Map<string, AgentVerdict>();
  for (const item of parsed.data.verdicts) {
    const q = qMap.get(item.id);
    if (!q || byId.has(item.id)) continue;
    const validChoice = item.choice !== null && q.choices.includes(item.choice) ? item.choice : null;
    byId.set(item.id, {
      id: item.id,
      choice: validChoice,
      reason: item.reason.trim().slice(0, MAX_REASON),
      evidence: item.evidence.map((e) => e.trim().slice(0, MAX_EVIDENCE_LEN)).filter(Boolean).slice(0, MAX_EVIDENCE_ITEMS),
    });
  }
  return {
    ok: true,
    verdicts: questions.map((q) => byId.get(q.id) ?? { id: q.id, choice: null, reason: "", evidence: [] }),
  };
}

function compileToolValidator(spec: AgentToolSpec): (value: Json) => boolean {
  if (spec.input === true) return () => true;
  if (spec.input === false || !spec.input || typeof spec.input !== "object" || Array.isArray(spec.input)) return () => false;
  try {
    const schema = z.fromJSONSchema(spec.input as Parameters<typeof z.fromJSONSchema>[0]);
    return (value) => schema.safeParse(value).success;
  } catch {
    // Fail closed when a tool schema uses unsupported JSON Schema keywords rather than accepting unvalidated payloads.
    return () => false;
  }
}

function filterActions(
  calls: readonly { name: string; input: Json }[],
  tools: readonly AgentToolSpec[],
  limit: number,
): ProposedAction[] {
  const validators = new Map(tools.map((t) => [t.name, compileToolValidator(t)]));
  const valid: ProposedAction[] = [];
  for (const call of calls) {
    const validate = validators.get(call.name);
    if (!validate) continue;
    const parsed = parseToolPayload(call.input);
    if (!parsed.ok || !validate(parsed.value)) continue;
    valid.push({ name: call.name, input: parsed.value });
  }
  return dedupeActions(valid).slice(0, limit);
}

/**
 * Shared semantic evaluator and constrained action proposer.
 * Never holds kernel.useTool; execution authority stays with the calling domain plugin.
 */
export default definePlugin({ id: "official.agent", uses }).provide(agent, {
  async judge({ role, evidence, questions, purpose }, ctx) {
    const llm = ctx.use.models[0];
    if (!llm) return uncertain(questions);
    const body = [
      formatEvidence(evidence),
      `[questions]\n${JSON.stringify(questions)}`,
    ].filter(Boolean).join("\n\n");
    const messages: Message[] = [
      { role: "system", text: `${role}\n\n${ctx.t("judge_rules", { tool: SUBMIT_TOOL })}` },
      { role: "user", text: body },
    ];
    const tools = [{ name: SUBMIT_TOOL, description: ctx.t("judge_tool"), input: submitToolSchema }];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (ctx.signal.aborted) throw fail("cancelled", "Stopped", { retryable: true });
      let reply;
      try {
        reply = await llm.text({ purpose, messages, tools });
      } catch (error) {
        if (isAbort(ctx, error)) throw error;
        return uncertain(questions);
      }
      const extracted = extractVerdicts(reply, questions);
      if (extracted.ok) return extracted.verdicts;
      if (reply.model === "demo" || attempt === 1) return uncertain(questions);
      messages.push(
        { role: "assistant", text: reply.text || JSON.stringify(reply.toolCalls) },
        { role: "user", text: ctx.t("judge_retry", { tool: SUBMIT_TOOL }) },
      );
    }
    return uncertain(questions);
  },

  async act({ role, evidence, tools, limit, purpose, correction }, ctx) {
    const llm = ctx.use.models[0];
    if (!llm) return { actions: [] };
    const body = [formatEvidence(evidence), correction?.trim() ?? ""].filter(Boolean).join("\n\n");
    const messages: Message[] = [
      { role: "system", text: `${role}\n\n${ctx.t("act_rules", { limit })}` },
      { role: "user", text: body },
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (ctx.signal.aborted) throw fail("cancelled", "Stopped", { retryable: true });
      let reply;
      try {
        reply = await llm.text({ purpose, messages, tools });
      } catch (error) {
        if (isAbort(ctx, error)) throw error;
        return { actions: [] };
      }
      const actions = filterActions(reply.toolCalls, tools, limit);
      if (actions.length > 0 || !isBareProse(reply) || reply.model === "demo" || attempt === 1) {
        const text = reply.text.trim();
        return { actions, ...(text && cleanProse(text) !== "none" ? { text } : {}) };
      }
      messages.push(
        { role: "assistant", text: reply.text },
        { role: "user", text: ctx.t("act_retry") },
      );
    }
    return { actions: [] };
  },
});
