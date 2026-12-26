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
  // Append-only history preserves the prompt prefix for provider caching.
  talk: appendOnly(messageSchema),
  told: appendOnly(z.record(z.string(), z.string().nullable())),
  awaitingOpening: z.boolean().default(false),
};
const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the dialogue narrator at the start"),
  openings: openingsSchema,
});

type C = Ctx<typeof uses, typeof state, typeof settings>;

/** Tells the story as plain-text dialogue lines (`Name: "..."`) and narration beats behind `main@1`. */
export default definePlugin({ id: "official.narrator-dialogue", uses, state, settings })
  .provide(main, {
    respond: ({ text }, ctx) => handleOpeningRespond(ctx, () => tell(ctx, `[player] ${text}`)),
    takeOver: async ({ data }, ctx) =>
      handleOpeningTakeOver(ctx, data, (await ctx.state.get("talk")).length === 0, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, "")), () => tell(ctx, `[event] ${JSON.stringify(data)}`)),
  })
  .provide(opening, { pick: ({ id }, ctx) => handleOpeningPick(ctx, id, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, ""))) })
  .provide(view, { show: async (_, ctx) => (await openingFocusIfAwaiting(ctx)) ?? [] });

function buildSystem(ctx: C): { role: "system"; text: string } {
  const { world } = ctx.settings;
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const rules = ctx.t("rules", { language });
  return { role: "system", text: world ? `${rules}\n\n${world}` : rules };
}

async function tell(ctx: C, news: string): Promise<null> {
  const talk = await ctx.state.get("talk");
  const add = async (message: Message) => {
    talk.push(message);
    await ctx.state.append("talk", message);
  };
  const before = talk.at(-1)?.text ?? "";
  if (talk.length === 0) await add(buildSystem(ctx));
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const updates = await learn(ctx, news, before);
  await add({ role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news });

  const { text } = await ctx.use.model.text({ purpose: "narrate", messages: talk, preview: true });
  if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await add({ role: "assistant", text });
  await ctx.show({ type: "text", text });
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news, story: text }).catch(() => {})));
  for (const hook of ctx.use.after) await hook.after({ before, news, story: text }).catch(() => {});
  return null;
}

/** Sends only newly added, changed, or cleared facts in the newest user message. */
async function learn(ctx: C, news: string, before: string): Promise<string> {
  const groups: [string, string][][] = [];
  for (const keeper of ctx.use.facts) groups.push(Object.entries(await keeper.tell({ news, before })));
  const { groups: added, gone, changes } = diffFacts(await ctx.state.get("told"), groups);
  const updates = added.map((g) => g.join("\n"));
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, t]) => (t.length > 80 ? `${t.slice(0, 80)}...` : t)).join(" / ") }));
  if (updates.length > 0) await ctx.state.append("told", changes);
  return updates.join("\n\n");
}
