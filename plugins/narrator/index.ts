import { appendOnly, definePlugin, fail, kernel, main, toFailure, type Ctx, type Json } from "#kernel";
import { messageSchema, model } from "#contracts/model";

const ID = "official.narrator";
const MAX_ROUNDS = 6;

const uses = { model, kernel };
const state = {
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  talk: appendOnly(messageSchema),
};

export const narrator = definePlugin({ id: ID, uses, state }).provide(main, {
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

  const tools = await ctx.use.kernel.tools(null);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { message } = await ctx.use.model.text({
      purpose: "narrate",
      messages: await ctx.state.get("talk"),
      tools,
      preview: true,
    });
    if (!message.text && message.toolCalls.length === 0)
      throw fail("unavailable", "The model answered nothing", { retryable: true });
    await ctx.state.append("talk", message);
    if (message.text) await ctx.show({ type: "text", text: message.text });
    if (message.toolCalls.length === 0) return null;

    let handedOver = false;
    for (const call of message.toolCalls) {
      // Every call needs an answer, or the provider rejects the next request.
      let result: Json = { error: ctx.t("taken_over") };
      if (!handedOver) {
        result = await ctx.use.kernel
          .useTool({ name: call.name, input: call.input })
          .catch((error: unknown) => ({ error: toFailure(error).message }));
        handedOver = (await ctx.use.kernel.holder(null)) !== ID;
      }
      await ctx.state.append("talk", { role: "tool", id: call.id, name: call.name, result });
    }
    if (handedOver) return null;
  }
  throw fail("unavailable", "The model kept calling tools without answering", { retryable: true });
}
