import { describe, expect, it } from "vitest";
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
    // Drinking: 4 → 12, the bite leaves 7 and knocks the player prone.
    expect(note).toContain(
      'use: "Potion"` (1 left): heals 9, hit points 4 → 12, then:',
    );
    expect(note).toContain(
      "  - Barrow hound: hits for 5 (10 + 4 = 14 vs AC 12) → your hit points 12 → 7; you fail the saving throw (10 + 3 = 13 vs DC 14) and are prone",
    );
  });
});
