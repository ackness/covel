import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type Ctx } from "#kernel";
import { after } from "#contracts/after";
import { diffFacts, facts } from "#contracts/facts";
import { messageSchema, model, type Message } from "#contracts/model";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, seedProseOpening } from "#contracts/opening";
import { plot } from "#contracts/plot";
import { review } from "#contracts/review";

const uses = { model, facts: every(facts), reviewers: every(review), after: every(after), plots: every(plot) };
const state = {
  talk: appendOnly(messageSchema),
  told: appendOnly(z.record(z.string(), z.string().nullable())),
  awaitingOpening: z.boolean().default(false),
};
const settings = z.strictObject({
  world: z.string().optional().describe("Background and setting of the campaign"),
  party: z.string().optional().describe("Protagonist or party members played by the model"),
  openings: openingsSchema,
});

type C = Ctx<typeof uses, typeof state, typeof settings>;

/** Reverses roles behind `main@1`: the human acts as Game Master while the model plays the party. */
export default definePlugin({ id: "official.narrator-gm", uses, state, settings })
  .provide(main, {
    respond: ({ text }, ctx) => handleOpeningRespond(ctx, () => tell(ctx, `[gm] ${text}`, `[player] ${text}`)),
    takeOver: async ({ data }, ctx) =>
      handleOpeningTakeOver(ctx, data, (await ctx.state.get("talk")).length === 0, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, "")), () => {
        const news = `[event] ${JSON.stringify(data)}`;
        return tell(ctx, news, news);
      }),
  })
  .provide(opening, { pick: ({ id }, ctx) => handleOpeningPick(ctx, id, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, ""))) })
  .provide(view, { show: async (_, ctx) => (await openingFocusIfAwaiting(ctx)) ?? [] });

function buildSystem(ctx: C): { role: "system"; text: string } {
  const { world, party } = ctx.settings;
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const parts = [ctx.t("rules", { language }), party && ctx.t("party", { party }), world].filter(Boolean);
  return { role: "system", text: parts.join("\n\n") };
}

async function tell(ctx: C, promptNews: string, hookNews: string): Promise<null> {
  const talk = await ctx.state.get("talk");
  const add = async (message: Message) => {
    talk.push(message);
    await ctx.state.append("talk", message);
  };
  const before = talk.at(-1)?.text ?? "";
  if (talk.length === 0) await add(buildSystem(ctx));
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const updates = await learn(ctx, hookNews, before);
  await add({ role: "user", text: updates ? `${promptNews}\n\n[facts]\n${updates}` : promptNews });

  const { text } = await ctx.use.model.text({ purpose: "narrate", messages: talk, preview: true });
  if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await add({ role: "assistant", text });
  await ctx.show({ type: "text", text });
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news: hookNews, story: text }).catch(() => {})));
  for (const hook of ctx.use.after) await hook.after({ before, news: hookNews, story: text }).catch(() => {});
  return null;
}

async function learn(ctx: C, news: string, before: string): Promise<string> {
  const groups: [string, string][][] = [];
  for (const keeper of ctx.use.facts) groups.push(Object.entries(await keeper.tell({ news, before })));
  const { groups: added, gone, changes } = diffFacts(await ctx.state.get("told"), groups);
  const updates = added.map((g) => g.join("\n"));
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, t]) => (t.length > 80 ? `${t.slice(0, 80)}...` : t)).join(" / ") }));
  if (updates.length > 0) await ctx.state.append("told", changes);
  return updates.join("\n\n");
}
