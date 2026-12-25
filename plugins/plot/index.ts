import { z } from "zod";
import { appendOnly, definePlugin, every, fail, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { model } from "#contracts/model";
import { plot } from "#contracts/plot";
import { review } from "#contracts/review";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { planPoints, plannerSchema, pointSchema, type Point, type Reward } from "./planner.ts";

const settings = z
  .strictObject({
    points: z.array(pointSchema).default([]).meta({ description: "Goals and secrets that can each happen once", grows: true }),
    planner: plannerSchema,
  })
  .refine(({ points }) => {
    const ids = points.flatMap((point) => point.choices.map((choice) => choice.id));
    return new Set(ids).size === ids.length;
  }, "two choices have the same id");

const uses = { providers: every(values), items: every(items), sheet: every(sheet), models: every(model) };
const state = {
  points: z.record(z.string(), z.enum(["done", "missed"])).default({}),
  /** What the player took on during the story. */
  taken: appendOnly(pointSchema),
  /** Planned hidden events and turn count live in separate keys so review@1 never conflicts with bookkeeper writes. */
  planned: appendOnly(pointSchema),
  plannerTurns: z.int().default(0),
  chosen: appendOnly(z.string()),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const all = async (ctx: C): Promise<Point[]> => [...ctx.settings.points, ...(await ctx.state.get("taken")), ...(await ctx.state.get("planned"))];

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

const holds = (current: Map<string, number | string>, cond: Point["if"]) =>
  Object.entries(cond).every(([id, want]) => {
    const now = current.get(id);
    if (Array.isArray(want)) return typeof now === "string" && want.includes(now);
    return typeof now === "number" && now >= (want.min ?? -Infinity) && now <= (want.max ?? Infinity);
  });

/** The points that can happen now. */
async function open(ctx: C): Promise<Point[]> {
  const known = await ctx.state.get("points");
  const current = await readValues(ctx.use.providers);
  return (await all(ctx)).filter(
    (point) => !known[point.id] && point.after.every((id) => known[id] === "done") && holds(current, point.if),
  );
}

/** Marks a point, then every one that needs no judgement or whose deadline passed. */
async function settle(ctx: C, first?: Point): Promise<null> {
  for (let point = first; ; point = undefined) {
    if (!point) {
      const known = await ctx.state.get("points");
      const current = await readValues(ctx.use.providers);
      const expired = (await all(ctx)).find(
        (p) => !known[p.id] && p.goal && p.deadline && p.after.every((id) => known[id] === "done") && holds(current, p.deadline.if),
      );
      if (expired) {
        const label = expired.deadline!.label;
        await ctx.state.set("points", { ...known, [expired.id]: "missed" });
        await ctx.show({
          type: "text",
          text: label ? { key: "expired_labeled", values: { goal: expired.goal!, label } } : { key: "expired", values: { goal: expired.goal! } },
        });
        continue;
      }
      point = (await open(ctx)).find(({ when }) => !when);
      if (!point) break;
    }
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
    async begin({ quest, about, giver, reward, goals }, ctx) {
      const points = await all(ctx);
      const ids = points.map((point) => point.id);
      if (points.some((point) => point.quest === quest)) throw fail("conflict", `There is a quest "${quest}" already`);
      for (const goal of goals) {
        const id = ctx.id("goal", (id) => ids.includes(id));
        ids.push(id);
        await ctx.state.append("taken", { id, quest, about, ...(giver ? { giver } : {}), ...(reward ? { reward } : {}), goal, when: goal });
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
  .provide(review, {
    async review({ before, news, story }, ctx) {
      const { enabled, every: interval, maxPlanned } = ctx.settings.planner;
      if (!enabled || !news.startsWith("[player]")) return null;
      const turns = (await ctx.state.get("plannerTurns")) + 1;
      await ctx.state.set("plannerTurns", turns);
      const llm = ctx.use.models[0];
      const room = maxPlanned - (await ctx.state.get("planned")).length;
      if (turns % interval !== 0 || !llm || room <= 0) return null;
      const fresh = await planPoints(llm, ctx, { before, news, story }, await readValues(ctx.use.providers), await all(ctx), room);
      for (const point of fresh) await ctx.state.append("planned", point);
      return null;
    },
  })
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
      const expired = points.flatMap(({ id, deadline }) =>
        deadline?.missed && known[id] === "missed" ? [[`plot/missed/${id}`, ctx.t("bring", { tell: deadline.missed })]] : [],
      );
      const picked = points
        .filter((point) => known[point.id] === "done")
        .flatMap((point) => point.choices)
        .flatMap(({ id, tell }) => (tell && chosen.has(id) ? [[`plot/choice/${id}`, ctx.t("bring", { tell })]] : []));
      // Without its goals a long story drifts from one new stranger to the next.
      const left = (await goals(ctx))
        .filter(({ id }) => !known[id])
        .map(({ quest, goal, deadline }) => (deadline?.label ? `${quest}: ${goal} (${deadline.label})` : `${quest}: ${goal}`));
      return Object.fromEntries([...stageFact, ...due, ...expired, ...picked, ...(left.length > 0 ? [["plot", ctx.t("goals", { list: left.join(" / ") })]] : [])]);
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
        ? [{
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
          }]
        : [];
      const quests = [...Map.groupBy(await goals(ctx), (point) => point.quest!)].map(([quest, points]) => {
        const giver = points.find(({ giver }) => giver)?.giver;
        const reward = points.find(({ reward }) => reward)?.reward;
        return {
          left: points.filter(({ id }) => !known[id]).length,
          card: {
            type: "card" as const,
            title: { key: "quest", values: { quest, done: points.filter(({ id }) => known[id] === "done").length, all: points.length } },
            text: points.find(({ about }) => about)?.about,
            rows: [
              ...(giver ? [{ name: { key: "giver" }, value: giver }] : []),
              ...(reward ? [{ name: { key: "reward" }, value: reward }] : []),
              ...points.map(({ id, goal, deadline }) => ({
                name: goal!,
                value:
                  !known[id] && deadline?.label
                    ? { key: "open_deadline", values: { label: deadline.label } }
                    : { key: known[id] ?? "open" },
              })),
            ],
          },
        };
      });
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
