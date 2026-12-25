import { z } from "zod";
import { fail } from "#kernel";
import type { CheckModifier } from "#contracts/modifiers";

const idStr = z.string().trim().min(1).max(40).refine((id) => !(id in {}) && id !== "prototype", "this word means something else in the program");

export const attributeSchema = z.strictObject({
  id: idStr, name: z.string().trim().min(1),
  about: z.string().default("").describe("What checks this attribute covers, for the player and bookkeeper"),
  base: z.int(), min: z.int(), max: z.int(),
  kinds: z.array(z.string().trim().min(1).max(40)).default([]).describe("Check kinds this attribute applies to; defaults to its own id"),
  formula: z.enum(["score", "value", "range"]).default("score").describe("How the score becomes a d20 modifier: score = floor((v-10)/2), value = v, range = 0..10"),
}).refine(({ min, base, max }) => min <= base && base <= max && min < max, "base must lie between min and max");
export type Attribute = z.infer<typeof attributeSchema>;

export const pointBuySchema = z.strictObject({
  budget: z.int().min(0).max(500),
  costs: z.array(z.int().min(0)).min(2).optional().describe("Cumulative point cost for base + i; starts at 0 and never decreases"),
  exact: z.boolean().default(true).describe("Whether the entire budget must be spent"),
});
export type PointBuy = z.infer<typeof pointBuySchema>;

export const signed = (n: number) => (n >= 0 ? `+${n}` : String(n));

export function attributeMod(attr: Attribute, value: number): number {
  if (attr.formula === "value") return value;
  if (attr.formula === "range") return Math.round(((value - attr.min) / (attr.max - attr.min)) * 10);
  return Math.floor((value - 10) / 2);
}

/** Point cost of setting `attr` to `score` (linear above `base` unless a cumulative `costs` table is set). */
export function scoreCost(attr: Attribute, score: number, pointBuy: PointBuy): number {
  const offset = score - attr.base;
  if (!pointBuy.costs) return offset;
  if (offset < 0 || offset >= pointBuy.costs.length) throw fail("invalid_input", `${attr.id} cannot be set to ${score}`);
  return pointBuy.costs[offset]!;
}

export function totalSpent(attributes: Attribute[], scores: Record<string, number>, pointBuy: PointBuy): number {
  return attributes.reduce((sum, attr) => sum + scoreCost(attr, scores[attr.id] ?? attr.base, pointBuy), 0);
}

/** Validates attribute and point-buy rules at game creation; returns an error message or null. */
export function checkPointBuySetup(attributes: Attribute[], pointBuy?: PointBuy): string | null {
  const ids = attributes.map((a) => a.id);
  if (new Set(ids).size !== ids.length) return "two attributes have the same id";
  if (!pointBuy) return null;
  if (pointBuy.costs) {
    if (pointBuy.costs[0] !== 0) return "pointBuy.costs must start at 0";
    for (let i = 1; i < pointBuy.costs.length; i++)
      if (pointBuy.costs[i]! < pointBuy.costs[i - 1]!) return "pointBuy.costs cannot decrease";
    for (const attr of attributes) {
      if (attr.min < attr.base) return `${attr.id} min cannot be below base when pointBuy.costs is set`;
      if (attr.max - attr.base >= pointBuy.costs.length) return `pointBuy.costs does not cover ${attr.id} max ${attr.max}`;
    }
  }
  if (pointBuy.budget === 0) return null;
  if (attributes.length === 0) return "pointBuy requires at least one attribute";
  if (attributes.length > 40) return "pointBuy supports at most 40 attributes";
  if (!pointBuy.costs) {
    // Linear spend covers every integer in [minTotal, maxTotal]; base values always spend 0 <= budget.
    const maxTotal = attributes.reduce((sum, a) => sum + (a.max - a.base), 0);
    return pointBuy.exact && pointBuy.budget > maxTotal ? `pointBuy budget ${pointBuy.budget} cannot be reached` : null;
  }
  let reachable = new Set([0]);
  for (const attr of attributes) {
    const stepCosts: number[] = [];
    for (let i = 0; i <= attr.max - attr.base; i++) {
      const cost = pointBuy.costs[i]!;
      if (cost > pointBuy.budget) break;
      if (stepCosts.at(-1) !== cost) stepCosts.push(cost);
    }
    const next = new Set<number>();
    for (const prev of reachable)
      for (const cost of stepCosts) {
        if (prev + cost > pointBuy.budget) break;
        next.add(prev + cost);
      }
    reachable = next;
  }
  if (pointBuy.exact ? !reachable.has(pointBuy.budget) : reachable.size === 0)
    return `pointBuy budget ${pointBuy.budget} cannot be reached`;
  return null;
}

/** Validates a full submitted allocation against bounds and budget; throws fail("invalid_input") on violation. */
export function validateAllocation(attributes: Attribute[], scores: Record<string, number>, pointBuy: PointBuy): Record<string, number> {
  const keys = Object.keys(scores);
  if (keys.length !== attributes.length || attributes.some((a) => !Object.hasOwn(scores, a.id)))
    throw fail("invalid_input", "Allocation must include every declared attribute and no others");
  for (const attr of attributes) {
    const val = scores[attr.id]!;
    const lo = pointBuy.costs ? attr.base : attr.min;
    if (val < lo || val > attr.max) throw fail("invalid_input", `${attr.id} must lie between ${lo} and ${attr.max}`);
  }
  const spent = totalSpent(attributes, scores, pointBuy);
  if (spent > pointBuy.budget) throw fail("invalid_input", `Allocation spends ${spent} points, above budget ${pointBuy.budget}`);
  if (pointBuy.exact && spent !== pointBuy.budget) throw fail("invalid_input", `Allocation spends ${spent} points; must spend all ${pointBuy.budget}`);
  return Object.fromEntries(attributes.map((a) => [a.id, scores[a.id]!]));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Computes the attribute contribution to a check under d20, percentile, or pool rules. */
export function attributeModifier(attributes: Attribute[], scores: Record<string, number>, kind: string, system: "d20" | "percentile" | "pool"): CheckModifier[] {
  if (!kind || attributes.length === 0) return [];
  const attr = attributes.find((a) => same(a.id, kind) || a.kinds.some((k) => same(k, kind)));
  if (!attr) return [];
  const val = scores[attr.id] ?? attr.base;
  if (system === "d20") { const mod = attributeMod(attr, val); return [{ reason: `${attr.name} (${signed(mod)})`, bonus: mod }]; }
  return [{ reason: `${attr.name} ${val}`, rating: val }];
}
