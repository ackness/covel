import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, type Ctx } from "#kernel";
import { after } from "#contracts/after";
import { facts } from "#contracts/facts";
import { messageSchema, model, type Message } from "#contracts/model";
import { review } from "#contracts/review";

const uses = { model, facts: every(facts), reviewers: every(review), after: every(after) };
const state = {
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  talk: appendOnly(messageSchema),
  // What it was told, by id, as the conversation says it: only what changed, null for what is gone.
  told: appendOnly(z.record(z.string(), z.string().nullable())),
};
const perspectiveSchema = z.enum(["default", "first", "second", "third", "omniscient"]);
const lengthSchema = z.enum(["short", "medium", "long"]);
const dialogueSchema = z.enum(["low", "balanced", "high"]);

const STYLE_DEFAULTS = { perspective: "default", length: "medium", dialogue: "balanced" } as const;
const STYLE_FIELDS = ["perspective", "length", "dialogue"] as const;

const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the narrator at the start"),
  perspective: perspectiveSchema
    .default("default")
    .describe("Narrative point of view; default keeps the world's own style")
    .meta({ player: true }),
  length: lengthSchema.default("medium").describe("Preferred length of each story passage").meta({ player: true }),
  dialogue: dialogueSchema.default("balanced").describe("Share of character dialogue versus narration").meta({ player: true }),
});

type C = Ctx<typeof uses, typeof state, typeof settings>;

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export default definePlugin({ id: "official.narrator", uses, state, settings }).provide(main, {
  respond: ({ text }, ctx) => tell(ctx, `[player] ${text}`),
  takeOver: ({ data }, ctx) => tell(ctx, `[event] ${JSON.stringify(data)}`),
});

async function tell(ctx: C, news: string): Promise<null> {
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
  const updates = await learn(ctx, news, before);
  await add({ role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news });

  const { text } = await ctx.use.model.text({ purpose: "narrate", messages: talk, preview: true });
  if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await add({ role: "assistant", text });
  await ctx.show({ type: "text", text });
  // A story that was told and paid for is worth more than its bookkeeping.
  // They run side by side, so the player waits only for the slowest.
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news, story: text }).catch(() => {})));
  for (const hook of ctx.use.after) await hook.after({ before, news, story: text }).catch(() => {});
  return null;
}

/** What is new, different or gone since the narrator was last told, whoever keeps it. */
async function learn(ctx: C, news: string, before: string): Promise<string> {
  const told = new Map((await ctx.state.get("told")).flatMap(Object.entries<string | null>));
  const changes: Record<string, string | null> = {};
  const updates: string[] = [];
  const apply = (entries: [string, string][]) => {
    const fresh = entries.filter(([id, text]) => told.get(id) !== text);
    for (const [id] of entries) told.delete(id);
    Object.assign(changes, Object.fromEntries(fresh));
    if (fresh.length > 0) updates.push(fresh.map(([, text]) => text).join("\n"));
  };
  const style: [string, string][] = [];
  for (const field of STYLE_FIELDS) {
    const id = `official.narrator/${field}`;
    const value = ctx.settings[field];
    if (value !== STYLE_DEFAULTS[field] || told.has(id)) style.push([id, ctx.t(`style_${field}_${value}`)]);
  }
  apply(style);
  for (const keeper of ctx.use.facts) apply(Object.entries(await keeper.tell({ news, before })));
  const gone = [...told].filter(([, text]) => text !== null) as [string, string][];
  for (const [id] of gone) changes[id] = null;
  const short = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}...` : text);
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, text]) => short(text)).join(" / ") }));
  if (updates.length > 0) await ctx.state.append("told", changes);
  return updates.join("\n\n");
}
