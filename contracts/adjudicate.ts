import { z } from "zod";
import { defineContract, every, toFailure, type Ctx } from "#kernel";
import { sheet } from "./sheet.ts";

export const adjudicate = defineContract("adjudicate@1", {
  methods: {
    check: {
      description: "Check an attempted player action against public facts shared by all speakers. Return null if unconstrained.",
      input: z.object({ news: z.string(), before: z.string(), facts: z.array(z.string()) }),
      output: z.object({ outcome: z.enum(["partial", "blocked"]), ruling: z.string(), notice: z.string() }).nullable(),
      // Stateless, but model@1/text costs money and may only run in a write step.
      effect: "write",
    },
  },
});
export type Ruling = z.output<typeof adjudicate.methods.check.output>;
export const adjudicationUses = { adjudicators: every(adjudicate), sheets: every(sheet) };

export const isWorldRule = (id: string) => id === "time/rule" || id.startsWith("sheet/rule/");
const publicIds = new Set(["items", "items/shop", "scene/current", "time", "persona", "character/attributes", "combat.conditions"]);
const publicPrefix = /^(?:sheet|watch|relations|memory|dice\/harder)\//;

// Filter before crossing the contract boundary, even when the adjudicator is a third-party plugin.
export async function checkAction(
  ctx: Pick<Ctx<typeof adjudicationUses>, "use" | "signal">, news: string, before: string, groups: [string, string][][],
): Promise<Ruling> {
  const judge = ctx.use.adjudicators[0];
  if (!judge || !news.startsWith("[player]")) return null;
  try {
    const privateIds = await Promise.all(ctx.use.sheets.map((s) => s.hidden(null)));
    const hidden = new Set(privateIds.flat().map((id) => `sheet/${id}`));
    const rules: string[] = [], current: string[] = [];
    for (const group of groups) for (const [id, text] of group) {
      if (!text.trim() || hidden.has(id)) continue;
      if (isWorldRule(id)) rules.push(text);
      else if (publicIds.has(id) || publicPrefix.test(id)) current.push(text);
    }
    if (!rules.length && !current.length) return null;
    return await judge.check({ news, before, facts: [...rules, ...current] });
  } catch (error) {
    if (ctx.signal.aborted || toFailure(error).code === "cancelled") throw error;
    return null;
  }
}
