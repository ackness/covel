import { definePlugin, every, kernel } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

/**
 * Assumes that a model tells better stories, and misses fewer facts, when it does not have to keep the
 * books while writing: asked separately about the same scenes, it was right every time.
 * Every method that a model may call takes part by itself.
 */
export const bookkeeper = definePlugin({ id: "official.bookkeeper", uses: { model, kernel, facts: every(facts) } }).provide(review, {
  async review({ before, news, story }, ctx) {
    const tools = await ctx.use.kernel.tools(null);
    if (tools.length === 0) return null;
    const known = await Promise.all(ctx.use.facts.map((keeper) => keeper.check(null)));
    // A price is often named in one passage and paid in the next.
    const earlier = before && `[before]\n${before}`;
    const passage = `[passage]\n${news}\n\n[narrator] ${story}`;
    const { toolCalls } = await ctx.use.model.text({
      purpose: "judge",
      messages: [
        { role: "system", text: ctx.t("rules") },
        { role: "user", text: [...known, earlier, passage].filter(Boolean).join("\n\n") },
      ],
      tools,
    });
    // One bad call must not spoil the others; it leaves nothing behind and is in the debug record.
    for (const call of toolCalls) await ctx.use.kernel.useTool(call).catch(() => {});
    return null;
  },
});
