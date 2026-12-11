import { describe, expect, it } from "vitest";
import {
  abilityModifier,
  attackResult,
  readFoe,
  readRules,
  receiptProblem,
  resolveRound,
  restOf,
  startFoes,
} from "../lib/rules.js";
import { fightPlan, hound } from "./fixtures.js";

const hit = (attack = {}) => ({
  attack: { target: "barrow-hound", attribute: "might", hit: true, ...attack },
});

describe("encounter rules", () => {
  it("turns ability scores into D&D modifiers", () => {
    const rules = readRules({});
    expect(
      [1, 8, 9, 10, 11, 16, 20].map((score) => abilityModifier(rules, score)),
    ).toEqual([-5, -1, -1, 0, 0, 3, 5]);
    expect(abilityModifier(readRules({ rating: "value" }), 3)).toBe(3);
  });

  it("hits on a natural 20 and misses on a natural 1, whatever the total", () => {
    const attack = (natural) =>
      attackResult({
        natural,
        bonus: 0,
        armorClass: 30,
        damage: "1d6",
        rolls: [2],
        critRolls: [5],
      });
    expect(attack(20)).toMatchObject({ hit: true, critical: true, damage: 7 });
    expect(
      attackResult({
        natural: 1,
        bonus: 50,
        armorClass: 2,
        damage: 3,
        rolls: [],
        critRolls: [],
      }),
    ).toMatchObject({ hit: false, damage: 0 });
    // A hit does at least 1 even with a negative modifier.
    expect(
      attackResult({
        natural: 15,
        bonus: 0,
        armorClass: 10,
        damage: "1d4",
        damageBonus: -3,
        rolls: [1],
        critRolls: [1],
      }).damage,
    ).toBe(1);
  });

  it("numbers several foes of one kind", () => {
    expect(
      startFoes({ "barrow-hound": hound }, [
        "barrow-hound",
        "barrow-hound",
      ]).map(({ key, name }) => [key, name]),
    ).toEqual([
      ["barrow-hound-1", "Barrow hound 1"],
      ["barrow-hound-2", "Barrow hound 2"],
    ]);
    expect(startFoes({}, ["ghost"])).toBeNull();
  });

  it("keeps numbered foes apart from a foe whose id looks numbered", () => {
    const wolf = { ...hound, id: "wolf", name: "Wolf" };
    const big = { ...hound, id: "wolf-2", name: "Big wolf" };
    const keys = startFoes({ wolf, "wolf-2": big }, [
      "wolf",
      "wolf",
      "wolf-2",
    ]).map(({ key }) => key);
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual(
      expect.arrayContaining(["wolf-1", "wolf-2", "wolf-2-2"]),
    );
  });

  it("refuses receipts that do not fit the fight", () => {
    const idle = { ...fightPlan(), active: false, foes: [] };
    expect(receiptProblem(idle, { start: ["ghost"] })).toMatch(
      /unknown foe ids: ghost/,
    );
    // Names on Object.prototype are not foes either.
    expect(
      receiptProblem(idle, { start: ["toString", "constructor"] }),
    ).toMatch(/unknown foe ids: toString, constructor/);
    expect(receiptProblem(idle, hit())).toMatch(/no fight is on/);
    expect(receiptProblem(idle, { start: ["barrow-hound"] })).toBeUndefined();
    const plan = fightPlan();
    expect(receiptProblem(plan, { start: ["barrow-hound"] })).toMatch(
      /already on/,
    );
    expect(receiptProblem(plan, hit({ target: "ghost" }))).toMatch(
      /standing foe: barrow-hound/,
    );
    expect(receiptProblem(plan, hit({ attribute: "wits" }))).toMatch(
      /might, agility/,
    );
    expect(receiptProblem(plan, { end: "won" })).toMatch(/fled or parley/);
    expect(receiptProblem(plan, {})).toBeUndefined();
  });

  it("plays a round: the player's attack, then each standing foe's", () => {
    const result = resolveRound(fightPlan(), hit());
    expect(result.attack).toMatchObject({
      hit: true,
      damage: 7,
      before: 11,
      after: 4,
      status: "active",
      text: "15 + 5 = 20 vs AC 12",
    });
    expect(result.foeAttacks).toEqual([
      expect.objectContaining({
        hit: true,
        damage: 5,
        before: 12,
        after: 7,
        text: "10 + 4 = 14 vs AC 12",
      }),
    ]);
    expect(result.end).toBeUndefined();
    // Disadvantage keeps the 4: 4 + 5 misses AC 12.
    expect(
      resolveRound(fightPlan(), hit({ edge: "disadvantage", hit: false }))
        .attack,
    ).toMatchObject({ hit: false, damage: 0 });
  });

  it("ends the fight when no foe stands: defeated by a critical hit, or fled", () => {
    const critical = resolveRound(fightPlan({ attack: [20, 3] }), hit());
    expect(critical.attack).toMatchObject({
      critical: true,
      damage: 13,
      after: 0,
      status: "defeated",
    });
    expect(critical.foeAttacks).toEqual([]);
    expect(critical.end).toBe("victory");
    const routed = resolveRound(fightPlan({ damage: [5] }), hit());
    expect(routed.attack).toMatchObject({ after: 3, status: "fled" });
    expect(routed.end).toBe("victory");
  });

  it("downs the player at 0 hit points, and later foes do not attack", () => {
    const second = {
      key: "hound-2",
      id: "barrow-hound",
      name: "Hound 2",
      hp: 11,
      maxHp: 11,
      armorClass: 12,
      attack: 4,
      damage: "1d6+2",
      status: "active",
    };
    const plan = fightPlan({
      hp: 4,
      standing: [{ ...fightPlan().foes[0] }, second],
    });
    const result = resolveRound(plan, {});
    expect(result.foeAttacks.map(({ key, after }) => [key, after])).toEqual([
      ["barrow-hound", 0],
    ]);
    expect(result.end).toBe("downed");
  });

  it("parley stops the foes' attacks; fleeing comes after them", () => {
    expect(resolveRound(fightPlan(), { end: "parley" })).toMatchObject({
      foeAttacks: [],
      end: "parley",
      player: { after: 12 },
    });
    expect(resolveRound(fightPlan(), { end: "fled" })).toMatchObject({
      end: "fled",
      player: { after: 7 },
    });
  });

  it("rolls initiative at the start and sorts the foes by it", () => {
    const fast = { ...hound, id: "fast", name: "Fast", initiative: 5 };
    const idle = {
      ...fightPlan(),
      active: false,
      foes: [],
      available: { "barrow-hound": hound, fast },
      // The player's d20, then one for each foe in the order named.
      dice: { initiative: [12, 3, 8, 15] },
    };
    const result = resolveRound(idle, {
      start: ["barrow-hound", "fast", "barrow-hound"],
    });
    // 12 + the player's bonus 2.
    expect(result.initiative).toBe(14);
    expect(result.foes.map(({ key, initiative }) => [key, initiative])).toEqual(
      [
        ["barrow-hound-2", 15],
        ["fast", 13],
        ["barrow-hound-1", 3],
      ],
    );
  });

  it("lets faster foes attack before the player, who may go down first", () => {
    const quick = { ...fightPlan().foes[0], initiative: 15 };
    const result = resolveRound(fightPlan({ standing: [quick] }), hit());
    expect(result.opening).toEqual([
      expect.objectContaining({ key: "barrow-hound", before: 12, after: 7 }),
    ]);
    expect(result.foeAttacks).toEqual([]);
    expect(result.attack).toMatchObject({ hit: true, after: 4 });

    const downing = fightPlan({ standing: [quick], hp: 4 });
    expect(receiptProblem(downing, hit())).toMatch(/downed before acting/);
    expect(resolveRound(downing, {})).toMatchObject({
      attack: undefined,
      end: "downed",
      player: { after: 0 },
    });
  });

  it("reads a foe's initiative and on-hit condition, and drops a malformed one", () => {
    expect(
      readFoe({
        ...hound,
        initiative: 2,
        onHit: { condition: "prone", save: "might", dc: 11 },
      }),
    ).toMatchObject({
      initiative: 2,
      onHit: { condition: "prone", save: "might", dc: 11 },
    });
    expect(
      readFoe({ ...hound, onHit: { condition: "cursed", dc: 11 } }),
    ).not.toHaveProperty("onHit");
  });

  it("leaves a condition on a failed saving throw, and it hinders the player's attacks", () => {
    const biter = {
      ...fightPlan().foes[0],
      onHit: { condition: "poisoned", save: "might", dc: 14 },
    };
    // A save of 10 + might 3 = 13 misses DC 14.
    const poisoned = resolveRound(fightPlan({ standing: [biter] }), {});
    expect(poisoned.foeAttacks[0].save).toEqual({
      condition: "poisoned",
      saved: false,
      text: "10 + 3 = 13 vs DC 14",
    });
    expect(poisoned.conditions).toEqual(["poisoned"]);
    const saved = resolveRound(
      fightPlan({ standing: [biter], foes: { "barrow-hound": { save: 11 } } }),
      {},
    );
    expect(saved.conditions).toEqual([]);

    // Poisoned: the 15 and the 4 give disadvantage, which an advantage cancels.
    const next = fightPlan({ player: { conditions: ["poisoned"] } });
    expect(resolveRound(next, hit({ hit: false })).attack).toMatchObject({
      edge: "disadvantage",
      hit: false,
    });
    expect(resolveRound(next, hit({ edge: "advantage" })).attack).toMatchObject(
      { hit: true, damage: 7 },
    );
    expect(receiptProblem(next, hit())).toBeUndefined();
  });

  it("gives foes advantage on a prone player until the player gets up", () => {
    const quick = { ...fightPlan().foes[0], key: "quick", initiative: 15 };
    const slow = { ...fightPlan().foes[0], key: "slow" };
    const plan = fightPlan({
      standing: [quick, slow],
      player: { conditions: ["prone"] },
      // 2 misses AC 12, 18 hits: advantage keeps the 18.
      foes: { quick: { d20: [2, 18] }, slow: { d20: [2, 18] } },
    });
    const result = resolveRound(plan, {});
    expect(result.opening[0]).toMatchObject({ edge: "advantage", hit: true });
    expect(result.stood).toBe(true);
    expect(result.foeAttacks[0]).toMatchObject({ hit: false });
    expect(result.foeAttacks[0]).not.toHaveProperty("edge");
  });

  it("heals with an item instead of attacking", () => {
    const plan = fightPlan({
      hp: 5,
      player: { heals: [{ name: "Potion", heal: "2d4+2", quantity: 2 }] },
      heals: { Potion: [3, 4] },
    });
    expect(receiptProblem(plan, { use: "Bread" })).toMatch(/carries: Potion/);
    expect(receiptProblem(plan, { ...hit(), use: "Potion" })).toMatch(
      /one action/,
    );
    expect(resolveRound(plan, { use: "Potion" })).toMatchObject({
      attack: undefined,
      use: { item: "Potion", amount: 9, before: 5, after: 12 },
      // The hound still bites: 12 → 7.
      player: { before: 5, after: 7 },
    });
  });

  it("rests: a short rest spends hit dice until full, a long rest restores half of them", () => {
    const idle = (hp, left = 2) => ({
      ...fightPlan({ hp, player: { hitDice: { die: "1d8", max: 2, left } } }),
      active: false,
      foes: [],
      dice: { hitDice: [5, 6].slice(0, left), heals: {} },
    });
    expect(restOf(idle(4), "short")).toMatchObject({
      cameTo: false,
      hp: 12,
      spent: [5, 6],
      hitDice: { before: 2, after: 0 },
    });
    // One die is enough from 8; at 0 the player first comes to with 1.
    expect(restOf(idle(8), "short")).toMatchObject({ hp: 12, spent: [5] });
    expect(restOf(idle(0, 1), "short")).toMatchObject({
      cameTo: true,
      hp: 6,
      hitDice: { after: 0 },
    });
    // SRD 5.1: half the hit dice (at least one) come back, not all.
    expect(restOf(idle(0, 0), "long")).toMatchObject({
      cameTo: true,
      hp: 12,
      hitDice: { before: 0, after: 1 },
    });
    const five = (left) => ({
      ...idle(4),
      player: {
        ...idle(4).player,
        hitDice: { die: "1d8", max: 5, left },
      },
    });
    expect(restOf(five(0), "long").hitDice.after).toBe(2);
    expect(restOf(five(4), "long").hitDice.after).toBe(5);
    expect(resolveRound(idle(4), { rest: "short" })).toMatchObject({
      kind: "rest",
      player: { before: 4, after: 12 },
    });
    expect(receiptProblem(idle(0), { start: ["barrow-hound"] })).toMatch(
      /down at 0 hit points/,
    );
    expect(receiptProblem(idle(4), { rest: "nap" })).toMatch(/short or long/);
    expect(
      receiptProblem(idle(4), { rest: "short", start: ["barrow-hound"] }),
    ).toMatch(/exactly one/);
    expect(receiptProblem(fightPlan(), { rest: "short" })).toMatch(
      /already on/,
    );
  });

  it("reads hit dice and initiative rules", () => {
    expect(
      readRules({
        hitDie: "1d10",
        hitDice: 3,
        restAttribute: "endurance",
        initiativeAttribute: "wits",
      }),
    ).toMatchObject({
      hitDie: "1d10",
      hitDice: 3,
      restAttribute: "endurance",
      initiativeAttribute: "wits",
    });
    expect(readRules({ hitDie: "2d6", hitDice: -1 })).toMatchObject({
      hitDie: "1d8",
      hitDice: 2,
    });
  });
});
