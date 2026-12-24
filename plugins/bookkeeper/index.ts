import { definePlugin, every, kernel } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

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
    const refused = [];
    for (const call of (await ask()).toolCalls) {
      try {
        await ctx.use.kernel.useTool(call);
      } catch (error) {
        refused.push({ ...call, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (refused.length && !ctx.signal.aborted) {
      // Keep accepted calls even if the correction fails. The kernel records both attempts.
      const retry = await ask(`[refused]\n${JSON.stringify(refused)}`).catch(() => undefined);
      for (const call of retry?.toolCalls ?? []) await ctx.use.kernel.useTool(call).catch(() => {});
    }
    return null;
  },
});
