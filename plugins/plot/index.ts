import { z } from "zod";
import { appendOnly, definePlugin, every, fail, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { plot } from "#contracts/plot";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";

const rewardSchema = z.union([
  z.strictObject({
    item: z.string().trim().min(1).max(60).describe("Item granted to the player"),
    about: z.string().max(120).default("").describe("Short item note"),
    count: z.int().min(1).max(9999).default(1),
  }),
  z.strictObject({
    value: z.string().min(1).describe("Numeric sheet value id to change"),
    by: z.int().describe("Amount to add or subtract"),
  }),
  z.strictObject({
    value: z.string().min(1).describe("Staged sheet value id to move"),
    to: z.string().min(1).describe("Target stage name"),
  }),
]);
const choiceSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().trim().min(1).max(160).describe("Hidden action shown to the player once unlocked"),
  tell: z.string().min(1).optional().describe("What the narrator brings into the next passage once chosen"),
  rewards: z.array(rewardSchema).default([]).describe("Items or value changes granted when chosen"),
});
const pointSchema = z
  .strictObject({
    id: z.string(),
    when: z.string().min(1).optional().describe("What must have happened, judged by a model; without it, happens as soon as if and after allow"),
    if: z.record(z.string(), z.union([z.array(z.string()).min(1), z.strictObject({ min: z.int().optional(), max: z.int().optional() })])).default({}).describe("Values the point waits for, by id: allowed stage names, or a number within min/max limits"),
    quest: z.string().optional().describe("Quest name shown to the player; must be paired with goal"),
    goal: z.string().optional().describe("Goal shown under its quest; omit with quest to keep the point secret"),
    stage: z.string().min(1).optional().describe("Main-line stage title shown to the player once reached"),
    hidden: z.boolean().default(false).describe("Keep invisible to the player until unlocked"),
    about: z.string().optional().describe("What the player knows about the quest or stage; one point is enough"),
    tell: z.string().optional().describe("What the narrator brings into the next passage once this has happened"),
    choices: z.array(choiceSchema).default([]).describe("Hidden choices unlocked for the player once this point is reached"),
    rewards: z.array(rewardSchema).default([]).describe("Items or value changes granted when this point is reached"),
    after: z.array(z.string()).default([]).describe("Points that must have happened before"),
    cancels: z.array(z.string()).default([]).describe("Points that can no longer happen afterwards"),
  })
  .refine((point) => (point.quest === undefined) === (point.goal === undefined), "quest and goal belong together")
  .refine((point) => point.stage !== undefined || point.when !== undefined || Object.keys(point.if).length > 0, "a point needs when or if");
type Reward = z.infer<typeof rewardSchema>;
type Point = z.infer<typeof pointSchema>;
const settings = z
  .strictObject({ points: z.array(pointSchema).default([]).meta({ description: "Goals and secrets that can each happen once", grows: true }) })
  .refine(
    ({ points }) => {
      const ids = points.flatMap((point) => point.choices.map((choice) => choice.id));
      return new Set(ids).size === ids.length;
    },
    "two choices have the same id",
  );

const uses = { providers: every(values), items: every(items), sheet: every(sheet) };
const state = {
  points: z.record(z.string(), z.enum(["done", "missed"])).default({}),
  /** What the player took on during the story. */
  taken: appendOnly(pointSchema),
  /** Hidden choices the player has already taken. */
  chosen: appendOnly(z.string()),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const all = async (ctx: C): Promise<Point[]> => [...ctx.settings.points, ...(await ctx.state.get("taken"))];

/** Reached main-line stages in declared order, and the current one. */
async function stageState(ctx: C, known: Record<string, "done" | "missed">) {
  const stages = (await all(ctx)).filter((point) => point.stage);
  const reached = stages.filter(({ id }) => known[id] === "done");
  const total = stages.filter(({ id }) => known[id] !== "missed").length;
  return { reached, current: reached.at(-1), total };
}

/** The goals the player sees. */
async function goals(ctx: C) {
  const known = await ctx.state.get("points");
  return (await all(ctx)).filter((point) => point.goal && (!point.hidden || known[point.id] === "done") && point.after.every((id) => known[id] === "done"));
}

/** Grants item and sheet rewards if their providers are active in this game. */
async function grantRewards(ctx: C, rewards: Reward[]): Promise<void> {
  for (const reward of rewards) {
    if ("item" in reward) {
      const bag = ctx.use.items[0];
      if (bag) await bag.gain({ name: reward.item, about: reward.about, count: reward.count });
    } else {
      const keeper = ctx.use.sheet[0];
      if (!keeper) continue;
      try {
        if ("by" in reward) await keeper.change({ id: reward.value, by: reward.by });
        else await keeper.move({ id: reward.value, to: reward.to });
      } catch {
        // Skip rewards for absent or forward-locked values so the event still unlocks cleanly.
      }
    }
  }
}

/** The points that can happen now. */
async function open(ctx: C): Promise<Point[]> {
  const known = await ctx.state.get("points");
  const current = await readValues(ctx.use.providers);
  const holds = ([id, want]: [string, Point["if"][string]]) => {
    const now = current.get(id);
    if (Array.isArray(want)) return typeof now === "string" && want.includes(now);
    return typeof now === "number" && now >= (want.min ?? -Infinity) && now <= (want.max ?? Infinity);
  };
  return (await all(ctx)).filter(
    (point) => !known[point.id] && point.after.every((id) => known[id] === "done") && Object.entries(point.if).every(holds),
  );
}

/** Marks a point, then every one that needs no judgement and can happen now. */
async function settle(ctx: C, first?: Point): Promise<null> {
  for (let point = first; (point ??= (await open(ctx)).find(({ when }) => !when)); point = undefined) {
    const { id, goal, stage, cancels, rewards } = point;
    const known = await ctx.state.get("points");
    const missed = cancels.filter((other) => !known[other]);
    if (stage) await ctx.show({ type: "text", text: { key: "entered", values: { stage } } });
    if (goal) await ctx.show({ type: "text", text: { key: "reached", values: { goal } } });
    for (const other of await goals(ctx)) if (missed.includes(other.id)) await showLost(ctx, other);
    // Mark done before granting rewards so any sheet change listener cannot re-enter this point.
    await ctx.state.set("points", { ...known, ...Object.fromEntries(missed.map((other) => [other, "missed" as const])), [id]: "done" });
    if (rewards.length > 0) await grantRewards(ctx, rewards);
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
export default definePlugin({ id: "official.plot", uses, state, settings })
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
    async choose({ id }, ctx) {
      const known = await ctx.state.get("points");
      const chosen = await ctx.state.get("chosen");
      if (chosen.includes(id)) throw fail("not_found", `Choice ${id} is not open`);
      const choice = (await all(ctx)).filter((point) => known[point.id] === "done").flatMap((point) => point.choices).find((item) => item.id === id);
      if (!choice) throw fail("not_found", `Choice ${id} is not open`);
      await ctx.state.append("chosen", id);
      await ctx.show({ type: "text", text: { key: "chose", values: { label: choice.label } } });
      if (choice.rewards.length > 0) await grantRewards(ctx, choice.rewards);
      return null;
    },
  })
  .provide(changes, { changed: (_, ctx) => settle(ctx) })
  .provide(facts, {
    async tell(_, ctx) {
      await settle(ctx); // Some points may be due from the start, before anything changes.
      const known = await ctx.state.get("points");
      const chosen = new Set(await ctx.state.get("chosen"));
      const points = await all(ctx);
      const { current } = await stageState(ctx, known);
      const stageFact = current
        ? [["plot/stage", current.about ? ctx.t("stage_about", { stage: current.stage!, about: current.about }) : ctx.t("stage_fact", { stage: current.stage! })]]
        : [];
      const due = points.flatMap(({ id, tell }) => (tell && known[id] === "done" ? [[`plot/${id}`, ctx.t("bring", { tell })]] : []));
      const picked = points
        .filter((point) => known[point.id] === "done")
        .flatMap((point) => point.choices)
        .flatMap(({ id, tell }) => (tell && chosen.has(id) ? [[`plot/choice/${id}`, ctx.t("bring", { tell })]] : []));
      // Without its goals a long story drifts from one new stranger to the next.
      const left = (await goals(ctx)).filter(({ id }) => !known[id]).map(({ quest, goal }) => `${quest}: ${goal}`);
      return Object.fromEntries([...stageFact, ...due, ...picked, ...(left.length > 0 ? [["plot", ctx.t("goals", { list: left.join(" / ") })]] : [])]);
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
      const { reached, current, total } = await stageState(ctx, known);
      const mainline = current
        ? [
            {
              place: "panel" as const,
              block: {
                type: "card" as const,
                title: { key: "mainline", values: { done: reached.length, all: total } },
                text: current.about,
                rows: reached.map((point, index) => ({
                  name: point.stage!,
                  value: { key: index === reached.length - 1 ? "current" : "done" },
                  ...(index === reached.length - 1 ? { share: reached.length / total } : {}),
                })),
              },
            },
          ]
        : [];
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
      const chosen = new Set(await ctx.state.get("chosen"));
      const options = (await all(ctx))
        .filter((point) => known[point.id] === "done")
        .flatMap((point) => point.choices)
        .filter((choice) => !chosen.has(choice.id))
        .slice(0, 100)
        .map(({ id, label }) => ({ label: { key: "choice", values: { label } }, call: "plot@1/choose", input: { id } }));
      const hiddenChoices = options.length > 0 ? [{ place: "ideas" as const, block: { type: "choices" as const, options } }] : [];
      return [
        ...mainline,
        ...quests.sort((a, b) => Number(a.left === 0) - Number(b.left === 0)).map(({ card }) => ({ place: "panel" as const, block: card })),
        ...hiddenChoices,
      ];
    },
  });
