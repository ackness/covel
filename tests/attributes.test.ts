import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attributeMod,
  attributeModifier,
  attributeSchema,
  checkPointBuySetup,
  pointBuySchema,
  totalSpent,
  validateAllocation,
} from "../plugins/character/points.ts";

const dndAttrs = ["might", "agility", "endurance", "wits", "insight", "presence"].map((id) =>
  attributeSchema.parse({ id, name: id[0]!.toUpperCase() + id.slice(1), base: 8, min: 8, max: 15, formula: "score" }),
);
const dndBuy = pointBuySchema.parse({ budget: 27, costs: [0, 1, 2, 3, 4, 5, 7, 9] });

test("point-buy setup validates D&D cost tables, bounds, and exact budget reachability", () => {
  assert.equal(checkPointBuySetup(dndAttrs, dndBuy), null);
  assert.match(checkPointBuySetup([dndAttrs[0]!, dndAttrs[0]!], dndBuy)!, /same id/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [1, 2, 3, 4, 5, 6, 7, 8], exact: true })!, /start at 0/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 2, 1, 3, 4, 5, 7, 9], exact: true })!, /cannot decrease/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 1, 2], exact: true })!, /does not cover/);
  assert.match(checkPointBuySetup(dndAttrs.slice(0, 2), { budget: 25, costs: dndBuy.costs, exact: true })!, /cannot be reached/);
  assert.equal(checkPointBuySetup(dndAttrs.slice(0, 2), { budget: 18, costs: dndBuy.costs, exact: true }), null);
});

test("validateAllocation enforces exact budget, bounds, and cost table, and attributeModifier handles all 3 systems", () => {
  const valid = { might: 15, agility: 14, endurance: 13, wits: 12, insight: 10, presence: 8 };
  assert.equal(totalSpent(dndAttrs, valid, dndBuy), 27);
  assert.deepEqual(validateAllocation(dndAttrs, valid, dndBuy), valid);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, presence: 9 }, dndBuy), /above budget/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 14 }, dndBuy), /must spend all 27/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 16 }, dndBuy), /between 8 and 15/);
  assert.throws(() => validateAllocation(dndAttrs, { might: 15 }, dndBuy), /every declared attribute/);

  assert.equal(attributeMod(dndAttrs[0]!, 15), 2);
  assert.equal(attributeMod(dndAttrs[0]!, 8), -1);
  assert.deepEqual(attributeModifier(dndAttrs, valid, "might", "d20"), [{ reason: "Might (+2)", bonus: 2 }]);
  assert.deepEqual(attributeModifier(dndAttrs, valid, "presence", "d20"), [{ reason: "Presence (-1)", bonus: -1 }]);
  const skill = [attributeSchema.parse({ id: "wayfinding", name: "Wayfinding", base: 50, min: 10, max: 90, formula: "value", kinds: ["search"] })];
  assert.deepEqual(attributeModifier(skill, { wayfinding: 65 }, "search", "percentile"), [{ reason: "Wayfinding 65", rating: 65 }]);
  assert.deepEqual(attributeModifier(skill, { wayfinding: 4 }, "wayfinding", "pool"), [{ reason: "Wayfinding 4", rating: 4 }]);
});
