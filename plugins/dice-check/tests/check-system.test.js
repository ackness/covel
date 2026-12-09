import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginMessages } from "@covel/plugin-test-utils";
import roller from "../runtimes/roller/handler.js";
import recorder from "../runtimes/recorder/handler.js";
import verifyCheckReceipt from "../hooks/verify-check-receipt.js";
import { forgetPool } from "../lib/turn-pool.js";

const messages = await loadPluginMessages(new URL("..", import.meta.url), "en");

// Ability scores, D&D style: 15 is +2.
const world = {
  seats: [
    { id: "main", controller: "human", role: "player", characters: "auto" },
  ],
  characters: [
    { id: "hero", name: "Ash", type: "player", fields: { might: 15 } },
  ],
  characterSchema: {
    attributes: [
      {
        id: "might",
        name: "Might",
        type: "number",
        min: 3,
        max: 20,
        category: "abilities",
      },
    ],
  },
};

const DND = {
  id: "system",
  resolution: "total",
  dice: "1d20",
  rating: "score",
  targets: { easy: 10, normal: 15, hard: 20, extreme: 25 },
  edge: true,
};

const PBTA = {
  id: "system",
  resolution: "total",
  dice: "2d6",
  rating: "value",
  limit: 3,
  targets: { easy: 8, normal: 10, hard: 12, extreme: 14 },
  partial: 3,
};

function store(system) {
  return {
    get: vi.fn(async () => null),
    list: vi.fn(async (namespace) =>
      namespace === "system" && system
        ? [{ key: "system", value: system }]
        : [],
    ),
  };
}

/** A random source that returns the given dice in order. */
function drawn(...values) {
  return { int: vi.fn(() => values.shift()) };
}

const base = {
  pluginId: "dice-check",
  sessionId: "sess-system",
  turnId: "turn-1",
  logicalTurn: 1,
  locale: "en-US",
  messages,
  world,
};

function emit(checks) {
  return verifyCheckReceipt(
    { sessionId: base.sessionId, turnId: base.turnId, runtimeId: "story" },
    {
      toolCall: {
        name: "emit-event",
        arguments: JSON.stringify({
          topic: "check.resolved",
          data: { checks },
        }),
      },
    },
  );
}

function record(checks, value, system) {
  return recorder({
    ...base,
    runtimeId: "dice-check/recorder",
    triggerEvent: { topic: "check.resolved", data: { checks } },
    inputs: {
      dicePool: { value: value.dice },
      checkPlan: { value: value.checkPlan },
      system: { value: value.system },
    },
    pluginData: store(system),
  });
}

afterEach(() => forgetPool(base.sessionId, base.turnId));

describe("dice-check with a world's check system", () => {
  it("rolls each check twice for advantage and keeps the better result", async () => {
    const { value } = await roller({
      ...base,
      runtimeId: "dice-check/roller",
      random: drawn(9, 16, 3, 4, 20, 1),
      pluginData: store(DND),
    });

    expect(value.dice).toEqual([
      { rolls: [9], second: [16] },
      { rolls: [3], second: [4] },
      { rolls: [20], second: [1] },
    ]);
    const context = value.checkContext;
    expect(context).toContain("- Might 15/20 → +2");
    expect(context).toContain("(score - 10) ÷ 2, rounded down");
    expect(context).toContain("normal (DC 15)");
    expect(context).toContain("`edge: advantage`");
    expect(context).toContain(
      "| 1 | 9 | success if modifier is +1 or more, else failure | success if modifier is +6 or more, else failure |",
    );
    expect(context).toContain(
      "| 1 advantage | 9 / 16 | success if modifier is -6 or more, else failure | success if modifier is -1 or more, else failure |",
    );
    // Ability checks have no criticals: a natural 20 is only its total.
    expect(context).not.toContain("critical");

    const advantage = {
      action: "Force the barrow door",
      attribute: "might",
      modifier: 2,
      difficulty: "normal",
      edge: "advantage",
      outcome: "success",
    };
    expect(emit([advantage])).toEqual({ action: "continue" });
    const plain = emit([{ ...advantage, edge: undefined }]);
    expect(plain.action).toBe("abort");
    expect(plain.reason).toContain("9 + 2 = 11 vs DC 15 -> failure");

    const result = await record([advantage], value, DND);
    expect(result.effects.pluginData[0].value).toMatchObject({
      outcome: "success",
      edge: "advantage",
      dice: [16],
      otherDice: [9],
      target: 15,
      rollText:
        "16 + 2 = 18 vs DC 15 (advantage; other roll 9 + 2 = 11 vs DC 15)",
    });
  });

  it("refuses an edge in a world whose checks have none", async () => {
    await roller({
      ...base,
      runtimeId: "dice-check/roller",
      random: drawn(9, 3, 20),
      pluginData: store(undefined),
    });
    const result = emit([
      {
        action: "Climb",
        modifier: 0,
        difficulty: "easy",
        edge: "advantage",
        outcome: "success",
      },
    ]);
    expect(result.action).toBe("abort");
    expect(result.reason).toContain("omit edge");
  });

  it("records a partial success on 2d6 without paying a cost", async () => {
    const { value } = await roller({
      ...base,
      world: {
        ...world,
        characters: [{ ...world.characters[0], fields: { might: 1 } }],
        characterSchema: {
          attributes: [
            { ...world.characterSchema.attributes[0], min: -1, max: 3 },
          ],
        },
      },
      runtimeId: "dice-check/roller",
      random: drawn(4, 3, 6, 6, 1, 1),
      pluginData: store(PBTA),
    });
    expect(value.checkContext).toContain("partial success (partial-success)");
    expect(value.checkContext).toContain("| 1 | 4 3 |");

    const result = await record(
      [
        {
          action: "Talk the ferryman down",
          attribute: "might",
          modifier: 1,
          difficulty: "normal",
          outcome: "partial-success",
        },
      ],
      value,
      PBTA,
    );
    expect(result.effects.pluginData[0].value).toMatchObject({
      outcome: "partial-success",
      outcomeLabel: expect.objectContaining({ en: "Partial success" }),
      outcomeColor: "blue",
      rollText: "7 + 1 = 8 vs DC 10",
    });
    expect(result.effects.pluginData[0].value.costText).toBeUndefined();
  });
});
