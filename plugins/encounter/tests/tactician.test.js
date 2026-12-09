import { describe, expect, it } from "vitest";
import { storyContextContributionSchema } from "@covel/plugin-handlers-utils";
import handler from "../runtimes/tactician/handler.js";
import { planOf } from "../lib/turn-pool.js";
import { fightPlan, hound, makeCtx, rules } from "./fixtures.js";

describe("encounter tactician", () => {
  it("says nothing without foes and without a fight", async () => {
    const result = await handler(makeCtx());
    expect(result.value).toEqual({ plan: null, storyContext: null });
  });

  it("lists the foes the story may start a fight with", async () => {
    const result = await handler(
      makeCtx({ data: { foes: { "barrow-hound": hound } } }),
    );
    expect(result.value.plan.active).toBe(false);
    expect(result.value.storyContext).toContain("`barrow-hound` Barrow hound");
    expect(result.value.storyContext).toContain("with `start` alone");
    expect(
      storyContextContributionSchema.parse(result.value.storyContext),
    ).toBeTruthy();
  });

  it("rolls the round and arms the player from the bag", async () => {
    const ctx = makeCtx({
      data: {
        foes: { "barrow-hound": hound },
        combat: { rules },
        encounter: {
          current: { active: true, round: 2, foes: fightPlan().foes },
        },
      },
      items: [
        {
          name: "Sword",
          quantity: 1,
          equipped: true,
          effects: { damage: "1d8" },
        },
        {
          name: "Dagger",
          quantity: 1,
          equipped: true,
          effects: { damage: "1d4" },
        },
        {
          name: "Axe",
          quantity: 1,
          equipped: false,
          effects: { damage: "2d6" },
        },
        { name: "Leather", quantity: 1, equipped: true, effects: { armor: 1 } },
      ],
    });
    const { plan, storyContext } = (await handler(ctx)).value;
    expect(plan.round).toBe(3);
    expect(plan.player).toMatchObject({
      hp: 12,
      maxHp: 12,
      // 10 + agility 14 (+2) + leather 1
      armorClass: 13,
      damage: "1d8",
      weapon: "Sword",
      attacks: [
        { id: "might", modifier: 3, bonus: 5 },
        { id: "agility", modifier: 2, bonus: 4 },
      ],
    });
    expect(plan.dice.attack).toHaveLength(2);
    expect(plan.dice.damage).toHaveLength(1);
    expect(Object.keys(plan.dice.foes)).toEqual(["barrow-hound"]);
    expect(storyContext).toContain("## Fight: round 3");
    expect(storyContext).toContain("`barrow-hound` + `might` (Might +5)");
    expect(storyContext).toContain("Your friends drag you out.");
    expect(planOf(ctx.sessionId, ctx.turnId)).toBe(plan);
  });

  it("writes the note in Chinese for a Chinese session", async () => {
    const ctx = makeCtx({
      locale: "zh-CN",
      data: {
        encounter: {
          current: { active: true, round: 0, foes: fightPlan().foes },
        },
      },
    });
    expect((await handler(ctx)).value.storyContext).toContain(
      "## 战斗：第 1 轮",
    );
  });
});
