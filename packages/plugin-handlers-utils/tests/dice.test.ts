// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  attributeRating,
  DEFAULT_CHECK_SYSTEM,
  formatDice,
  isCheckDice,
  outcomeRuns,
  parseDice,
  readCheckSystem,
  resolveSystemCheck,
  rollCheck,
  rollDice,
  type CheckSystem,
} from "../src/dice.js";

/** A random source that returns the given dice in order. */
function fixed(...values: number[]) {
  let index = 0;
  return (min: number, max: number) => {
    const value = values[index++];
    if (value === undefined || value < min || value >= max)
      throw new Error("no die left");
    return value;
  };
}

function system(raw: unknown): CheckSystem {
  const read = readCheckSystem(raw);
  if (!read.ok) throw new Error(read.error);
  return read.system;
}

describe("dice notation", () => {
  it.each([
    ["d20", "1d20"],
    ["2d20kh1", "2d20kh1"],
    ["4D6KH3", "4d6kh3"],
    ["2d20kl1", "2d20kl1"],
    ["3d6 + 2", "3d6+2"],
    ["1d8-1", "1d8-1"],
  ])("reads %s as %s", (input, notation) => {
    const parsed = parseDice(input);
    expect(parsed.ok && formatDice(parsed.spec)).toBe(notation);
  });

  it.each([
    ["2x6", "invalid-notation"],
    ["0d6", "invalid-count"],
    ["101d6", "invalid-count"],
    ["1d1", "invalid-sides"],
    ["2d6kh3", "invalid-keep"],
  ])("refuses %s", (input, code) => {
    expect(parseDice(input)).toEqual({ ok: false, code });
  });

  it("keeps the highest or lowest dice and adds the bonus", () => {
    const high = parseDice("4d6kh3+1");
    const low = parseDice("2d20kl1");
    if (!high.ok || !low.ok) throw new Error("parse");
    expect(rollDice(high.spec, fixed(2, 6, 1, 5))).toEqual({
      notation: "4d6kh3+1",
      rolls: [2, 6, 1, 5],
      kept: [2, 6, 5],
      total: 14,
    });
    expect(rollDice(low.spec, fixed(17, 4)).total).toBe(4);
  });
});

describe("check systems", () => {
  it("keeps the old d20 rules when a world names no system", () => {
    expect(readCheckSystem(undefined)).toEqual({
      ok: true,
      system: DEFAULT_CHECK_SYSTEM,
    });
    const check = (die: number, rating: number) =>
      resolveSystemCheck(
        DEFAULT_CHECK_SYSTEM,
        { rolls: [die] },
        rating,
        "normal",
      );
    expect(check(8, 4)).toMatchObject({
      outcome: "success",
      score: 12,
      target: 12,
      text: "8 + 4 = 12 vs DC 12",
    });
    expect(check(7, 4).outcome).toBe("failure");
    expect(check(20, 0).outcome).toBe("critical-success");
    expect(check(1, 10).outcome).toBe("critical-failure");
    // A bonus in the notation counts toward the total, not the natural roll.
    const bonus = system({
      resolution: "total",
      dice: "2d6+1",
      targets: { easy: 6, normal: 8, hard: 10, extreme: 12 },
      critical: { success: 12, failure: 2 },
    });
    const rolled = (rolls: number[]) =>
      resolveSystemCheck(bonus, { rolls }, 0, "normal");
    expect(rolled([6, 5])).toMatchObject({ outcome: "success", score: 12 });
    expect(rolled([6, 6]).outcome).toBe("critical-success");
    expect(rolled([1, 1]).outcome).toBe("critical-failure");
    expect(attributeRating(DEFAULT_CHECK_SYSTEM, 2, { min: 0, max: 5 })).toBe(
      4,
    );
  });

  it("rounds a fractional value rating down to a whole number", () => {
    const percent = system({
      resolution: "under",
      dice: "1d100",
      rating: "value",
      targets: {
        easy: { percent: 100 },
        normal: { percent: 100 },
        hard: { percent: 50 },
        extreme: { percent: 20 },
      },
    });
    expect(attributeRating(percent, 12.5)).toBe(12);
  });

  const dnd = system({
    resolution: "total",
    dice: "1d20",
    rating: "score",
    targets: { easy: 10, normal: 15, hard: 20, extreme: 25 },
    edge: true,
  });

  it("follows ability-score checks with advantage and disadvantage", () => {
    expect([8, 10, 15, 3].map((score) => attributeRating(dnd, score))).toEqual([
      -1, 0, 2, -4,
    ]);
    const dice = { rolls: [9], second: [16] };
    expect(resolveSystemCheck(dnd, dice, 2, "normal").outcome).toBe("failure");
    expect(
      resolveSystemCheck(dnd, dice, 2, "normal", "advantage"),
    ).toMatchObject({ outcome: "success", dice: [16], otherDice: [9] });
    expect(
      resolveSystemCheck(dnd, dice, 2, "easy", "disadvantage"),
    ).toMatchObject({ outcome: "success", dice: [9] });
    // Ability checks have no criticals unless the world names them.
    expect(
      resolveSystemCheck(dnd, { rolls: [20], second: [1] }, -1, "extreme")
        .outcome,
    ).toBe("failure");
    expect(isCheckDice(dnd, dice)).toBe(true);
    expect(isCheckDice(dnd, { rolls: [9] })).toBe(false);
    expect(rollCheck(dnd, fixed(4, 12))).toEqual({ rolls: [4], second: [12] });
  });

  it("gives partial successes on 2d6 plus a stat", () => {
    const pbta = system({
      resolution: "total",
      dice: "2d6",
      rating: "value",
      limit: 3,
      targets: { easy: 8, normal: 10, hard: 12, extreme: 14 },
      partial: 3,
    });
    const outcome = (a: number, b: number, rating: number) =>
      resolveSystemCheck(pbta, { rolls: [a, b] }, rating, "normal").outcome;
    expect([
      outcome(3, 2, 1),
      outcome(4, 2, 1),
      outcome(5, 4, 1),
      outcome(6, 5, -1),
    ]).toEqual(["failure", "partial-success", "success", "success"]);
  });

  it("rolls under a share of a percentage skill", () => {
    const d100 = system({
      resolution: "under",
      dice: "1d100",
      targets: {
        easy: { percent: 100 },
        normal: { percent: 100 },
        hard: { percent: 50 },
        extreme: { percent: 20 },
      },
      critical: { success: 1, failure: 100 },
    });
    const check = (die: number, difficulty: "normal" | "hard" | "extreme") =>
      resolveSystemCheck(d100, { rolls: [die] }, 60, difficulty);
    expect([
      check(55, "normal").outcome,
      check(55, "hard").outcome,
      check(12, "extreme").outcome,
      check(13, "extreme").outcome,
    ]).toEqual(["success", "failure", "success", "failure"]);
    expect(check(1, "extreme").outcome).toBe("critical-success");
    expect(check(100, "normal").text).toBe("100 vs ≤ 60");
    // Advantage under a target keeps the lower roll.
    const edged = system({
      resolution: "under",
      dice: "3d6",
      rating: "value",
      limit: 18,
      edge: true,
      targets: {
        easy: { shift: 4 },
        normal: {},
        hard: { shift: -4 },
        extreme: { shift: -8 },
      },
    });
    expect(
      resolveSystemCheck(
        edged,
        { rolls: [6, 6, 1], second: [2, 2, 2] },
        11,
        "normal",
        "advantage",
      ),
    ).toMatchObject({ outcome: "success", score: 6 });
  });

  it("counts successes in a pool of as many dice as the rating", () => {
    const pool = system({
      resolution: "pool",
      sides: 10,
      success: 8,
      targets: { easy: 1, normal: 2, hard: 3, extreme: 4 },
      partial: 1,
      critical: { success: 5, failure: 1 },
    });
    const dice = { rolls: [9, 3, 1, 10, 8, 9, 10, 2, 2, 2] };
    const check = (rating: number) =>
      resolveSystemCheck(pool, dice, rating, "hard");
    expect([0, 1, 4, 5, 7].map((rating) => check(rating).outcome)).toEqual([
      "failure",
      "failure",
      "partial-success",
      "success",
      "critical-success",
    ]);
    expect(check(4).text).toBe("4d10 [9, 3, 1, 10] → 2 ≥8 vs 3");
    expect(
      resolveSystemCheck(
        pool,
        { rolls: [1, 2, 9, 9, 9, 9, 9, 9, 9, 9] },
        2,
        "easy",
      ).outcome,
    ).toBe("critical-failure");
    expect(rollCheck(pool, fixed(...dice.rolls)).rolls).toHaveLength(10);
  });

  it("describes a check as runs of outcomes over every rating", () => {
    expect(outcomeRuns(DEFAULT_CHECK_SYSTEM, { rolls: [8] }, "normal")).toEqual(
      [
        { from: -10, to: 3, outcome: "failure" },
        { from: 4, to: 10, outcome: "success" },
      ],
    );
    expect(
      outcomeRuns(DEFAULT_CHECK_SYSTEM, { rolls: [20] }, "extreme"),
    ).toEqual([{ from: -10, to: 10, outcome: "critical-success" }]);
  });

  it.each([
    [{ resolution: "dice" }, "resolution must be total, under or pool"],
    [
      { resolution: "total", dice: "1d20", targets: { easy: 5 } },
      "targets.normal is invalid",
    ],
    [
      { resolution: "pool", sides: 10, success: 11, targets: {} },
      "success must be a face of the die",
    ],
    [
      { resolution: "under", dice: "1d100", partial: 2, targets: {} },
      "partial is not used by under checks",
    ],
    [
      { resolution: "pool", sides: 10, success: 8, critical: { failure: 0 } },
      "critical.failure must be a positive integer",
    ],
    [
      {
        resolution: "total",
        dice: "1d20",
        targets: { easy: 20, normal: 10, hard: 15, extreme: 25 },
      },
      "targets.normal makes a check easier than targets.easy; each difficulty must be at least as hard as the one before",
    ],
    [
      {
        resolution: "pool",
        sides: 10,
        success: 8,
        targets: { easy: 1, normal: 2, hard: 3, extreme: 2 },
      },
      "targets.extreme makes a check easier than targets.hard; each difficulty must be at least as hard as the one before",
    ],
    [
      {
        resolution: "under",
        dice: "1d100",
        targets: {
          easy: { percent: 100 },
          normal: { percent: 100 },
          hard: { percent: 50, shift: 5 },
          extreme: { percent: 20 },
        },
      },
      "targets.hard makes a check easier than targets.normal; each difficulty must be at least as hard as the one before",
    ],
  ])("tells the author what is wrong with %j", (raw, error) => {
    expect(readCheckSystem(raw)).toEqual({ ok: false, error });
  });
});
