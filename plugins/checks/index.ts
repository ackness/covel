import { z } from "zod";
import { definePlugin, fail, kernel, type Ctx, type Text } from "#kernel";
import { check } from "#contracts/check";
import { facts } from "#contracts/facts";

/** What a die of twenty sides has to reach; up to COST less is a success with a price. */
const NEEDED = { easy: 7, normal: 11, hard: 15 };
const COST = 3;

const uses = { kernel };
const state = {
  /** Whether the newest passage answers the player; null before the first one. A result never leads to another roll. */
  open: z.boolean().nullable().default(null),
};

/** Dice for what may fail. The difficulty is set before the roll, so no model decides how it goes. */
export const checks = definePlugin({ id: "official.checks", uses, state })
  .provide(facts, {
    async tell({ news }, ctx) {
      const isNew = (await ctx.state.get("open")) === null;
      await ctx.state.set("open", news.startsWith("[player]"));
      return isNew ? ctx.t("rules") : "";
    },
    check: async () => "",
  })
  .provide(check, {
    async attempt({ what, difficulty, helps, hinders }, ctx: Ctx<typeof uses, typeof state>) {
      if (!(await ctx.state.get("open"))) throw fail("not_allowed", "Only what the player tries is rolled for, once");
      await ctx.state.set("open", false);
      const roll = () => 1 + Math.floor(ctx.random() * 20);
      const dice = Boolean(helps) === Boolean(hinders) ? [roll()] : [roll(), roll()];
      const rolled = helps ? Math.max(...dice) : Math.min(...dice);
      const needed = NEEDED[difficulty];
      const outcome = rolled >= needed ? "success" : rolled >= needed - COST ? "cost" : "failure";
      const row = (key: string, value: Text, values?: Record<string, string>) => ({ name: { key, values }, value });
      const uneven = (key: string): Text => (dice.length > 1 ? { key } : "");
      const rows = [
        row(difficulty, { key: "needed", values: { needed } }),
        ...(helps ? [row("helps", uneven("higher"), { helps })] : []),
        ...(hinders ? [row("hinders", uneven("lower"), { hinders })] : []),
        row("rolled", { key: outcome }, { dice: dice.join(" / ") }),
      ];
      await ctx.show({ type: "card", title: { key: "title", values: { what } }, rows });
      await ctx.use.kernel.handoff({ data: { reason: "check", tried: what, outcome: outcome === "cost" ? "success at a cost" : outcome } });
      return null;
    },
  });
