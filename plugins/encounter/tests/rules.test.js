import { describe, expect, it } from "vitest";
import {
  abilityModifier,
  attackResult,
  readRules,
  receiptProblem,
  resolveRound,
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

  it("refuses receipts that do not fit the fight", () => {
    const idle = { ...fightPlan(), active: false, foes: [] };
    expect(receiptProblem(idle, { start: ["ghost"] })).toMatch(
      /unknown foe ids: ghost/,
    );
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
});
