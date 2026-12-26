import { z } from "zod";
import { appendOnly, definePlugin, every, fail, kernel, toFailure, view, type Block, type BlockInput, type Ctx, type Text } from "#kernel";
import { check } from "#contracts/check";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { modifiers } from "#contracts/modifiers";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { DEFAULT_SYSTEM, DIFFICULTIES, formatRoll, parseDice, resolveCheck, rollDice, stepDifficulty, systemSchema, type CheckSystem, type Difficulty, type Edge, type Outcome } from "./rules.ts";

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

const uses = { kernel, values: every(values), sheet: every(sheet), items: every(items), modifiers: every(modifiers) };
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

async function runCheck({ what, difficulty, kind, person, edge, helps, hinders }: CheckArgs, ctx: C, by: "check" | "player") {
  const system = ctx.settings.system ?? DEFAULT_SYSTEM;
  const raised = await activeHarder(ctx, kind);
  const mods = (await Promise.all(ctx.use.modifiers.map((m) => m.forCheck({ kind, what, person, system: system.kind })))).flat();
  const modRating = mods.findLast((m) => m.rating !== undefined)?.rating;
  const modBonus = mods.reduce((sum, m) => sum + (m.bonus ?? 0), 0);
  const baseRating = system.kind === "percentile" ? system.base : system.kind === "pool" ? system.dice : 0;
  const rating = modRating !== undefined ? modRating + modBonus : modBonus !== 0 ? baseRating + modBonus : undefined;
  const extraSteps = raised.reduce((sum, rule) => sum + rule.steps, 0) + mods.reduce((sum, m) => sum + (m.steps ?? 0), 0);
  const effective = stepDifficulty(difficulty, extraSteps);
  const reasons = [...raised.map((rule) => rule.reason), ...mods.filter((m) => (m.steps ?? 0) > 0).map((m) => m.reason)];
  const modReasons = mods.filter((m) => m.rating !== undefined || m.bonus !== undefined).map((m) => m.reason);
  const [adv, dis] = [Boolean(helps) || edge === "advantage", Boolean(hinders) || edge === "disadvantage"];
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
    ...(helps ? [row("helps", hint, { helps })] : []),
    ...(hinders ? [row("hinders", hint, { hinders })] : []),
    ...(!helps && edge === "advantage" ? [row("advantage", hint)] : []),
    ...(!hinders && edge === "disadvantage" ? [row("disadvantage", hint)] : []),
    result.hits !== undefined
      ? row("rolled_pool", { key: result.outcome }, { dice: result.diceText, hits: result.hits })
      : row("rolled", { key: result.outcome }, { dice: result.diceText }),
    ...(settled ? [row("price", settled.text)] : []),
  ];
  await ctx.show({ type: "card", title: { key: "title", values: { what } }, rows });
  await ctx.state.append("log", {
    entry: "check", by, what, kind, difficulty: effective, outcome: result.outcome,
    dice: result.diceText, target: result.target, ...(settled && { cost: settled.text }),
  });
  return { result, settled, reasons, modReasons, isHarder };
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
      const log = await ctx.state.get("log");
      const lastIdx = log.findLastIndex((e) => e.by === "player"), last = lastIdx >= 0 ? log[lastIdx] : undefined;
      const playerFact: Record<string, string> = !last ? {} : {
        "dice/player": `[#${lastIdx + 1}] ${last.entry === "roll"
          ? ctx.t("player_roll_fact", { label: last.label || last.dice, dice: last.dice, summary: last.summary })
          : last.cost ? ctx.t("player_check_cost_fact", { what: last.what, dice: last.dice, outcome: last.outcome, cost: last.cost })
            : ctx.t("player_check_fact", { what: last.what, dice: last.dice, outcome: last.outcome })}`,
      };
      const crit = ctx.settings.system?.critical;
      return {
        dice: ctx.t("rules"),
        ...(crit && (crit.success !== undefined || crit.failure !== undefined) && { "dice/critical": ctx.t("critical_rules") }),
        ...((ctx.settings.costs.length > 0 || ctx.settings.harder.length > 0) && { "dice/costs": ctx.t("cost_rules") }),
        ...Object.fromEntries(active), ...playerFact,
      };
    },
    check: async (_, ctx) => { const list = kindList(ctx); return list.length === 0 ? "" : { rules: [ctx.t("kinds"), ...list].join("\n"), current: "" }; },
  })
  .provide(check, {
    async attempt(input, ctx) {
      if (!(await ctx.state.get("open"))) throw fail("not_allowed", "Only what the player tries is rolled for, once");
      await ctx.state.set("open", false);
      const { result, settled, reasons, modReasons, isHarder } = await runCheck(input, ctx, "check");
      await ctx.use.kernel.handoff({
        data: {
          reason: "check", tried: input.what, outcome: result.outcome,
          ...(input.kind && { kind: input.kind }), ...(modReasons.length > 0 && { modifiers: modReasons }),
          ...(isHarder && { harder: reasons }), ...(settled && { cost: settled.text }),
        },
      });
      return null;
    },
    async start(input, ctx) {
      await ctx.state.set("open", false);
      const { result, settled } = await runCheck(input, ctx, "player");
      return { outcome: result.outcome, dice: result.diceText, target: result.target, ...(settled && { cost: settled.text }) };
    },
    async roll({ dice, label }, ctx) {
      const spec = parseDice(dice);
      if (!spec) throw fail("invalid_input", `Invalid dice notation: ${dice}`);
      const rolled = rollDice(spec, ctx.random);
      const keptText = formatRoll(rolled.kept, rolled.total, spec.bonus, 0);
      const summary = spec.keep ? `${keptText} [${rolled.rolls.join(", ")}]` : keptText;
      const title: Text = label ? { key: "roll_title", values: { label } } : { key: "roll_plain", values: { dice } };
      await ctx.show({ type: "card", title, rows: [{ name: { key: "rolled", values: { dice: summary } }, value: String(rolled.total) }] });
      await ctx.state.append("log", { entry: "roll", by: "player", dice, label, summary, total: rolled.total });
      return { dice, rolls: rolled.rolls, kept: rolled.kept, total: rolled.total };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const log = await ctx.state.get("log");
      const { system, kinds, costs, harder } = ctx.settings;
      if (log.length === 0 && !system && kinds.length === 0 && costs.length === 0 && harder.length === 0) return [];
      const blocks: { place: "panel"; block: BlockInput }[] = [];
      if (log.length > 0) {
        blocks.push({
          place: "panel",
          block: {
            type: "card", title: { key: "log_title", values: { count: log.length } },
            rows: log.slice(-LOG_VIEW_LIMIT).reverse().map((e) => e.entry === "roll"
              ? { name: e.label || e.dice, value: e.summary }
              : { name: e.what, value: { key: "log_check", values: { dice: e.dice, outcome: e.outcome.replace("-", "_") } } }),
          },
        });
      }
      const def = defaultDice(system ?? DEFAULT_SYSTEM);
      const options: Extract<Block, { type: "choices" }>["options"] = [
        { label: { key: "quick_roll", values: { dice: def } }, call: "check@1/roll", input: { dice: def } },
        ...(kinds.length > 0
          ? kinds.slice(0, 4).map((k) => { const about = k.about.trim(), shown = k.label || k.id; return { label: { key: "quick_check_kind", values: { kind: shown } }, call: "check@1/start", input: { what: about && about.length <= 80 ? about : shown, kind: k.id, difficulty: "normal" } }; })
          : [{ label: { key: "quick_check" }, call: "check@1/start", input: { what: ctx.t("quick_check_what"), difficulty: "normal" } }]),
      ];
      const rollForm: BlockInput = {
        type: "form", title: { key: "custom_roll_title" }, inline: true, call: "check@1/roll", submit: { key: "roll_submit" },
        fields: [
          { kind: "text", name: "dice", label: { key: "field_dice" }, value: def, placeholder: def },
          { kind: "text", name: "label", label: { key: "field_label" }, value: "", placeholder: { key: "field_label_hint" } },
        ],
      };
      const checkForm: BlockInput = {
        type: "form", title: { key: "custom_check_title" }, inline: true, call: "check@1/start", submit: { key: "check_submit" },
        fields: [
          { kind: "text", name: "what", label: { key: "field_what" }, value: "", placeholder: { key: "field_what_hint" } },
          ...(kinds.length > 0 ? [{ kind: "select" as const, name: "kind", label: { key: "field_kind" }, value: "", options: [{ value: "", label: { key: "kind_any" } }, ...kinds.slice(0, 99).map((k) => { const shown = k.label || k.id; return { value: k.id, label: k.about.trim() ? `${shown} (${k.about.trim().slice(0, 32)})` : shown }; })] }] : []),
          { kind: "select", name: "difficulty", label: { key: "field_difficulty" }, value: "normal", options: DIFFICULTIES.map((d) => ({ value: d, label: { key: d } })) },
        ],
      };
      return [...blocks, { place: "panel" as const, block: { type: "choices" as const, options } }, { place: "panel" as const, block: rollForm }, { place: "panel" as const, block: checkForm }];
    },
  });
