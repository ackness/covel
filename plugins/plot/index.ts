import { z } from "zod";
import { appendOnly, definePlugin, every, fail, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { plot } from "#contracts/plot";
import { sheet } from "#contracts/sheet";

const pointSchema = z
  .strictObject({
    id: z.string(),
    when: z.string().min(1).optional().describe("What must have happened, judged by a model; without it, happens as soon as if and after allow"),
    if: z.record(z.string(), z.union([z.array(z.string()).min(1), z.strictObject({ min: z.int().optional(), max: z.int().optional() })])).default({}).describe("Values the point waits for, by id: allowed stage names, or a number within min/max limits"),
    quest: z.string().optional().describe("Quest name shown to the player; must be paired with goal"),
    goal: z.string().optional().describe("Goal shown under its quest; omit with quest to keep the point secret"),
    about: z.string().optional().describe("What the player knows about the quest; one point is enough"),
    tell: z.string().optional().describe("What the narrator brings into the next passage once this has happened"),
    after: z.array(z.string()).default([]).describe("Points that must have happened before"),
    cancels: z.array(z.string()).default([]).describe("Points that can no longer happen afterwards"),
  })
  .refine((point) => (point.quest === undefined) === (point.goal === undefined), "quest and goal belong together")
  .refine((point) => point.when !== undefined || Object.keys(point.if).length > 0, "a point needs when or if");
type Point = z.infer<typeof pointSchema>;
const settings = z.strictObject({ points: z.array(pointSchema).meta({ description: "Goals and secrets that can each happen once", grows: true }) });

const uses = { sheets: every(sheet) };
const state = {
  points: z.record(z.string(), z.enum(["done", "missed"])).default({}),
  /** What the player took on during the story. */
  taken: appendOnly(pointSchema),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const all = async (ctx: C): Promise<Point[]> => [...ctx.settings.points, ...(await ctx.state.get("taken"))];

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
    const { id, goal, cancels } = point;
    const known = await ctx.state.get("points");
    const missed = cancels.filter((other) => !known[other]);
    if (goal) await ctx.show({ type: "text", text: { key: "reached", values: { goal } } });
    for (const other of await goals(ctx)) if (missed.includes(other.id)) await showLost(ctx, other);
    await ctx.state.set("points", { ...known, ...Object.fromEntries(missed.map((other) => [other, "missed" as const])), [id]: "done" });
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
export const plotPlugin = definePlugin({ id: "official.plot", uses, state, settings })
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
      const known = await ctx.state.get("points");
      const due = (await all(ctx)).flatMap(({ id, tell }) => (tell && known[id] === "done" ? [[`plot/${id}`, ctx.t("bring", { tell })]] : []));
      // Without its goals a long story drifts from one new stranger to the next.
      const left = (await goals(ctx)).filter(({ id }) => !known[id]).map(({ quest, goal }) => `${quest}: ${goal}`);
      return Object.fromEntries([...due, ...(left.length > 0 ? [["plot", ctx.t("goals", { list: left.join(" / ") })]] : [])]);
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
