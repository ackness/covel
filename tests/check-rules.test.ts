import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SYSTEM, parseDice, resolveCheck, stepDifficulty, systemSchema } from "../plugins/checks/rules.ts";

/** Converts desired 1-based die faces (given die sides) into deterministic random() outputs. */
const faces = (sides: number, ...rolls: number[]) => {
  const queue = rolls.map((r) => (r - 0.5) / sides);
  return () => queue.shift() ?? 0.5;
};

test("parseDice accepts valid notation and rejects invalid or oversized dice", () => {
  assert.deepEqual(parseDice("1d20"), { count: 1, sides: 20, bonus: 0 });
  assert.deepEqual(parseDice("2d20kh1+3"), { count: 2, sides: 20, keep: { mode: "kh", count: 1 }, bonus: 3 });
  assert.deepEqual(parseDice("4d6kl2-1"), { count: 4, sides: 6, keep: { mode: "kl", count: 2 }, bonus: -1 });
  for (const bad of ["", "d20", "0d6", "101d6", "1d1", "1d1001", "2d6kh3", "2d6kh0", "2d6+1001", "1d20abc"]) {
    assert.equal(parseDice(bad), null, bad);
  }
});

test("resolveCheck supports d20, percentile, and pool mechanics with rating hook", () => {
  assert.equal(stepDifficulty("easy", 1), "normal");
  assert.equal(stepDifficulty("hard", 2), "extreme");

  assert.deepEqual(resolveCheck(DEFAULT_SYSTEM, "normal", "normal", "none", faces(20, 11)), {
    baseTarget: 11, target: 11, outcome: "success", diceText: "11", edgeHint: "",
  });
  const d20 = systemSchema.parse({ kind: "d20", dice: "2d6+1", targets: { easy: 8, normal: 10, hard: 12 }, partial: 3, critical: { success: 12, failure: 2 } });
  assert.equal(resolveCheck(d20, "normal", "normal", "none", faces(6, 5, 6)).outcome, "success");
  assert.equal(resolveCheck(d20, "normal", "normal", "none", faces(6, 6, 6)).outcome, "critical-success");
  assert.equal(resolveCheck(d20, "normal", "normal", "none", faces(6, 3, 3), 3).outcome, "success");

  const pct = systemSchema.parse({ kind: "percentile", base: 60, partial: 10, critical: { success: 5, failure: 96 } });
  assert.equal(resolveCheck(pct, "normal", "normal", "advantage", faces(100, 80, 40)).edgeHint, "lower");
  assert.equal(resolveCheck(pct, "normal", "hard", "none", faces(100, 40)).outcome, "cost");

  const pool = systemSchema.parse({ kind: "pool", dice: 3, sides: 10, success: 8, partial: 1, critical: { success: 3, failure: 2 } });
  assert.equal(resolveCheck(pool, "normal", "normal", "advantage", faces(10, 2, 8, 9, 10)).outcome, "critical-success");
  assert.equal(resolveCheck(pool, "easy", "easy", "none", faces(10, 1, 1, 4)).outcome, "critical-failure");
});
