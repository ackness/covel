import { describe, expect, it } from "vitest";
import { storyContextContributionSchema } from "@covel/plugin-handlers-utils";
import handler from "../runtimes/tactician/handler.js";
import { planOf } from "../lib/turn-pool.js";
import { fightPlan, hound, makeCtx, rules, schema } from "./fixtures.js";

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
    expect(result.value.storyContext).toContain('`rest: "long"`');
    // Initiative for the player and each foe the story may name.
    expect(result.value.plan.dice.initiative).toHaveLength(7);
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
          current: {
            active: true,
            playerId: "p1",
            round: 2,
            foes: fightPlan().foes,
          },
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
          current: {
            active: true,
            playerId: "p1",
            round: 0,
            foes: fightPlan().foes,
          },
        },
      },
    });
    expect((await handler(ctx)).value.storyContext).toContain(
      "## 战斗：第 1 轮",
    );
  });

  it("reads the hit dice left and the healing items carried, equipped or not", async () => {
    const ctx = makeCtx({
      fields: { hp: 5 },
      data: {
        foes: { "barrow-hound": hound },
        combat: { rules: { ...rules, restAttribute: "might", hitDice: 3 } },
        vigor: { p1: { hitDice: 1 } },
      },
      items: [
        {
          name: "Potion",
          quantity: 2,
          equipped: false,
          effects: { heal: "2d4+2" },
        },
      ],
    });
    const { plan, storyContext } = (await handler(ctx)).value;
    expect(plan.player).toMatchObject({
      hp: 5,
      restModifier: 3,
      initiativeBonus: 2,
      hitDice: { die: "1d8", max: 3, left: 1 },
      heals: [{ name: "Potion", heal: "2d4+2", quantity: 2 }],
    });
    expect(plan.dice.hitDice).toHaveLength(1);
    expect(plan.dice.heals.Potion).toHaveLength(2);
    expect(storyContext).toContain("hit dice left 1/3 (1d8)");
    expect(storyContext).toContain('`use: "Potion"` (2 left)');
  });

  it("caps hit points at the character's own maximum when the world keeps one", async () => {
    const withMax = {
      ...schema,
      attributes: [
        ...schema.attributes,
        { id: "maxHp", name: "Max", type: "number", min: 1, max: 12 },
      ],
    };
    const ctx = makeCtx({
      fields: { hp: 4, maxHp: 8 },
      data: {
        foes: { "barrow-hound": hound },
        combat: { rules: { ...rules, maxHpAttribute: "maxHp" } },
      },
    });
    ctx.world.characterSchema = withMax;
    const { plan, storyContext } = (await handler(ctx)).value;
    expect(plan.player).toMatchObject({ hp: 4, maxHp: 8 });
    expect(storyContext).toContain("hit points back to 8");
  });

  it("leaves a fight to the character who fights it", async () => {
    const ctx = makeCtx({
      data: {
        foes: { "barrow-hound": hound },
        encounter: {
          current: {
            active: true,
            playerId: "someone-else",
            round: 1,
            foes: fightPlan().foes,
          },
        },
      },
    });
    ctx.world.characters = [
      ...ctx.world.characters,
      { id: "someone-else", type: "player", name: "Other", fields: {} },
    ];
    expect((await handler(ctx)).value.plan).toBeNull();
  });

  it("lets a fight go when its character has left the world", async () => {
    const ctx = makeCtx({
      data: {
        foes: { "barrow-hound": hound },
        encounter: {
          current: {
            active: true,
            playerId: "gone",
            round: 3,
            foes: fightPlan().foes,
          },
        },
      },
    });
    const { plan } = (await handler(ctx)).value;
    expect(plan).toMatchObject({ active: false, round: 0, foes: [] });
  });

  it("reads every page of the bag", async () => {
    const potion = (n) => ({
      name: `Potion ${n}`,
      quantity: 1,
      effects: { heal: "1d4" },
    });
    const ctx = makeCtx({
      data: { foes: { "barrow-hound": hound } },
      items: [],
    });
    const offsets = [];
    ctx.services.call = async ({ input }) => {
      offsets.push(input.offset ?? 0);
      return input.offset
        ? { items: [potion(2)], total: 2 }
        : { items: [potion(1)], total: 2 };
    };
    const { plan } = (await handler(ctx)).value;
    expect(offsets).toEqual([0, 1]);
    expect(plan.player.heals.map(({ name }) => name)).toEqual([
      "Potion 1",
      "Potion 2",
    ]);
  });

  it("tells a downed player to recover before fighting", async () => {
    const ctx = makeCtx({
      fields: { hp: 0 },
      data: { foes: { "barrow-hound": hound } },
    });
    const { storyContext } = (await handler(ctx)).value;
    expect(storyContext).toContain("cannot start a fight");
    expect(storyContext).not.toContain("with `start` alone");
  });

  it("gives the initiative order and the player's conditions in a fight", async () => {
    const ctx = makeCtx({
      data: {
        encounter: {
          current: {
            active: true,
            playerId: "p1",
            round: 1,
            initiative: 12,
            conditions: ["frightened"],
            foes: [{ ...fightPlan().foes[0], initiative: 15 }],
          },
        },
      },
    });
    const { plan, storyContext } = (await handler(ctx)).value;
    expect(plan.player).toMatchObject({
      initiative: 12,
      conditions: ["frightened"],
    });
    expect(storyContext).toContain("conditions: frightened");
    expect(storyContext).toContain(
      "Initiative order: Barrow hound 15 → you 12.",
    );
    expect(storyContext).toContain(
      "The foes faster than you attack you first:",
    );
    expect(storyContext).toContain(
      "Your condition gives your attacks disadvantage",
    );
  });
});
