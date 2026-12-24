import { z } from "zod";
import { appendOnly, definePlugin, every, fail, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { plot } from "#contracts/plot";
import { sheet } from "#contracts/sheet";

const pointSchema = z
  .strictObject({
    id: z.string(),
    /** What must have happened, in words; a model judges it. Without it the point happens as soon as `if` and `after` allow. */
    when: z.string().min(1).optional(),
    /** Values the point waits for, by id: one of these stages, or a number within these limits. No model is asked. */
    if: z.record(z.string(), z.union([z.array(z.string()).min(1), z.strictObject({ min: z.int().optional(), max: z.int().optional() })])).default({}),
    /** Shown to the player, under the name of its quest. Without a goal the point is a secret. */
    quest: z.string().optional(),
    goal: z.string().optional(),
    /** What the player knows about the quest. One of its points is enough. */
    about: z.string().optional(),
    /** What the narrator brings into the next passage once this has happened. */
    tell: z.string().optional(),
    /** Points that must have happened before. */
    after: z.array(z.string()).default([]),
    /** Points that can no longer happen afterwards. */
    cancels: z.array(z.string()).default([]),
  })
  .refine((point) => (point.quest === undefined) === (point.goal === undefined), "quest and goal belong together")
  .refine((point) => point.when !== undefined || Object.keys(point.if).length > 0, "a point needs when or if");
type Point = z.infer<typeof pointSchema>;
const settings = z.object({ points: z.array(pointSchema) });

const uses = { sheets: every(sheet) };
const state = {
  points: z.record(z.string(), z.enum(["done", "missed"])).default({}),
  /** What the player took on during the story. */
  taken: appendOnly(pointSchema),
  /** Points the narrator has not been told about yet. */
  untold: z.array(z.string()).default([]),
};
type C = Ctx<typeof uses, typeof state>;

const all = async (ctx: C): Promise<Point[]> => [...settings.parse(ctx.settings).points, ...(await ctx.state.get("taken"))];

/** The goals the player sees. */
async function goals(ctx: C) {
  const known = await ctx.state.get("points");
  return (await all(ctx)).filter((point) => point.goal && point.after.every((id) => known[id] === "done"));
}

/** The points that can happen now. */
async function open(ctx: C): Promise<Point[]> {
  const known = await ctx.state.get("points");
  const values = Object.assign({}, ...(await Promise.all(ctx.use.sheets.map((sheet) => sheet.values(null)))));
  const holds = ([id, want]: [string, Point["if"][string]]) => {
    const now = values[id];
    if (Array.isArray(want)) return want.includes(now);
    return typeof now === "number" && now >= (want.min ?? -Infinity) && now <= (want.max ?? Infinity);
  };
  return (await all(ctx)).filter(
    (point) => !known[point.id] && point.after.every((id) => known[id] === "done") && Object.entries(point.if).every(holds),
  );
}

/** Marks a point, then every one that needs no judgement and can happen now. */
async function settle(ctx: C, first?: Point): Promise<null> {
  for (let point = first; (point ??= (await open(ctx)).find(({ when }) => !when)); point = undefined) {
    const { id, goal, tell, cancels } = point;
    const known = await ctx.state.get("points");
    const missed = cancels.filter((other) => !known[other]);
    if (goal) await ctx.show({ type: "text", text: { key: "reached", values: { goal } } });
    for (const other of await goals(ctx)) if (missed.includes(other.id)) await showLost(ctx, other);
    await ctx.state.set("points", { ...known, ...Object.fromEntries(missed.map((other) => [other, "missed" as const])), [id]: "done" });
    if (tell) await ctx.state.set("untold", [...(await ctx.state.get("untold")), id]);
  }
  return null;
}

const showLost = (ctx: C, { goal }: Point) => ctx.show({ type: "text", text: { key: "lost", values: { goal: goal! } } });

async function find(ctx: C, id: string): Promise<Point> {
  const point = (await open(ctx)).find((point) => point.id === id);
  if (!point) throw fail("not_found", `${id} cannot happen now`);
  return point;
}

/**
 * What can happen in a story, once each: goals the player sees and events they do not. The world brings some and the
 * player takes on others. The narrator hears about a secret only when it is due, so it cannot give it away.
 */
export const plotPlugin = definePlugin({ id: "official.plot", uses, state })
  .provide(plot, {
    happened: async ({ id }, ctx) => settle(ctx, await find(ctx, id)),
    async lost({ id }, ctx) {
      const point = await find(ctx, id);
      if (!point.goal) throw fail("not_allowed", `${id} is no goal`);
      await ctx.state.set("points", { ...(await ctx.state.get("points")), [id]: "missed" });
      await showLost(ctx, point);
      return null;
    },
    async begin({ quest, about, goals }, ctx) {
      const points = await all(ctx);
      const ids = points.map((point) => point.id);
      if (points.some((point) => point.quest === quest)) throw fail("conflict", `There is a quest "${quest}" already`);
      for (const goal of goals) {
        const id = ctx.id("goal", (id) => ids.includes(id));
        ids.push(id);
        await ctx.state.append("taken", { id, quest, about, goal, when: goal });
      }
      await ctx.show({ type: "text", text: { key: "begun", values: { quest } } });
      return null;
    },
  })
  .provide(changes, { changed: (_, ctx) => settle(ctx) })
  .provide(facts, {
    async tell(_, ctx) {
      await settle(ctx); // Some points may be due from the start, before anything changes.
      const untold = await ctx.state.get("untold");
      if (untold.length === 0) return "";
      await ctx.state.set("untold", []);
      return [ctx.t("bring"), ...(await all(ctx)).filter(({ id }) => untold.includes(id)).map(({ tell }) => `- ${tell}`)].join("\n");
    },
    async check(_, ctx) {
      const quests = new Set((await goals(ctx)).map(({ quest }) => quest));
      const points = (await open(ctx)).filter(({ when }) => when);
      return [
        ...(quests.size > 0 ? [ctx.t("quests"), ...[...quests].map((quest) => `- ${quest}`)] : []),
        ...(points.length > 0 ? [ctx.t("list"), ...points.map(({ id, when }) => `- ${id}: ${when}`)] : []),
      ].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const known = await ctx.state.get("points");
      const quests = [...Map.groupBy(await goals(ctx), (point) => point.quest!)].map(([quest, points]) => ({
        left: points.filter(({ id }) => !known[id]).length,
        card: {
          type: "card" as const,
          title: { key: "quest", values: { quest, done: points.filter(({ id }) => known[id] === "done").length, all: points.length } },
          text: points.find(({ about }) => about)?.about,
          rows: points.map(({ id, goal }) => ({ name: goal!, value: { key: known[id] ?? "open" } })),
        },
      }));
      // What is finished goes to the end.
      return quests.sort((a, b) => Number(a.left === 0) - Number(b.left === 0)).map(({ card }) => ({ place: "panel" as const, block: card }));
    },
  });
