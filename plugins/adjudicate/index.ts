import { z } from "zod";
import { definePlugin, toFailure, type Json } from "#kernel";
import { adjudicate } from "#contracts/adjudicate";
import { clipText, formatEvidence, MAX_CONTEXT, MAX_INPUT, parseLooseJson } from "#contracts/agent";
import { languageName, model } from "#contracts/model";

const IDLE_TIMEOUT = 12_000, MAX_TIMEOUT = 60_000;
const verdict = z.object({ outcome: z.enum(["allow", "partial", "blocked"]), ruling: z.string().default("") });
const schema = z.toJSONSchema(verdict, { io: "input" }) as Json;

function parseVerdict(raw: Json) {
  // Thinking models may return one JSON object surrounded by prose or a Markdown fence.
  const value = typeof raw === "string" ? parseLooseJson(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) : raw;
  return verdict.safeParse(value).data;
}

export default definePlugin({ id: "official.adjudicate", uses: { model } }).provide(adjudicate, {
  async check({ news, before, facts }, ctx) {
    if (!news.startsWith("[player]") || !facts.length) return null;
    const deadline = Promise.withResolvers<null>();
    const timer = setTimeout(() => deadline.resolve(null), MAX_TIMEOUT);
    const stop = () => deadline.reject(ctx.signal.reason);
    ctx.signal.addEventListener("abort", stop, { once: true });
    try {
      ctx.signal.throwIfAborted();
      const request = ctx.use.model.text({
        purpose: "judge", timeoutMs: IDLE_TIMEOUT, maxTimeoutMs: MAX_TIMEOUT,
        messages: [
          { role: "system", text: ctx.t("rules", { language: languageName(ctx.language) }) },
          { role: "user", text: formatEvidence({ state: facts, context: clipText(before, MAX_CONTEXT), input: clipText(news, MAX_INPUT) }) },
        ],
        tools: [{ name: "submit_ruling", description: ctx.t("tool"), input: schema }],
        toolChoice: "required",
      });
      // The host aborts the upstream request. Also bound the wait for custom model providers.
      void request.catch(() => {});
      const reply = await Promise.race([request, deadline.promise]);
      if (!reply) return null;
      const call = reply.toolCalls.find((c) => c.name === "submit_ruling");
      const result = (call && parseVerdict(call.input)) ?? parseVerdict(reply.text);
      if (!result || result.outcome === "allow") return null;
      const { outcome } = result;
      const ruling = clipText(result.ruling.trim(), 240);
      if (!ruling && outcome === "partial") return null;
      return { outcome, ruling, notice: ctx.t(outcome, { ruling }).trimEnd() };
    } catch (error) {
      if (ctx.signal.aborted || toFailure(error).code === "cancelled") throw error;
      return null;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", stop);
    }
  },
});
