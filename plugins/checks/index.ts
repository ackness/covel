import { z } from "zod";
import { appendOnly, definePlugin, every, fail, kernel, toFailure, view, type BlockInput, type Ctx, type Text } from "#kernel";
import { agent, clipText, MAX_CONTEXT, MAX_QUESTION } from "#contracts/agent";
import { check } from "#contracts/check";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { modifiers } from "#contracts/modifiers";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { formatWatchLine, watch } from "#contracts/watch";
import { DEFAULT_SYSTEM, DIFFICULTIES, parseDice, resolveCheck, rollDice, stepDifficulty, systemSchema, type CheckSystem, type Difficulty, type Edge, type Outcome } from "./rules.ts";

const SKIP = new Set(["not_found", "not_allowed", "invalid_input"]);
const LOG_VIEW_LIMIT = 12;
const OUTCOMES = ["critical-success", "success", "cost", "failure", "critical-failure"] as const;
const idStr = z.string().trim().min(1);
const kindStr = idStr.max(40);
const condSchema = z.union([z.array(z.string()).min(1), z.strictObject({ min: z.int().optional(), max: z.int().optional() })]);
type Cond = z.infer<typeof condSchema>;

const costCommon = {
  id: idStr,
  text: idStr.describe("What happens when this price is paid, shown with the roll and told to the narrator"),
  kind: kindStr.optional().describe("Limit this cost to one check kind"),
  difficulty: z.enum(DIFFICULTIES).optional().describe("Limit this cost to one check difficulty"),
  outcome: z.enum(["failure", "critical-failure", "cost"]).optional().describe("Limit this cost to one outcome; defaults to failure outcomes"),
};
const costSchema = z.union([
  z.strictObject({ ...costCommon, value: idStr.describe("Sheet value id"), by: z.int().refine((n) => n !== 0, "by cannot be 0").default(1) }),
  z.strictObject({ ...costCommon, value: idStr.describe("Sheet value id"), to: idStr.describe("Stage name") }),
  z.strictObject({ ...costCommon, item: idStr.describe("Item id"), count: z.int().min(1).max(9999).default(1) }),
]);
type Cost = z.infer<typeof costSchema>;

const harderSchema = z.strictObject({
  id: idStr,
  if: z.record(z.string(), condSchema).refine((c) => Object.keys(c).length > 0, "if needs at least one value condition"),
  kinds: z.array(kindStr).default([]),
  reason: idStr,
  steps: z.int().min(1).max(3).default(1),
});

const settings = z.strictObject({
  system: systemSchema.optional().describe("Check rules of this world (d20, percentile or pool); defaults to 1d20"),
  kinds: z.array(z.strictObject({ id: kindStr, label: idStr.max(40).optional(), about: z.string().default("") })).default([]).meta({ description: "Named kinds of checks in this world, for matching failure costs and penalties", grows: true }),
  costs: z.array(costSchema).default([]).meta({ description: "Prices paid on a failed check, most specific match first", grows: true }),
  harder: z.array(harderSchema).default([]).meta({ description: "Value conditions, such as full clocks, that make matching checks harder", grows: true }),
});

const logEntrySchema = z.discriminatedUnion("entry", [
  z.strictObject({ entry: z.literal("roll"), by: z.enum(["player", "plugin"]), dice: z.string(), label: z.string(), summary: z.string(), total: z.int() }),
  z.strictObject({ entry: z.literal("check"), by: z.enum(["player", "check"]), what: z.string(), kind: z.string(), difficulty: z.enum(DIFFICULTIES), outcome: z.enum(OUTCOMES), dice: z.string(), target: z.int(), cost: z.string().optional() }),
]);

const uses = { kernel, values: every(values), sheet: every(sheet), items: every(items), modifiers: every(modifiers), agents: every(agent), watches: every(watch) };
/** A reported result never leads to another roll. */
const state = { open: z.boolean().default(false), log: appendOnly(logEntrySchema) };
type C = Ctx<typeof uses, typeof state, typeof settings>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const appliesTo = (kinds: string[], kind: string) => kinds.length === 0 || (kind !== "" && kinds.some((entry) => same(entry, kind)));
const defaultDice = (system: CheckSystem) => (system.kind === "pool" ? `${system.dice}d${system.sides}` : system.dice);
const holds = (cond: Record<string, Cond>, current: Map<string, number | string>) =>
  Object.entries(cond).every(([id, want]) => {
    const now = current.get(id);
    if (Array.isArray(want)) return typeof now === "string" && want.includes(now);
    return typeof now === "number" && now >= (want.min ?? -Infinity) && now <= (want.max ?? Infinity);
  });

const hiddenIds = async (ctx: C): Promise<Set<string>> => new Set((await Promise.all(ctx.use.sheet.map((s) => s.hidden(null)))).flat());

async function activeHarder(ctx: C, kind?: string) {
  if (ctx.settings.harder.length === 0) return [];
  const [current, hidden] = await Promise.all([readValues(ctx.use.values), hiddenIds(ctx)]);
  for (const id of hidden) current.delete(id);
  return ctx.settings.harder.filter((rule) => (kind === undefined || appliesTo(rule.kinds, kind)) && holds(rule.if, current));
}

function kindList(ctx: C): string[] {
  const seen = new Map(ctx.settings.kinds.map(({ id, label, about }) => {
    const head = label && !same(label, id) ? `${id} (${label})` : id;
    return [id.toLowerCase(), about ? `- ${head}: ${about}` : `- ${head}`];
  }));
  const add = (id: string) => { if (!seen.has(id.toLowerCase())) seen.set(id.toLowerCase(), `- ${id}`); };
  for (const cost of ctx.settings.costs) if (cost.kind) add(cost.kind);
  for (const rule of ctx.settings.harder) for (const id of rule.kinds) add(id);
  return [...seen.values()];
}

const specificity = (cost: Cost) => (cost.kind ? 4 : 0) + (cost.difficulty ? 2 : 0) + (cost.outcome ? 1 : 0);

/** Tries to apply one cost; returns false if the item is gone or the clock is already full. */
async function applyCost(cost: Cost, ctx: C): Promise<boolean> {
  try {
    if ("item" in cost) {
      const bag = ctx.use.items[0];
      const heldItem = bag ? (await bag.list(null)).find((i) => i.id === cost.item) : undefined;
      if (!heldItem || heldItem.count < cost.count) return false;
      await bag!.lose({ id: cost.item, count: cost.count });
      return true;
    }
    const keeper = ctx.use.sheet[0];
    if (!keeper || (await hiddenIds(ctx)).has(cost.value)) return false;
    const before = (await readValues(ctx.use.values)).get(cost.value);
    if (before === undefined) return false;
    if ("to" in cost) await keeper.move({ id: cost.value, to: cost.to });
    else await keeper.change({ id: cost.value, by: cost.by });
    return (await readValues(ctx.use.values)).get(cost.value) !== before;
  } catch (error) {
    if (SKIP.has(toFailure(error).code)) return false;
    throw error;
  }
}

async function settleCost(ctx: C, kind: string, difficulty: Difficulty, outcome: Outcome): Promise<Cost | undefined> {
  const isFailure = outcome === "failure" || outcome === "critical-failure";
  if ((!isFailure && outcome !== "cost") || ctx.settings.costs.length === 0) return undefined;
  const candidates = ctx.settings.costs
    .filter((c) => (!c.kind || (kind !== "" && same(c.kind, kind))) && (!c.difficulty || c.difficulty === difficulty) && (c.outcome ? c.outcome === outcome : isFailure))
    .sort((a, b) => specificity(b) - specificity(a));
  for (const cost of candidates) if (await applyCost(cost, ctx)) return cost;
  return undefined;
}

const targetText = (system: CheckSystem, needed: number): Text =>
  system.kind === "percentile" ? { key: "needed_under", values: { needed } }
    : system.kind === "pool" ? { key: "needed_pool", values: { needed, success: system.success } } : { key: "needed", values: { needed } };

type CheckArgs = { what: string; difficulty: Difficulty; kind: string; person: string; edge: Edge; helps: string; hinders: string };

const mergeReason = (base: string, extra: string) =>
  !base ? extra : !extra || base.toLowerCase().includes(extra.toLowerCase()) ? base : `${base}; ${extra}`;

async function evaluateWatchEdge(
  ctx: C,
  args: CheckArgs,
  system: CheckSystem,
): Promise<{ edge: "advantage" | "disadvantage"; reason: string } | undefined> {
  const [watchSvc, evaluator] = [ctx.use.watches[0], ctx.use.agents[0]];
  const edgeEnabled = system.kind === "pool" ? system.edge !== "off" : system.edge;
  if (!watchSvc || !evaluator || !edgeEnabled) return undefined;
  const rel = await watchSvc.list({ scope: "player", ...(args.person ? { extra: [args.person] } : {}) });
  if (rel.length === 0) return undefined;
  const lines = rel.map(formatWatchLine);
  const [verdict] = await evaluator.judge({
    role: ctx.t("watch_role"),
    evidence: {
      state: { check: { what: args.what, kind: args.kind, difficulty: args.difficulty, person: args.person }, activeStates: lines },
      context: clipText(lines.join("\n"), MAX_CONTEXT),
    },
    questions: [{
      id: "check_edge",
      question: clipText(ctx.t("watch_edge_q", { what: clipText(args.what, 80), kind: args.kind || "-" }), MAX_QUESTION),
      choices: ["normal", "advantage", "disadvantage"],
    }],
    purpose: "judge",
  });
  if (verdict?.choice !== "advantage" && verdict?.choice !== "disadvantage") return undefined;
  return { edge: verdict.choice, reason: verdict.reason || clipText(rel.map((r) => r.state).join("; "), 120) };
}

async function runCheck(args: CheckArgs, ctx: C) {
  const { what, difficulty, kind, person, edge, helps, hinders } = args;
  const system = ctx.settings.system ?? DEFAULT_SYSTEM;
  const [raised, mods] = await Promise.all([
    activeHarder(ctx, kind),
    Promise.all(ctx.use.modifiers.map((m) => m.forCheck({ kind, what, person, system: system.kind }))).then((xs) => xs.flat()),
  ]);
  const watchEffect = await evaluateWatchEdge(ctx, args, system);
  const modRating = mods.findLast((m) => m.rating !== undefined)?.rating;
  const modBonus = mods.reduce((sum, m) => sum + (m.bonus ?? 0), 0);
  const baseRating = system.kind === "percentile" ? system.base : system.kind === "pool" ? system.dice : 0;
  const rating = modRating !== undefined ? modRating + modBonus : modBonus !== 0 ? baseRating + modBonus : undefined;
  const extraSteps = raised.reduce((sum, rule) => sum + rule.steps, 0) + mods.reduce((sum, m) => sum + (m.steps ?? 0), 0);
  const effective = stepDifficulty(difficulty, extraSteps);
  const reasons = [...raised.map((rule) => rule.reason), ...mods.filter((m) => (m.steps ?? 0) > 0).map((m) => m.reason)];
  const modReasons = mods.filter((m) => m.rating !== undefined || m.bonus !== undefined).map((m) => m.reason);
  const helpsText = watchEffect?.edge === "advantage" ? mergeReason(helps, watchEffect.reason) : helps;
  const hindersText = watchEffect?.edge === "disadvantage" ? mergeReason(hinders, watchEffect.reason) : hinders;
  const [adv, dis] = [Boolean(helpsText) || edge === "advantage", Boolean(hindersText) || edge === "disadvantage"];
  const netEdge = adv === dis ? "none" : adv ? "advantage" : "disadvantage";
  const result = resolveCheck(system, difficulty, effective, netEdge, ctx.random, rating);
  const settled = await settleCost(ctx, kind, difficulty, result.outcome);
  const isHarder = extraSteps > 0 && effective !== difficulty && result.target !== result.baseTarget;
  const row = (key: string, value: Text, values?: Record<string, string | number>) => ({ name: { key, values }, value });
  const hint: Text = result.edgeHint ? { key: result.edgeHint } : "";
  const rows = [
    row(difficulty, targetText(system, result.baseTarget)),
    ...(isHarder ? [row("harder", targetText(system, result.target), { reason: reasons.join(", ") })] : []),
    ...(modReasons.length > 0 ? [row("modifier", modReasons.join(", "))] : []),
    ...(helpsText ? [row("helps", hint, { helps: helpsText })] : []),
    ...(hindersText ? [row("hinders", hint, { hinders: hindersText })] : []),
    ...(!helpsText && edge === "advantage" ? [row("advantage", hint)] : []),
    ...(!hindersText && edge === "disadvantage" ? [row("disadvantage", hint)] : []),
    result.hits !== undefined
      ? row("rolled_pool", { key: result.outcome }, { dice: result.diceText, hits: result.hits })
      : row("rolled", { key: result.outcome }, { dice: result.diceText }),
    ...(settled ? [row("price", settled.text)] : []),
  ];
  await ctx.show({ type: "card", title: { key: "title", values: { what } }, rows });
  await ctx.state.append("log", {
    entry: "check", by: "check", what, kind, difficulty: effective, outcome: result.outcome,
    dice: result.diceText, target: result.target, ...(settled && { cost: settled.text }),
  });
  return { result, settled, reasons, modReasons, isHarder, watchReason: watchEffect?.reason };
}

/** Dice for what may fail. The difficulty is set before the roll, so no model decides how it goes. */
export default definePlugin({ id: "official.checks", uses, state, settings })
  .provide(facts, {
    async tell({ news }, ctx) {
      await ctx.state.set("open", news.startsWith("[player]"));
      const active = (await activeHarder(ctx)).map((rule): [string, string] => [
        `dice/harder/${rule.id}`,
        rule.kinds.length > 0 ? ctx.t("harder_kinds", { reason: rule.reason, kinds: rule.kinds.join(", ") }) : ctx.t("harder_all", { reason: rule.reason }),
      ]);
      const crit = ctx.settings.system?.critical;
      return {
        dice: ctx.t("rules"),
        ...(crit && (crit.success !== undefined || crit.failure !== undefined) && { "dice/critical": ctx.t("critical_rules") }),
        ...((ctx.settings.costs.length > 0 || ctx.settings.harder.length > 0) && { "dice/costs": ctx.t("cost_rules") }),
        ...Object.fromEntries(active),
      };
    },
    check: async (_, ctx) => { const list = kindList(ctx); return list.length === 0 ? "" : { rules: [ctx.t("kinds"), ...list].join("\n"), current: "" }; },
  })
  .provide(check, {
    async attempt(input, ctx) {
      if (!(await ctx.state.get("open"))) throw fail("not_allowed", "Only what the player tries is rolled for, once");
      await ctx.state.set("open", false);
      const { result, settled, reasons, modReasons, isHarder, watchReason } = await runCheck(input, ctx);
      await ctx.use.kernel.handoff({
        data: {
          reason: "check", tried: input.what, outcome: result.outcome,
          ...(input.kind && { kind: input.kind }), ...(modReasons.length > 0 && { modifiers: modReasons }),
          ...(isHarder && { harder: reasons }), ...(watchReason && { activeState: watchReason }), ...(settled && { cost: settled.text }),
        },
      });
      return null;
    },
    async roll({ dice }, ctx) {
      const spec = parseDice(dice);
      if (!spec) throw fail("invalid_input", `Invalid dice notation: ${dice}`);
      const rolled = rollDice(spec, ctx.random);
      return { dice, rolls: rolled.rolls, kept: rolled.kept, total: rolled.total };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const log = (await ctx.state.get("log")).filter((e) => e.entry === "check");
      const { system, kinds } = ctx.settings;
      const raised = await activeHarder(ctx);
      if (log.length === 0 && raised.length === 0 && kinds.length === 0 && !system) return [];
      const blocks: { place: "panel"; block: BlockInput }[] = [];
      const pushCards = (title: Text, rows: { name: Text; value: Text }[]) => {
        for (let i = 0; i < rows.length; i += 100) blocks.push({ place: "panel", block: { type: "card", title, rows: rows.slice(i, i + 100) } });
      };
      if (log.length > 0)
        pushCards({ key: "log_title", values: { count: log.length } }, log.slice(-LOG_VIEW_LIMIT).reverse().map((e) => ({ name: e.what, value: { key: "log_check", values: { dice: e.dice, outcome: e.outcome.replace("-", "_") } } })));
      if (raised.length > 0)
        pushCards({ key: "penalties_title" }, raised.map((r) => ({ name: r.reason, value: r.kinds.length > 0 ? r.kinds.map((id) => kinds.find((k) => same(k.id, id))?.label ?? id).join(", ") : { key: "all_checks" } })));
      pushCards({ key: "rules_title" }, [{ name: { key: "system_label" }, value: defaultDice(system ?? DEFAULT_SYSTEM) }, ...kinds.map((k) => ({ name: k.label || k.id, value: k.about.trim() || k.id }))]);
      return blocks;
    },
  });
