import { describe, expect, it } from "vitest";
import { storyContextContributionSchema } from "@covel/plugin-handlers-utils";
import { storyNote } from "../lib/note.js";
import { fightPlan } from "./fixtures.js";

describe("encounter note", () => {
  it("gives the later foes' attacks after each healing item, from the healed hit points", () => {
    const biter = {
      ...fightPlan().foes[0],
      onHit: { condition: "prone", save: "might", dc: 14 },
    };
    const plan = fightPlan({
      hp: 4,
      standing: [biter],
      player: { heals: [{ name: "Potion", heal: "2d4+2", quantity: 1 }] },
      heals: { Potion: [3, 4] },
    });
    const note = storyNote(plan, "en-US");
    // Attacking: the bite takes the last 4 hit points, so no saving throw.
    expect(note).toContain(
      "- Barrow hound: hits for 5 (10 + 4 = 14 vs AC 12) → your hit points 4 → 0\n",
    );
    // Drinking: 9 rolled, 8 given (4 → 12); the bite then leaves 7.
    expect(note).toContain(
      'use: "Potion"` (1 left): heals 8, hit points 4 → 12; 7 after the attacks above.',
    );
    expect(note).toContain("do not also remove it with an inventory tool");
  });

  it("stays within a story note with six foes, twelve attributes and many healing items", () => {
    const standing = Array.from({ length: 6 }, (_, index) => ({
      ...fightPlan().foes[0],
      key: `barrow-hound-${index + 1}`,
      name: `Barrow hound ${index + 1}`,
      initiative: index % 2 ? 15 : 0,
    }));
    const attacks = Array.from({ length: 12 }, (_, index) => ({
      id: `attribute-${index + 1}`,
      label: `Attribute number ${index + 1}`,
      modifier: 2,
      bonus: 4,
    }));
    const heals = Array.from({ length: 8 }, (_, index) => ({
      name: `Healing draught of kind ${index + 1}`,
      heal: "2d4+2",
      quantity: 3,
    }));
    const plan = fightPlan({
      standing,
      player: { attacks, heals, hp: 30, maxHp: 40 },
      heals: Object.fromEntries(heals.map(({ name }) => [name, [2, 3]])),
    });
    for (const locale of ["en-US", "zh-CN"]) {
      const note = storyNote(plan, locale);
      expect(() => storyContextContributionSchema.parse(note)).not.toThrow();
      // The short form: one line per attribute, the hit rule, three items.
      expect(note).not.toContain("`barrow-hound-1` + `attribute-1`");
      expect(note).toContain("`attribute-12`");
      expect(note).toContain("Healing draught of kind 3");
      expect(note).not.toContain("Healing draught of kind 4");
    }
  });
});
