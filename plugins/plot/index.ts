import { z } from "zod";
import { appendOnly, definePlugin, every, fail, toFailure, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { model } from "#contracts/model";
import { plot, questQuery } from "#contracts/plot";
import { review } from "#contracts/review";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { planPoints, plannerSchema, pointSchema, type Point, type Reward, type WritableTarget } from "./planner.ts";

const settings = z
  .strictObject({
    points: z.array(pointSchema).default([]).meta({ description: "Goals and secrets that can each happen once", grows: true }),
    planner: plannerSchema,
  })
  .refine(({ points }) => new Set(points.map((point) => point.id)).size === points.length, "two points have the same id")
  .refine(({ points }) => {
    const ids = points.flatMap((point) => point.choices.map((choice) => choice.id));
    return new Set(ids).size === ids.length;
  }, "two choices have the same id");

const uses = { providers: every(values), items: every(items), sheet: every(sheet), models: every(model) };
const pointStatusSchema = z.enum(["done", "missed", "expired"]);
type PointStatus = z.infer<typeof pointStatusSchema>;
const state = {
  points: z.record(z.string(), pointStatusSchema).default({}),
  /** What the player took on during the story. */
  taken: appendOnly(pointSchema),
  /** Planned hidden events and turn count live in separate keys so review@1 never conflicts with bookkeeper writes. */
  planned: appendOnly(pointSchema),
  plannerTurns: z.int().default(0),
  chosen: appendOnly(z.string()),
  filter: questQuery.default({ status: "all", giver: "", query: "" }),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;
type QuestFilter = z.infer<typeof questQuery>;
type QuestStatus = "open" | "done" | "missed";
const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
const toQuestStatus = (s?: PointStatus): QuestStatus => (s === "done" ? "done" : s ? "missed" : "open");

const all = async (ctx: C): Promise<Point[]> => [...ctx.settings.points, ...(await ctx.state.get("taken")), ...(await ctx.state.get("planned"))];

/** Reached main-line stages in declared order, and the current one. */
async function stageState(ctx: C, known: Record<string, PointStatus>) {
  const stages = (await all(ctx)).filter((point) => point.stage);
  const reached = stages.filter(({ id }) => known[id] === "done");
  const total = stages.filter(({ id }) => !known[id] || known[id] === "done").length;
  return { reached, current: reached.at(-1), total };
}

/** The goals the player sees. */
async function goals(ctx: C) {
  const known = await ctx.state.get("points");
  return (await all(ctx)).filter((point) => point.goal && (!point.hidden || known[point.id] === "done") && point.after.every((id) => known[id] === "done"));
}

/** Visible quests grouped and sorted with open quests first. */
function collectQuests(points: Point[], known: Record<string, PointStatus>) {
  return [...Map.groupBy(points, (point) => point.quest!)]
    .map(([quest, list]) => {
      const items = list.map(({ id, goal, deadline }) => ({
        goal: goal!, status: toQuestStatus(known[id]), ...(deadline?.label ? { deadline: deadline.label } : {}),
      }));
      const status: QuestStatus = items.some((g) => g.status === "open") ? "open" : items.some((g) => g.status === "missed") ? "missed" : "done";
      const about = list.find((p) => p.about)?.about;
      const giver = list.find((p) => p.giver)?.giver;
      const reward = list.find((p) => p.reward)?.reward;
      return {
        quest, status, done: items.filter((g) => g.status === "done").length, all: items.length,
        ...(about ? { about } : {}), ...(giver ? { giver } : {}), ...(reward ? { reward } : {}),
        deadlines: items.flatMap((g) => (g.status === "open" && g.deadline ? [g.deadline] : [])),
        goals: items,
      };
    })
    .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"));
}
type Quest = ReturnType<typeof collectQuests>[number];

function matches(q: Quest, f: QuestFilter): boolean {
  if (f.status !== "all" && q.status !== f.status) return false;
  if (f.giver && q.giver?.toLowerCase() !== f.giver.toLowerCase()) return false;
  if (!f.query) return true;
  const needle = f.query.toLowerCase();
  return [q.quest, q.about, q.giver, q.reward, ...q.deadlines, ...q.goals.map((g) => g.goal)].some((part) => part?.toLowerCase().includes(needle));
}

function filterChoices(allQuests: Quest[], active: QuestFilter, hasFilter: boolean) {
  const counts = (["open", "done", "missed"] as const).map((s) => [s, allQuests.filter((q) => q.status === s).length] as const).filter(([, n]) => n > 0);
  const givers = [...new Set(allQuests.map((q) => q.giver).filter((g): g is string => Boolean(g)))];
  const showGivers = givers.length > 1 || (givers.length === 1 && allQuests.some((q) => !q.giver));
  const options = [
    ...(hasFilter ? [{ label: { key: "filter_all", values: { count: allQuests.length } }, call: "plot@1/filter", input: { status: "all", giver: "", query: "" } }] : []),
    ...(counts.length > 1
      ? counts
          .filter(([s]) => !(active.status === s && !active.giver && !active.query))
          .map(([s, count]) => ({ label: { key: `filter_${s}`, values: { count } }, call: "plot@1/filter", input: { status: s, giver: "", query: "" } }))
      : []),
    ...(showGivers
      ? givers
          .filter((g) => !(active.giver.toLowerCase() === g.toLowerCase() && active.status === "all" && !active.query))
          .slice(0, 8)
          .map((giver) => ({ label: { key: "filter_giver", values: { giver } }, call: "plot@1/filter", input: { status: "all", giver, query: "" } }))
      : []),
  ];
  return options.length > 0 ? [{ place: "panel" as const, block: { type: "choices" as const, options } }] : [];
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
      } catch (error) {
        // Skip only absent or forward-locked values; surface unexpected write failures.
        const { code } = toFailure(error);
        if (code !== "not_found" && code !== "not_allowed") throw error;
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
        await ctx.state.set("points", { ...known, [expired.id]: "expired" });
        if (!expired.hidden) {
          const label = expired.deadline!.label;
          await ctx.show({
            type: "text",
            text: label ? { key: "expired_labeled", values: { goal: expired.goal!, label } } : { key: "expired", values: { goal: expired.goal! } },
          });
        }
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
      if (!point.hidden) await showLost(ctx, point);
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
    async search(query, ctx) {
      return collectQuests(await goals(ctx), await ctx.state.get("points")).filter((q) => matches(q, query));
    },
    async filter(next, ctx) {
      const current = await ctx.state.get("filter");
      if (current.status === next.status && current.giver === next.giver && current.query === next.query) return null;
      await ctx.state.set("filter", next);
      return null;
    },
    settle: (_, ctx) => settle(ctx),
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
      const writable = new Map<string, WritableTarget>();
      for (const keeper of ctx.use.sheet) for (const [k, v] of Object.entries(await keeper.writable(null))) writable.set(k, v);
      const fresh = await planPoints(llm, ctx, { before, news, story }, await readValues(ctx.use.providers), writable, ctx.use.items.length > 0, await all(ctx), room);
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
      const expired = points.flatMap(({ id, hidden, deadline }) =>
        !hidden && deadline?.missed && known[id] === "expired" ? [[`plot/missed/${id}`, ctx.t("bring", { tell: deadline.missed })]] : [],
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
        ? chunk(
            reached.map((point, index) => ({
              name: point.stage!,
              value: { key: index === reached.length - 1 ? "current" : "done" },
              ...(index === reached.length - 1 ? { share: reached.length / total } : {}),
            })),
          ).map((rows, i) => ({
            place: "panel" as const,
            block: { type: "card" as const, title: { key: "mainline", values: { done: reached.length, all: total } }, ...(i === 0 && current.about ? { text: current.about } : {}), rows },
          }))
        : [];
      const visibleGoals = await goals(ctx);
      const allQuests = collectQuests(visibleGoals, known);
      const active = await ctx.state.get("filter");
      const hasFilter = active.status !== "all" || active.giver !== "" || active.query !== "";
      const filtered = allQuests.filter((q) => matches(q, active));
      const showFilter = allQuests.length > 0 && (hasFilter || allQuests.length >= 3 || visibleGoals.some((p) => p.giver || p.reward || p.deadline));
      const filterBar = showFilter ? filterChoices(allQuests, active, hasFilter) : [];
      const questCards = filtered.flatMap((q) =>
        chunk([
          ...(q.giver ? [{ name: { key: "giver" }, value: q.giver }] : []),
          ...(q.reward ? [{ name: { key: "reward" }, value: q.reward }] : []),
          ...q.goals.map(({ goal, status, deadline }) => ({
            name: goal,
            value: status === "open" && deadline ? { key: "open_deadline", values: { label: deadline } } : { key: status },
          })),
        ]).map((rows, i) => ({
          place: "panel" as const,
          block: { type: "card" as const, title: { key: "quest", values: { quest: q.quest, done: q.done, all: q.all } }, ...(i === 0 && q.about ? { text: q.about } : {}), rows },
        })),
      );
      const emptyQuest =
        showFilter && filtered.length === 0
          ? [{ place: "panel" as const, block: { type: "card" as const, title: { key: "no_quests" }, text: { key: "no_quests_hint" }, rows: [] } }]
          : [];
      const chosen = new Set(await ctx.state.get("chosen"));
      const options = (await all(ctx))
        .filter((point) => known[point.id] === "done")
        .flatMap((point) => point.choices)
        .filter((choice) => !chosen.has(choice.id))
        .slice(0, 100)
        .map(({ id, label }) => ({ label: { key: "choice", values: { label } }, call: "plot@1/choose", input: { id } }));
      const hiddenChoices = options.length > 0 ? [{ place: "ideas" as const, block: { type: "choices" as const, options } }] : [];
      return [...mainline, ...filterBar, ...questCards, ...emptyQuest, ...hiddenChoices];
    },
  });
