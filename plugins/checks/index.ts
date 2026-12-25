import { z } from "zod";
import { definePlugin, every, fail, kernel, toFailure, type Ctx, type Text } from "#kernel";
import { check } from "#contracts/check";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";

/** What a die of twenty sides has to reach; up to COST less is a success with a price. */
const NEEDED = { easy: 7, normal: 11, hard: 15 };
const COST = 3;
const SKIP = new Set(["not_found", "not_allowed", "invalid_input"]);

const kindSchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  about: z.string().default("").describe("When this kind of check applies, for the bookkeeper"),
});

const costCommon = {
  id: z.string().trim().min(1),
  text: z.string().trim().min(1).describe("What happens when this price is paid, shown with the roll and told to the narrator"),
  kind: z.string().trim().min(1).max(40).optional().describe("Limit this cost to one check kind"),
  difficulty: z.enum(["easy", "normal", "hard"]).optional().describe("Limit this cost to one check difficulty"),
  outcome: z.enum(["failure", "cost"]).optional().describe("Limit this cost to one outcome; defaults to failure"),
};
const costSchema = z.union([
  z.strictObject({
    ...costCommon,
    value: z.string().trim().min(1).describe("Sheet value id to advance or lower"),
    by: z.int().refine((n) => n !== 0, "by cannot be 0").default(1).describe("How much to change the number"),
  }),
  z.strictObject({
    ...costCommon,
    value: z.string().trim().min(1).describe("Sheet value id to move to a stage"),
    to: z.string().trim().min(1).describe("Stage name to move to"),
  }),
  z.strictObject({
    ...costCommon,
    item: z.string().trim().min(1).describe("Item id to lose from belongings"),
    count: z.int().min(1).max(9999).default(1).describe("How many are lost"),
  }),
]);
type Cost = z.infer<typeof costSchema>;

const settings = z.strictObject({
  kinds: z.array(kindSchema).default([]).meta({ description: "Named kinds of checks in this world, for matching failure costs", grows: true }),
  costs: z.array(costSchema).default([]).meta({ description: "Prices paid on a failed check, most specific match first", grows: true }),
});

const uses = { kernel, values: every(values), sheet: every(sheet), items: every(items) };
const state = {
  /** A reported result never leads to another roll. */
  open: z.boolean().default(false),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Lists every check kind declared in settings or referenced by a cost, for the bookkeeper. */
function kindList(ctx: C): string[] {
  const seen = new Map(ctx.settings.kinds.map(({ id, about }) => [id.toLowerCase(), about ? `- ${id}: ${about}` : `- ${id}`]));
  for (const cost of ctx.settings.costs) {
    if (cost.kind && !seen.has(cost.kind.toLowerCase())) seen.set(cost.kind.toLowerCase(), `- ${cost.kind}`);
  }
  return [...seen.values()];
}

const specificity = (cost: Cost) =>
  (cost.kind ? 4 : 0) + (cost.difficulty ? 2 : 0) + (cost.outcome ? 1 : 0);

/** Tries to apply one cost; returns false if the item is gone or the clock is already full. */
async function applyCost(cost: Cost, ctx: C): Promise<boolean> {
  try {
    if ("item" in cost) {
      const bag = ctx.use.items[0];
      if (!bag) return false;
      await bag.lose({ id: cost.item, count: cost.count });
      return true;
    }
    const keeper = ctx.use.sheet[0];
    if (!keeper) return false;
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

/** Settles at most one failure cost, choosing the most specific payable match first. */
async function settleCost(ctx: C, kind: string, difficulty: "easy" | "normal" | "hard", outcome: "success" | "cost" | "failure"): Promise<Cost | undefined> {
  if (outcome === "success" || ctx.settings.costs.length === 0) return undefined;
  const candidates = ctx.settings.costs
    .filter(
      (cost) =>
        (!cost.kind || (kind !== "" && same(cost.kind, kind))) &&
        (!cost.difficulty || cost.difficulty === difficulty) &&
        (cost.outcome ? cost.outcome === outcome : outcome === "failure"),
    )
    .sort((a, b) => specificity(b) - specificity(a));
  for (const cost of candidates) if (await applyCost(cost, ctx)) return cost;
  return undefined;
}

/** Dice for what may fail. The difficulty is set before the roll, so no model decides how it goes. */
export default definePlugin({ id: "official.checks", uses, state, settings })
  .provide(facts, {
    async tell({ news }, ctx) {
      await ctx.state.set("open", news.startsWith("[player]"));
      return {
        dice: ctx.t("rules"),
        ...(ctx.settings.costs.length > 0 && { "dice/costs": ctx.t("cost_rules") }),
      };
    },
    async check(_, ctx) {
      const list = kindList(ctx);
      return list.length === 0 ? "" : { rules: [ctx.t("kinds"), ...list].join("\n"), current: "" };
    },
  })
  .provide(check, {
    async attempt({ what, difficulty, kind, helps, hinders }, ctx) {
      if (!(await ctx.state.get("open"))) throw fail("not_allowed", "Only what the player tries is rolled for, once");
      await ctx.state.set("open", false);
      const roll = () => 1 + Math.floor(ctx.random() * 20);
      const dice = Boolean(helps) === Boolean(hinders) ? [roll()] : [roll(), roll()];
      const rolled = helps ? Math.max(...dice) : Math.min(...dice);
      const needed = NEEDED[difficulty];
      const outcome = rolled >= needed ? "success" : rolled >= needed - COST ? "cost" : "failure";
      const settled = await settleCost(ctx, kind, difficulty, outcome);
      const row = (key: string, value: Text, values?: Record<string, string>) => ({ name: { key, values }, value });
      const uneven = (key: string): Text => (dice.length > 1 ? { key } : "");
      const rows = [
        row(difficulty, { key: "needed", values: { needed } }),
        ...(helps ? [row("helps", uneven("higher"), { helps })] : []),
        ...(hinders ? [row("hinders", uneven("lower"), { hinders })] : []),
        row("rolled", { key: outcome }, { dice: dice.join(" / ") }),
        ...(settled ? [row("price", settled.text)] : []),
      ];
      await ctx.show({ type: "card", title: { key: "title", values: { what } }, rows });
      await ctx.use.kernel.handoff({
        data: {
          reason: "check",
          tried: what,
          outcome,
          ...(kind && { kind }),
          ...(settled && { cost: settled.text }),
        },
      });
      return null;
    },
  });
