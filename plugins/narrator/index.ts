import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { messageSchema, model, type Message } from "#contracts/model";
import { review } from "#contracts/review";

const uses = { model, facts: every(facts), reviewers: every(review) };
const state = {
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  talk: appendOnly(messageSchema),
};
const settings = z.strictObject({ world: z.string().optional().describe("Background and rules of the world, sent to the narrator at the start") });

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export const narrator = definePlugin({ id: "official.narrator", uses, state, settings }).provide(main, {
  respond: ({ text }, ctx) => tell(ctx, `[player] ${text}`),
  takeOver: ({ data }, ctx) => tell(ctx, `[event] ${JSON.stringify(data)}`),
});

async function tell(ctx: Ctx<typeof uses, typeof state, typeof settings>, news: string): Promise<null> {
  const talk = await ctx.state.get("talk");
  const add = async (message: Message) => {
    talk.push(message);
    await ctx.state.append("talk", message);
  };
  const before = talk.at(-1)?.text ?? "";
  if (talk.length === 0) {
    const { world } = ctx.settings;
    // A model follows a language's English name more reliably than its tag.
    const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
    const rules = ctx.t("rules", { language });
    await add({ role: "system", text: world ? `${rules}\n\n${world}` : rules });
  }
  const known: string[] = [];
  for (const keeper of ctx.use.facts) known.push(await keeper.tell({ news, before }));
  const told = known.filter(Boolean).join("\n\n");
  await add({ role: "user", text: told ? `${news}\n\n[facts]\n${told}` : news });

  const { text } = await ctx.use.model.text({ purpose: "narrate", messages: talk, preview: true });
  if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await add({ role: "assistant", text });
  await ctx.show({ type: "text", text });
  // A story that was told and paid for is worth more than its bookkeeping.
  // They run side by side, so the player waits only for the slowest.
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news, story: text }).catch(() => {})));
  return null;
}
