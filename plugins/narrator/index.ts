import { appendOnly, definePlugin, fail, kernel, main, toFailure, type Json } from "#kernel";
import { messageSchema, model } from "#contracts/model";

const ID = "official.narrator";
const MAX_ROUNDS = 6;

const RULES = `You are the narrator of an interactive story. The player speaks for one character; you speak for everything else.
- Answer in the player's language, in at most three short paragraphs, and stop where the player can act.
- Never speak, decide or feel for the player's character.
- When a tool covers what happens, call it instead of describing the result yourself.
- Messages that start with [event] come from the game, not from the player. Treat them as facts and continue the story from them.`;

export const narrator = definePlugin({
  id: ID,
  uses: { model, kernel },
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  state: { talk: appendOnly(messageSchema) },
}).provide(main, {
  async respond({ text, data }, ctx) {
    if ((await ctx.state.get("talk")).length === 0) {
      const world = ctx.settings.world;
      await ctx.state.append("talk", {
        role: "system",
        text: typeof world === "string" ? `${RULES}\n\n# World\n${world}` : RULES,
      });
    }
    await ctx.state.append("talk", { role: "user", text: text ?? `[event] ${JSON.stringify(data ?? null)}` });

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
        let result: Json = { error: "Not run: another system has taken over." };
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
  },
});
