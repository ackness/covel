import { definePlugin, every, kernel } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

const canonicalJson = (value: unknown): string => {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};
const callKey = (call: { name: string; input: unknown }) => `${call.name}\0${canonicalJson(call.input)}`;

/**
 * Assumes that a model tells better stories, and misses fewer facts, when it does not have to keep the
 * books while writing: asked separately about the same scenes, it was right every time.
 * Every method that a model may call takes part by itself.
 */
export default definePlugin({ id: "official.bookkeeper", uses: { model, kernel, facts: every(facts) } }).provide(review, {
  async review({ before, news, story }, ctx) {
    const tools = await ctx.use.kernel.tools(null);
    if (tools.length === 0) return null;
    // A price is often named in one passage and paid in the next.
    const earlier = before && `[before]\n${before}`;
    const passage = `[passage]\n${news}\n\n[narrator] ${story}`;
    const ask = async (correction = "") => {
      const known = await Promise.all(ctx.use.facts.map((keeper) => keeper.check(null)));
      const rules = known.flatMap((fact) => typeof fact === "string" ? [] : [fact.rules]);
      const current = known.map((fact) => typeof fact === "string" ? fact : fact.current);
      return ctx.use.model.text({
        purpose: "judge",
        messages: [
          { role: "system", text: ctx.t("rules") },
          { role: "user", text: [...rules, ...current, earlier, passage, correction].filter(Boolean).join("\n\n") },
        ],
        tools,
      });
    };
    const isAbort = (error: unknown) => ctx.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const isBareProse = (res: { text: string; toolCalls: readonly unknown[] }) => {
      const clean = res.text.trim().replace(/[.!?]+$/, "").toLowerCase();
      return res.toolCalls.length === 0 && Boolean(clean && clean !== "none");
    };
    const accepted = [];
    const acceptedKeys = new Set<string>();
    const refused = [];
    let partialFailed = false;
    const first = await ask();
    let calls = first.toolCalls;
    if (isBareProse(first) && !ctx.signal.aborted) {
      try {
        const second = await ask(`[refused]\n${ctx.t("prose_retry")}`);
        calls = second.toolCalls;
        if (isBareProse(second)) partialFailed = true;
      } catch (error) {
        if (isAbort(error)) throw error;
        partialFailed = true;
        calls = [];
      }
    }
    for (const call of calls) {
      const key = callKey(call);
      if (acceptedKeys.has(key)) continue;
      try {
        await ctx.use.kernel.useTool(call);
        accepted.push(call);
        acceptedKeys.add(key);
      } catch (error) {
        if (isAbort(error)) throw error;
        refused.push({ ...call, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (refused.length && !ctx.signal.aborted) {
      // Keep accepted calls even if the correction fails. The kernel records both attempts.
      const note = [
        accepted.length ? `[accepted]\n${ctx.t("already_applied")}: ${JSON.stringify(accepted)}` : "",
        `[refused]\n${JSON.stringify(refused)}`,
      ].filter(Boolean).join("\n\n");
      let retryCalls: typeof calls = [];
      try {
        const retried = await ask(note);
        retryCalls = retried.toolCalls;
        if (isBareProse(retried)) partialFailed = true;
      } catch (error) {
        if (isAbort(error)) throw error;
        partialFailed = true;
      }
      for (const call of retryCalls) {
        const key = callKey(call);
        if (acceptedKeys.has(key)) continue;
        try {
          await ctx.use.kernel.useTool(call);
          acceptedKeys.add(key);
        } catch (error) {
          if (isAbort(error)) throw error;
          partialFailed = true;
        }
      }
    }
    return partialFailed ? { ok: false as const } : null;
  },
});
