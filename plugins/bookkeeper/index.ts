import { definePlugin, kernel } from "#kernel";
import { model } from "#contracts/model";
import { review } from "#contracts/review";

/**
 * Assumes that a model tells better stories, and misses fewer facts, when it does not have to keep the
 * books while writing: asked separately about the same scenes, it was right every time.
 * Every method that a model may call takes part by itself.
 */
export const bookkeeper = definePlugin({ id: "official.bookkeeper", uses: { model, kernel } }).provide(review, {
  async review({ news, story }, ctx) {
    const tools = await ctx.use.kernel.tools(null);
    if (tools.length === 0) return null;
    const { toolCalls } = await ctx.use.model.text({
      purpose: "judge",
      messages: [
        { role: "system", text: ctx.t("rules") },
        { role: "user", text: `${news}\n\n[narrator] ${story}` },
      ],
      tools,
    });
    // One bad call must not spoil the others; it leaves nothing behind and is in the debug record.
    for (const call of toolCalls) await ctx.use.kernel.useTool(call).catch(() => {});
    return null;
  },
});
