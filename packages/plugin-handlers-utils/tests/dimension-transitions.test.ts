import { describe, expect, it } from "vitest";
import {
  applyDimensionTransitions,
  DimensionValidationError,
  dimensionSchemaWithoutComputed,
  dimensionSnapshotFromRecords,
  dimensionValueWithoutComputed,
  keepComputedDimensionFields,
  materializeDimensionRecords,
  validateWorldDimensionTransitions,
  worldDimensionDefinitionSchema,
  worldDimensionsSchema,
  type DimensionRecord,
  type DimensionTransition,
  type WorldDimensionDefinition,
} from "../src/dimensions.js";

const SYSTEM_NAMES = [
  "lighting",
  "doors",
  "radio",
  "ventilation",
  "chargers",
] as const;

const systemRate = (name: (typeof SYSTEM_NAMES)[number]) => ({
  match: {
    value: { ref: { self: ["systems", name] } },
    cases: { off: 0, low: 3, full: 8 },
  },
});

const floodlineDefinition: WorldDimensionDefinition = {
  name: "Floodline",
  schema: {
    type: "object",
    properties: {
      minutesRemaining: {
        type: "integer",
        minimum: 0,
        maximum: 150,
        "x-format": "countdown",
        "x-derive": {
          source: "clock.elapsedSinceStart",
          start: 150,
          perUnit: -1,
          min: 0,
          max: 150,
        },
      },
      stage: {
        type: "string",
        enum: ["trackbed", "ankle", "knee", "battery"],
        "x-format": "badge",
        "x-derive": {
          source: "clock.elapsedSinceStart",
          start: 150,
          perUnit: -1,
          min: 0,
          ranges: [
            { from: 91, value: "trackbed" },
            { from: 41, value: "ankle" },
            { from: 1, value: "knee" },
            { value: "battery" },
          ],
        },
      },
      carEmpty: { type: "boolean", "x-format": "boolean-flag" },
    },
    required: ["minutesRemaining", "stage", "carEmpty"],
    additionalProperties: false,
  },
  initialValue: { minutesRemaining: 150, stage: "trackbed", carEmpty: false },
};

const batteryDefinition: WorldDimensionDefinition = {
  name: "Train Battery",
  schema: {
    type: "object",
    properties: {
      reserve: {
        type: "integer",
        minimum: 0,
        maximum: 100,
        "x-format": "percent",
      },
      systems: {
        type: "object",
        properties: Object.fromEntries(
          SYSTEM_NAMES.map((sys) => [
            sys,
            { type: "string", enum: ["off", "low", "full"] },
          ]),
        ),
        required: [...SYSTEM_NAMES],
        additionalProperties: false,
      },
    },
    required: ["reserve", "systems"],
    additionalProperties: false,
  },
  initialValue: {
    reserve: 72,
    systems: {
      lighting: "low",
      doors: "off",
      radio: "low",
      ventilation: "low",
      chargers: "off",
    },
  },
  transitions: [
    {
      id: "drain",
      when: { clock: "deltaElapsed", gt: 0 },
      set: [
        {
          path: ["reserve"],
          value: {
            applyRate: {
              base: { ref: { self: "reserve" } },
              delta: {
                sub: [
                  0,
                  {
                    div: [
                      {
                        mul: [
                          { sum: SYSTEM_NAMES.map(systemRate) },
                          { ref: { clock: "deltaElapsed" } },
                        ],
                      },
                      30,
                    ],
                  },
                ],
              },
              remainderKey: "drain",
              min: 0,
              max: 100,
            },
          },
        },
      ],
    },
    {
      id: "zero-cutoff",
      when: { self: "reserve", lte: 0 },
      set: SYSTEM_NAMES.map((sys) => ({ path: ["systems", sys], value: "off" })),
    },
    {
      id: "flood-cutoff",
      when: { dimension: "floodline", path: "stage", equals: "battery" },
      set: [
        { path: ["reserve"], value: 0 },
        ...SYSTEM_NAMES.map((sys) => ({ path: ["systems", sys], value: "off" })),
      ],
    },
  ],
};

function makeInitialRecords(
  includeFloodline = true,
): Record<string, DimensionRecord> {
  const records: Record<string, DimensionRecord> = {
    battery: {
      definition: batteryDefinition,
      value: structuredClone(batteryDefinition.initialValue),
      version: 1,
    },
  };
  if (includeFloodline) {
    records.floodline = {
      definition: floodlineDefinition,
      value: structuredClone(floodlineDefinition.initialValue),
      version: 1,
    };
  }
  return records;
}

function stepRecords(
  records: Readonly<Record<string, DimensionRecord>>,
  elapsedSinceStart?: number,
): {
  records: Readonly<Record<string, DimensionRecord>>;
  updates: ReturnType<typeof applyDimensionTransitions>;
} {
  const updates = applyDimensionTransitions(
    records,
    elapsedSinceStart === undefined
      ? {}
      : { clock: { elapsedSinceStart } },
  );
  if (updates.length === 0) return { records, updates };
  const next = materializeDimensionRecords(records, {
    id: "p",
    type: "dimension.update",
    source: { pluginId: "world-init", runtimeId: "world-init/dimension-clock" },
    turnId: "t",
    sessionId: "s",
    timestamp: "2026-01-01T00:00:00.000Z",
    payload: { updates },
  });
  return { records: next, updates };
}

describe("dimension transitions — last-train battery invariants", () => {
  it("validates x-format hints and last-train definitions cleanly", () => {
    const parsed = worldDimensionsSchema.safeParse({
      floodline: floodlineDefinition,
      battery: batteryDefinition,
    });
    expect(parsed.success).toBe(true);
    expect(
      validateWorldDimensionTransitions({
        floodline: floodlineDefinition,
        battery: batteryDefinition,
      }),
    ).toEqual([]);

    const badFormat = worldDimensionDefinitionSchema.safeParse({
      name: "Bad",
      schema: { type: "integer", "x-format": "sparkline" },
      initialValue: 1,
    });
    expect(badFormat.success).toBe(false);
  });

  it("drains 72 -> 63 identically across 30, 10+20, 7+23, and 1x30 minute splits", () => {
    // 30 min in one jump
    const single = stepRecords(makeInitialRecords(), 30).records;
    expect((single.battery!.value as { reserve: number }).reserve).toBe(63);

    // 10 + 20 min
    const after10 = stepRecords(makeInitialRecords(), 10).records;
    expect((after10.battery!.value as { reserve: number }).reserve).toBe(69);
    const after10Plus20 = stepRecords(after10, 30).records;
    expect((after10Plus20.battery!.value as { reserve: number }).reserve).toBe(63);

    // 7 + 23 min (exact fractional remainder)
    const after7 = stepRecords(makeInitialRecords(), 7).records;
    expect((after7.battery!.value as { reserve: number }).reserve).toBe(70);
    expect(after7.battery!.transitionState).toEqual({
      lastElapsed: 7,
      remainders: { drain: -0.1 },
    });
    const after7Plus23 = stepRecords(after7, 30).records;
    expect((after7Plus23.battery!.value as { reserve: number }).reserve).toBe(63);
    expect(after7Plus23.battery!.transitionState?.remainders?.drain).toBe(0);

    // 1 min x 30 turns
    let stepByOne: Readonly<Record<string, DimensionRecord>> = makeInitialRecords();
    for (let t = 1; t <= 30; t++) {
      stepByOne = stepRecords(stepByOne, t).records;
    }
    expect((stepByOne.battery!.value as { reserve: number }).reserve).toBe(63);
    expect(stepByOne.battery!.transitionState?.remainders?.drain).toBe(0);
  });

  it("is retry-idempotent at the same elapsedSinceStart and preserves remainder on fork", () => {
    const turn1 = stepRecords(makeInitialRecords(), 7);
    expect((turn1.records.battery!.value as { reserve: number }).reserve).toBe(70);

    // Retry at same elapsedSinceStart -> zero updates, zero extra drain
    const retry = stepRecords(turn1.records, 7);
    expect(retry.updates).toEqual([]);
    expect((retry.records.battery!.value as { reserve: number }).reserve).toBe(70);

    // Fork from Turn 1 snapshot -> continues from exact remainder -0.1
    const forkSnapshot = structuredClone(turn1.records);
    const forkedTurn2 = stepRecords(forkSnapshot, 30);
    expect(
      (forkedTurn2.records.battery!.value as { reserve: number }).reserve,
    ).toBe(63);

    // Public snapshot never leaks transitionState
    const publicSnapshot = dimensionSnapshotFromRecords(turn1.records);
    expect("transitionState" in publicSnapshot.battery!).toBe(false);
  });

  it("applies flood-cutoff atomically at 150 min (reserve: 0 and all 5 systems off)", () => {
    const at150 = stepRecords(makeInitialRecords(), 150).records;
    expect(at150.floodline!.value).toEqual({
      minutesRemaining: 0,
      stage: "battery",
      carEmpty: false,
    });
    expect(at150.battery!.value).toEqual({
      reserve: 0,
      systems: {
        lighting: "off",
        doors: "off",
        radio: "off",
        ventilation: "off",
        chargers: "off",
      },
    });
  });

  it("degrades cleanly when cross-referenced floodline dimension is deleted", () => {
    const withoutFloodline = makeInitialRecords(false);
    const at150 = stepRecords(withoutFloodline, 150).records;
    // 150 min * 9 / 30 = 45 drained -> 72 - 45 = 27, systems stay as configured (no flood-cutoff crash)
    expect(at150.battery!.value).toEqual({
      reserve: 27,
      systems: {
        lighting: "low",
        doors: "off",
        radio: "low",
        ventilation: "low",
        chargers: "off",
      },
    });
  });

  it("advances lastElapsed while all systems are off so off-periods are not billed later", () => {
    const start = makeInitialRecords();
    const allOff = {
      ...start,
      battery: {
        ...start.battery!,
        value: {
          reserve: 50,
          systems: {
            lighting: "off",
            doors: "off",
            radio: "off",
            ventilation: "off",
            chargers: "off",
          },
        },
      },
    };
    const at30 = stepRecords(allOff, 30).records;
    expect((at30.battery!.value as { reserve: number }).reserve).toBe(50);
    expect(at30.battery!.transitionState?.lastElapsed).toBe(30);

    // Turn lighting on to full (8/30min) and advance 30 -> 60 (delta 30, NOT 60)
    const lightOn = {
      ...at30,
      battery: {
        ...at30.battery!,
        value: {
          reserve: 50,
          systems: {
            lighting: "full",
            doors: "off",
            radio: "off",
            ventilation: "off",
            chargers: "off",
          },
        },
      },
    };
    const at60 = stepRecords(lightOn, 60).records;
    expect((at60.battery!.value as { reserve: number }).reserve).toBe(42);
  });
});

describe("dimension transitions — AST ops, atomic aborts, validation & computed stripping", () => {
  it("aborts a transition atomically on runtime division by zero without partial writes", () => {
    const def: WorldDimensionDefinition = {
      name: "Calc",
      schema: {
        type: "object",
        properties: {
          a: { type: "number" },
          b: { type: "number" },
          divisor: { type: "number" },
        },
        required: ["a", "b", "divisor"],
        additionalProperties: false,
      },
      initialValue: { a: 10, b: 20, divisor: 0 },
      transitions: [
        {
          id: "atomic-fail",
          set: [
            { path: ["a"], value: 99 },
            {
              path: ["b"],
              value: { div: [100, { ref: { self: "divisor" } }] },
            },
          ],
        },
      ],
    };
    const updates = applyDimensionTransitions({
      calc: { definition: def, value: def.initialValue, version: 1 },
    });
    expect(updates).toEqual([]);
  });

  it("supports arithmetic, clamp, rounding, match default, and prev refs", () => {
    const def: WorldDimensionDefinition = {
      name: "Meter",
      schema: {
        type: "object",
        properties: {
          raw: { type: "number" },
          clamped: { type: "integer", minimum: 0, maximum: 10, "x-format": "meter" },
          delta: { type: "number" },
          label: { type: "string" },
        },
        required: ["raw", "clamped", "delta", "label"],
        additionalProperties: false,
      },
      initialValue: { raw: 7.4, clamped: 0, delta: 0, label: "unknown" },
      transitions: [
        {
          id: "compute",
          set: [
            {
              path: ["clamped"],
              value: {
                clamp: {
                  value: { round: { max: [{ ref: { self: "raw" } }, 2] } },
                  min: 0,
                  max: 10,
                },
              },
            },
            {
              path: ["delta"],
              value: {
                sub: [{ ref: { self: "raw" } }, { ref: { prev: "raw" } }],
              },
            },
            {
              path: ["label"],
              value: {
                match: {
                  value: { floor: { ref: { self: "raw" } } },
                  cases: { "10": "max" },
                  default: "normal",
                },
              },
            },
          ],
        },
      ],
    };
    const updates = applyDimensionTransitions(
      {
        meter: {
          definition: def,
          value: { raw: 7.4, clamped: 0, delta: 0, label: "unknown" },
          version: 2,
        },
      },
      { prevValues: { meter: { raw: 5.0, clamped: 5, delta: 0, label: "normal" } } },
    );
    expect(updates).toHaveLength(1);
    const meterVal = updates[0]!.value as {
      raw: number;
      clamped: number;
      delta: number;
      label: string;
    };
    expect(meterVal.raw).toBe(7.4);
    expect(meterVal.clamped).toBe(7);
    expect(meterVal.delta).toBeCloseTo(2.4, 10);
    expect(meterVal.label).toBe("normal");

    // `clamped`, `delta`, `label` are unconditionally computed; `raw` is writable.
    expect(dimensionSchemaWithoutComputed(def)).toEqual({
      type: "object",
      properties: { raw: { type: "number" } },
      required: ["raw"],
      additionalProperties: false,
    });
    expect(
      dimensionValueWithoutComputed(def, {
        raw: 7.4,
        clamped: 7,
        delta: 2.4,
        label: "normal",
      }),
    ).toEqual({ raw: 7.4 });
    expect(
      keepComputedDimensionFields(
        def,
        { raw: 8.2, clamped: 0, delta: 0, label: "hacked" },
        { raw: 7.4, clamped: 7, delta: 2.4, label: "normal" },
      ),
    ).toEqual({ raw: 8.2, clamped: 7, delta: 2.4, label: "normal" });
  });

  it("rejects cycles in one batch and across incremental initializations", () => {
    // Cycle between dimA and dimB
    const dimA: WorldDimensionDefinition = {
      name: "A",
      schema: { type: "object", properties: { v: { type: "number" } } },
      initialValue: { v: 1 },
      transitions: [
        {
          id: "read-b",
          set: [{ path: ["v"], value: { ref: { dimension: "dimB", path: "v" } } }],
        },
      ],
    };
    const dimB: WorldDimensionDefinition = {
      name: "B",
      schema: { type: "object", properties: { v: { type: "number" } } },
      initialValue: { v: 1 },
      transitions: [
        {
          id: "read-a",
          set: [{ path: ["v"], value: { ref: { dimension: "dimA", path: "v" } } }],
        },
      ],
    };
    const cycleIssues = validateWorldDimensionTransitions({ dimA, dimB });
    expect(cycleIssues.length).toBeGreaterThan(0);
    expect(cycleIssues[0]!.message).toContain("Cyclic");
    expect(worldDimensionsSchema.safeParse({ dimA, dimB }).success).toBe(false);

    const initialize = (
      definitions: Record<string, WorldDimensionDefinition>,
    ) => ({
      id: "p",
      type: "dimension.initialize" as const,
      source: { pluginId: "owner", runtimeId: "owner/setup" },
      turnId: "t",
      sessionId: "s",
      timestamp: "2026-01-01T00:00:00.000Z",
      payload: { definitions },
    });
    const base = materializeDimensionRecords({}, initialize({ dimA }));
    expect(() =>
      materializeDimensionRecords(base, initialize({ dimB })),
    ).toThrow(DimensionValidationError);
    expect(Object.keys(base)).toEqual(["dimA"]);
  });

  it("rejects invalid target paths, x-derive overlap, literal div-by-0, and depth/node limits", () => {
    // Overlap with x-derive
    const overlap = worldDimensionDefinitionSchema.safeParse({
      name: "Overlap",
      schema: {
        type: "object",
        properties: {
          m: {
            type: "integer",
            "x-derive": { source: "clock.elapsedSinceStart", start: 0 },
          },
        },
      },
      initialValue: { m: 0 },
      transitions: [{ id: "t", set: [{ path: ["m"], value: 5 }] }],
    });
    expect(overlap.success).toBe(false);

    // Dynamic additionalProperties target rejected
    const dynamicTarget = worldDimensionDefinitionSchema.safeParse({
      name: "Dyn",
      schema: { type: "object", additionalProperties: { type: "number" } },
      initialValue: {},
      transitions: [{ id: "t", set: [{ path: ["foo"], value: 1 }] }],
    });
    expect(dynamicTarget.success).toBe(false);

    // Literal division by zero rejected
    const divZero = worldDimensionDefinitionSchema.safeParse({
      name: "Div0",
      schema: { type: "object", properties: { v: { type: "number" } } },
      initialValue: { v: 1 },
      transitions: [{ id: "t", set: [{ path: ["v"], value: { div: [1, 0] } }] }],
    });
    expect(divZero.success).toBe(false);

    // Exceeds expression depth (depth > 8)
    let deepExpr: DimensionTransition["set"][number]["value"] = 1;
    for (let i = 0; i < 10; i++) deepExpr = { round: deepExpr };
    const tooDeep = worldDimensionDefinitionSchema.safeParse({
      name: "Deep",
      schema: { type: "object", properties: { v: { type: "number" } } },
      initialValue: { v: 1 },
      transitions: [{ id: "t", set: [{ path: ["v"], value: deepExpr }] }],
    });
    expect(tooDeep.success).toBe(false);
  });
});
