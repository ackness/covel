import { describe, expect, it } from "vitest";
import handler from "../runtimes/creation/handler.js";

const mistportSchema = {
  version: 1,
  attributes: [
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
  ],
};

const dialogueSchema = {
  version: 1,
  attributes: [
    {
      id: "persona",
      name: { "zh-CN": "性格", "en-US": "Personality" },
      type: "string",
      category: "bio",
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

function makeCtx({
  phase = "setup",
  sessionId = "session-1",
  characters = [],
  playerInputs = [],
  inputs = {},
  pluginData = new Map(),
  worldSchema = mistportSchema,
}) {
  const sessionRecord = { id: sessionId, phase };
  const calls = { tools: [], forms: [], updates: [] };
  const ctx = {
    sessionId,
    turnId: "turn-1",
    pluginId: "tabletop-rules",
    locale: "en-US",
    world: {
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      characterSchema: worldSchema,
      characters,
    },
    store: {
      getSession: async () => sessionRecord,
      listPlayerInputs: async () => playerInputs,
    },
    pluginData: {
      get: async (namespace, key) =>
        pluginData.get(`${namespace}/${key}`) ?? null,
      set: async (namespace, key, value) => {
        pluginData.set(`${namespace}/${key}`, value);
      },
    },
    tools: {
      call: async (name, args) => {
        calls.tools.push({ name, args });
        if (name === "list-characters") return { characters };
        if (name === "create-form") {
          calls.forms.push(args);
          return { interaction: { type: "form", interactionId: args.formId } };
        }
        if (name === "sync-characters") {
          expect(args).toEqual({
            updates: [
              expect.objectContaining({
                id: expect.any(String),
                fields: expect.any(Object),
              }),
            ],
          });
          calls.updates.push(args.updates[0]);
          return {
            updated: [{ characterId: args.updates[0].id, version: 2 }],
            created: [],
            unchanged: [],
          };
        }
        throw new Error(`unexpected tool: ${name}`);
      },
    },
    inputs,
  };
  return { ctx, calls, pluginData };
}

describe("creation handler", () => {
  it("waits for the character creator while the session is opening", async () => {
    const { ctx, calls, pluginData } = makeCtx({
      phase: "setup",
      characters: [],
    });
    const result = await handler(ctx);
    // The regression: getSession() without the session id returns null on the
    // full DataStore surface, which used to settle this runtime as done.
    expect(result).toEqual({
      outcome: "success",
      completion: "pending",
      value: {},
    });
    expect(calls.forms).toEqual([]);
    // Rules still derive and freeze during the wait, so the check runtime
    // (and the world-import flow without any creator) sees them from the
    // first turn.
    expect(pluginData.get("setup/rules")).toEqual(rules);
  });

  it("derives rules from the same-turn world-data provider output without the schema read tool", async () => {
    const { ctx, calls, pluginData } = makeCtx({
      phase: "setup",
      characters: [],
      inputs: { schema: { cardinality: "one", value: mistportSchema } },
    });
    const result = await handler(ctx);
    expect(result.completion).toBe("pending");
    expect(pluginData.get("setup/rules")).toEqual(rules);
    expect(
      calls.tools.filter(
        (call) =>
          call.name !== "create-form" && call.name !== "sync-characters",
      ),
    ).toEqual([]);
  });

  it("settles silently when no player exists and the game is already running", async () => {
    const { ctx, calls, pluginData } = makeCtx({
      phase: "playing",
      characters: [],
    });
    const result = await handler(ctx);
    expect(result.completion).toBe("done");
    expect(result.value).toEqual({});
    expect(calls.forms).toEqual([]);
    // A late enable without a player still initializes the check rules.
    expect(pluginData.get("setup/rules")).toEqual(rules);
  });

  it("offers the allocation form on the turn the creator reports its player", async () => {
    const { ctx, calls, pluginData } = makeCtx({
      phase: "setup",
      characters: [{ id: "char-player-1", type: "player", fields: {} }],
    });
    const result = await handler(ctx);
    expect(result.completion).toBe("pending");
    expect(result.value).toMatchObject({
      playerId: "char-player-1",
      rules,
    });
    expect(result.effects?.interactions).toEqual([
      { type: "form", interactionId: "tabletop-rules-allocation" },
    ]);
    expect(calls.forms).toHaveLength(1);
    expect(calls.forms[0]).toMatchObject({
      formId: "tabletop-rules-allocation",
      validation: { name: "point-buy" },
    });
    expect(calls.forms[0].fields.map((field) => field.name)).toEqual([
      "tideReading",
      "combat",
    ]);
    expect(pluginData.get("setup/rules")).toEqual(rules);
    expect(pluginData.get("setup/offered")).toEqual({
      formId: "tabletop-rules-allocation",
    });
  });

  it("applies a submitted allocation onto the committed player exactly once", async () => {
    const submission = {
      id: "submission-1",
      formId: "tabletop-rules-allocation",
      turnId: "turn-1",
      values: { tideReading: 4, combat: 2 },
    };
    const { ctx, calls, pluginData } = makeCtx({
      phase: "setup",
      characters: [{ id: "char-player-1", type: "player", fields: {} }],
      playerInputs: [submission],
      pluginData: new Map([
        ["setup/rules", rules],
        ["setup/offered", { formId: "tabletop-rules-allocation" }],
      ]),
    });
    const result = await handler(ctx);
    expect(result.completion).toBe("done");
    expect(calls.updates).toEqual([
      { id: "char-player-1", fields: { tideReading: 4, combat: 2 } },
    ]);
    expect(pluginData.get("setup/allocated")).toEqual({
      submissionId: "submission-1",
    });

    // A retry after the commit settles without re-applying the patch.
    const retried = await handler(
      makeCtx({
        phase: "setup",
        characters: [{ id: "char-player-1", type: "player", fields: {} }],
        playerInputs: [submission],
        pluginData,
      }).ctx,
    );
    expect(retried.completion).toBe("done");
    expect(retried.value).toMatchObject({ playerId: "char-player-1", rules });
  });

  it("sets aside a stored allocation that breaks the rules and asks again", async () => {
    const submission = {
      id: "submission-1",
      formId: "tabletop-rules-allocation",
      turnId: "turn-1",
      values: { tideReading: 5, combat: 9 },
    };
    const characters = [{ id: "char-player-1", type: "player", fields: {} }];
    const { ctx, calls, pluginData } = makeCtx({
      phase: "setup",
      characters,
      playerInputs: [submission],
      pluginData: new Map([
        ["setup/rules", rules],
        ["setup/offered", { formId: "tabletop-rules-allocation" }],
      ]),
    });
    const result = await handler(ctx);
    expect(result.completion).toBe("pending");
    expect(calls.updates).toEqual([]);
    expect(result.effects.interactions).toEqual([
      expect.objectContaining({
        interactionId: "tabletop-rules-allocation",
        notice: "Combat: enter a whole number from 1 to 5",
      }),
    ]);
    // The answer still inside its range stays; the other returns to its base.
    expect(calls.forms[0].fields.map((field) => field.defaultValue)).toEqual([
      5, 1,
    ]);

    // Until the player answers the new form, later runs only wait.
    const waiting = makeCtx({
      phase: "setup",
      characters,
      playerInputs: [submission],
      pluginData,
    });
    expect((await handler(waiting.ctx)).completion).toBe("pending");
    expect(waiting.calls.forms).toEqual([]);

    const corrected = makeCtx({
      phase: "setup",
      characters,
      playerInputs: [
        submission,
        {
          ...submission,
          id: "submission-2",
          values: { tideReading: 4, combat: 2 },
        },
      ],
      pluginData,
    });
    expect((await handler(corrected.ctx)).completion).toBe("done");
    expect(corrected.calls.updates).toEqual([
      { id: "char-player-1", fields: { tideReading: 4, combat: 2 } },
    ]);
  });

  it("skips silently for worlds without allocatable attributes", async () => {
    const { ctx, calls } = makeCtx({
      phase: "setup",
      worldSchema: dialogueSchema,
      characters: [{ id: "char-player-1", type: "player", fields: {} }],
    });
    const result = await handler(ctx);
    expect(result).toEqual({
      outcome: "success",
      completion: "done",
      value: { playerId: "char-player-1" },
    });
    expect(calls.forms).toEqual([]);
  });
});

it("uses the World Model schema without reading a provider output or schema tool", async () => {
  const { ctx, calls } = makeCtx({
    phase: "setup",
    worldSchema: mistportSchema,
    inputs: { schema: { value: { worldSchema: dialogueSchema } } },
  });
  await handler(ctx);
  expect(await ctx.pluginData.get("setup", "rules")).toMatchObject({
    attributes: [{ id: "tideReading" }, { id: "combat" }],
  });
  expect(
    calls.tools.every((call) =>
      ["create-form", "sync-characters"].includes(call.name),
    ),
  ).toBe(true);
});

it("declares only the form and character batch builtins for creation", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse } = await import("yaml");
  const text = await readFile(
    new URL("../runtimes/creation/RUNTIME.md", import.meta.url),
    "utf8",
  );
  expect(parse(text.split("---")[1]).function.tools.builtin).toEqual([
    "create-form",
    "sync-characters",
  ]);
});

it("applies allocation to the acting character instead of the first player", async () => {
  const { ctx, calls } = makeCtx({
    characters: [
      { id: "first", type: "player", fields: {} },
      { id: "second", type: "player", fields: {} },
    ],
    playerInputs: [
      {
        id: "answer",
        formId: "tabletop-rules-allocation",
        values: { tideReading: 4, combat: 2 },
      },
    ],
    pluginData: new Map([
      ["setup/rules", rules],
      ["setup/offered", { formId: "tabletop-rules-allocation" }],
    ]),
  });
  ctx.playerActions = [
    { seatId: "main", kind: "act", source: "player", actorId: "second" },
  ];
  expect((await handler(ctx)).value.playerId).toBe("second");
  expect(calls.updates).toEqual([
    { id: "second", fields: { tideReading: 4, combat: 2 } },
  ]);
});

it("includes budget metadata, stepper controls, and clear rules description in the allocation form", async () => {
  const { ctx, calls } = makeCtx({
    phase: "setup",
    characters: [{ id: "player", type: "player", fields: {} }],
    worldSchema: {
      attributes: [
        {
          id: "might",
          name: "Might",
          description: "Strength and lifting",
          type: "number",
          category: "abilities",
          min: 0,
          max: 5,
          defaultValue: 1,
        },
        {
          id: "wits",
          name: "Wits",
          type: "number",
          category: "abilities",
          min: 0,
          max: 5,
          defaultValue: 1,
        },
      ],
    },
  });
  await handler(ctx);
  expect(calls.forms).toHaveLength(1);
  const form = calls.forms[0];
  expect(form.description).toContain("starts at 1");
  expect(form.description).toContain("4 extra points");
  expect(form.budget).toEqual({
    total: 4,
    mode: "exact",
    fields: [
      { name: "might", base: 1 },
      { name: "wits", base: 1 },
    ],
  });
  expect(form.fields[0]).toMatchObject({
    name: "might",
    description: "Strength and lifting",
    control: "stepper",
  });
});

it("hands a world's point cost table to the form and lists it", async () => {
  const { ctx, calls } = makeCtx({
    phase: "setup",
    characters: [{ id: "player", type: "player", fields: {} }],
    pluginData: new Map([
      ["rules/creation", { ...rules, budget: 3, costs: [0, 1, 2, 4, 6] }],
    ]),
  });
  await handler(ctx);
  const form = calls.forms[0];
  expect(form.budget.fields[0]).toEqual({
    name: "tideReading",
    base: 1,
    costs: [0, 1, 2, 4, 6],
  });
  expect(form.description).toContain("1 = 0, 2 = 1, 3 = 2, 4 = 4, 5 = 6");
});
