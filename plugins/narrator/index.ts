import { appendOnly, definePlugin, fail, every, main, type Ctx } from "#kernel";
import { messageSchema, model } from "#contracts/model";
import { review } from "#contracts/review";

const uses = { model, reviewers: every(review) };
const state = {
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  talk: appendOnly(messageSchema),
};

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export const narrator = definePlugin({ id: "official.narrator", uses, state }).provide(main, {
  respond: ({ text }, ctx) => tell(ctx, `[player] ${text}`),
  takeOver: ({ data }, ctx) => tell(ctx, `[event] ${JSON.stringify(data)}`),
});

async function tell(ctx: Ctx<typeof uses, typeof state>, news: string): Promise<null> {
  if ((await ctx.state.get("talk")).length === 0) {
    const world = ctx.settings.world;
    // A model follows a language's English name more reliably than its tag.
    const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
    const rules = ctx.t("rules", { language });
    await ctx.state.append("talk", {
      role: "system",
      text: typeof world === "string" ? `${rules}\n\n${world}` : rules,
    });
  }
  await ctx.state.append("talk", { role: "user", text: news });
  const { text } = await ctx.use.model.text({
    purpose: "narrate",
    messages: await ctx.state.get("talk"),
    preview: true,
  });
  if (!text) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await ctx.state.append("talk", { role: "assistant", text });
  await ctx.show({ type: "text", text });
  // A story that was told and paid for is worth more than its bookkeeping.
  for (const reviewer of ctx.use.reviewers) await reviewer.review({ news, story: text }).catch(() => {});
  return null;
}
