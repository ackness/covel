import { describe, expect, it } from "vitest";
import { creationRules, validateAllocation } from "../lib/rules.js";

const mistportAbilities = [
  {
    id: "tideReading",
    name: { "zh-CN": "潮汐解读", "en-US": "Tide reading" },
    type: "number",
    min: 0,
    max: 5,
    defaultValue: 1,
    category: "abilities",
  },
  {
    id: "combat",
    name: { "zh-CN": "格斗", "en-US": "Combat" },
    type: "number",
    min: 0,
    max: 5,
    defaultValue: 1,
    category: "abilities",
  },
];

// Harukaze Academy shape: bio strings plus numbers in social/stats categories —
// nothing the default rule may allocate onto.
const dialogueSchema = {
  attributes: [
    {
      id: "persona",
      name: { "zh-CN": "性格", "en-US": "Personality" },
      type: "string",
      category: "bio",
    },
    {
      id: "affection",
      name: { "zh-CN": "好感度", "en-US": "Affection" },
      type: "number",
      min: 0,
      max: 100,
      defaultValue: 0,
      category: "social",
    },
    {
      id: "pressure",
      name: { "zh-CN": "压力", "en-US": "Pressure" },
      type: "number",
      min: 0,
      max: 100,
      defaultValue: 0,
      category: "stats",
    },
  ],
};

const rules = {
  budget: 4,
  attributes: [
    { id: "tideReading", label: "Tide reading", base: 1, max: 5 },
    { id: "combat", label: "Combat", base: 1, max: 5 },
  ],
};

describe("attribute labels", () => {
  it("resolves a name by language code, as the SDK does", () => {
    const schema = {
      attributes: [
        {
          ...mistportAbilities[0],
          name: { en: "Tide reading", ru: "Чтение приливов" },
        },
      ],
    };
    expect(creationRules(schema, undefined, "ru-RU").attributes[0].label).toBe(
      "Чтение приливов",
    );
    expect(creationRules(schema, undefined, "fr-FR").attributes[0].label).toBe(
      "Tide reading",
    );
  });
});

describe("creationRules", () => {
  it("derives rules from bounded integer abilities", () => {
    expect(
      creationRules({ attributes: mistportAbilities }, null, "en-US"),
    ).toEqual(rules);
  });

  it("returns null for worlds without allocatable attributes (silent skip)", () => {
    expect(creationRules(dialogueSchema, null, "en-US")).toBeNull();
    expect(creationRules(undefined, null, "en-US")).toBeNull();
  });

  it("still rejects world-authored rules that clash with the schema", () => {
    expect(() =>
      creationRules(
        { attributes: mistportAbilities },
        {
          ...rules,
          attributes: [{ id: "combat", label: "Combat", base: 1, max: 99 }],
        },
        "en-US",
      ),
    ).toThrow("world schema");
  });
});

describe("validateAllocation", () => {
  it("accepts allocation-only values without a character name", () => {
    expect(
      validateAllocation({ tideReading: 4, combat: 2 }, rules),
    ).toBeUndefined();
  });

  it("rejects misspent budgets and out-of-range values", () => {
    expect(validateAllocation({ tideReading: 4, combat: 4 }, rules)).toMatch(
      /exactly 4 points/,
    );
    expect(validateAllocation({ tideReading: 6, combat: 0 }, rules)).toEqual({
      field: "tideReading",
      message: expect.stringMatching(/whole number from 1 to 5/),
    });
  });

  it("charges D&D point buy by the cost table", () => {
    const pointBuy = {
      budget: 27,
      costs: [0, 1, 2, 3, 4, 5, 7, 9],
      attributes: ["str", "dex", "con"].map((id) => ({
        id,
        label: id,
        base: 8,
        max: 15,
      })),
    };
    expect(validateAllocation({ str: 15, dex: 15, con: 15 }, pointBuy)).toBe(
      undefined,
    );
    // 9 + 7 + 9 = 25 of 27.
    expect(validateAllocation({ str: 15, dex: 14, con: 15 }, pointBuy)).toMatch(
      /exactly 27 points. You have spent 25/,
    );
    for (const costs of [
      [0, 1, 2],
      [1, 2, 3, 4, 5, 6, 7, 8],
      [0, 2, 1, 3, 4, 5, 7, 9],
    ])
      expect(validateAllocation({}, { ...pointBuy, costs })).toBe(
        "Invalid point cost table",
      );
    // Longer than the form takes.
    expect(
      validateAllocation(
        {},
        { ...pointBuy, costs: Array.from({ length: 1001 }, (_, i) => i) },
      ),
    ).toBe("Invalid point cost table");
  });

  it("refuses a budget no allocation spends exactly", () => {
    const one = (costs, budget) => ({
      budget,
      costs,
      attributes: [{ id: "str", label: "str", base: 8, max: 9 }],
    });
    // Each choice costs 0 or 2: 1 cannot be spent.
    expect(validateAllocation({ str: 8 }, one([0, 2], 1))).toBe(
      "No allocation spends the point budget exactly",
    );
    expect(validateAllocation({ str: 9 }, one([0, 2], 2))).toBe(undefined);
    // The standard 27 points over six abilities can be spent.
    const standard = {
      budget: 27,
      costs: [0, 1, 2, 3, 4, 5, 7, 9],
      attributes: ["str", "dex", "con", "int", "wis", "cha"].map((id) => ({
        id,
        label: id,
        base: 8,
        max: 15,
      })),
    };
    expect(
      validateAllocation(
        { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
        standard,
      ),
    ).toBe(undefined);
  });

  it("answers in the session's language when given its translations", () => {
    const ctx = {
      messages: {
        translations: {
          "Spend exactly {budget} points. You have spent {spent}.":
            "需要正好分配 {budget} 点，你已分配 {spent} 点",
        },
      },
    };
    expect(validateAllocation({ tideReading: 4, combat: 4 }, rules, ctx)).toBe(
      "需要正好分配 4 点，你已分配 6 点",
    );
  });
});
