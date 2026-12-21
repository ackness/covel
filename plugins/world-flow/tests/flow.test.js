import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

import flowsSchema from "../schemas/flows.schema.json" with { type: "json" };
import worldFlowSchema from "../schemas/world-flow.schema.json" with { type: "json" };
import {
  evaluateCondition,
  evaluateCondition3,
  flowState,
  nextStage,
  normalizeFlow,
  stageState,
  storyContext,
} from "../lib/flow.js";

const flow = normalizeFlow(
  {
    key: "demo",
    value: {
      id: "demo",
      title: { "en-US": "Demo Flow" },
      stages: [
        {
          id: "start",
          title: { "en-US": "Start" },
          brief: { "en-US": "Begin here." },
          when: { turn: true, gte: 0 },
          completeWhen: { dimension: "clock", path: "value", gte: 2 },
        },
        {
          id: "next",
          title: { "en-US": "Next" },
          brief: { "en-US": "Continue." },
          when: { dimension: "clock", path: "value", gte: 2 },
        },
      ],
    },
  },
  "en-US",
);

describe("world flow", () => {
  it("evaluates nested dimension, time and turn conditions", () => {
    const state = {
      dimensions: { clock: { value: { value: 2 } } },
      time: { elapsedSinceStart: 4 },
      turn: 1,
    };
    expect(
      evaluateCondition({ dimension: "clock", path: "value", gte: 2 }, state),
    ).toBe(true);
    expect(
      evaluateCondition({ time: "elapsedSinceStart", gte: 4 }, state),
    ).toBe(true);
    expect(
      evaluateCondition(
        { all: [{ turn: true, gte: 1 }, { not: { turn: true, gt: 2 } }] },
        state,
      ),
    ).toBe(true);
  });

  it("enforces strict 3-valued logic so missing dimensions/fields never satisfy notEquals or not(equals)", () => {
    // Missing dimension
    expect(
      evaluateCondition3(
        { dimension: "walkers", path: "position", notEquals: "walking" },
        { dimensions: {}, turn: 1 },
      ),
    ).toBe("undecided");
    expect(
      evaluateCondition3(
        { not: { dimension: "walkers", path: "position", equals: "walking" } },
        { dimensions: {}, turn: 1 },
      ),
    ).toBe("undecided");

    // Dimension present, nested field missing
    expect(
      evaluateCondition3(
        { dimension: "walkers", path: "position", notEquals: "walking" },
        { dimensions: { walkers: { value: {} } }, turn: 1 },
      ),
    ).toBe("undecided");
    expect(
      evaluateCondition(
        { not: { dimension: "walkers", path: "position", equals: "walking" } },
        { dimensions: { walkers: { value: {} } }, turn: 1 },
      ),
    ).toBe(false);

    // Invalid paths and turn: false yield undecided
    expect(
      evaluateCondition3(
        { dimension: "walkers", path: "position.", notEquals: "walking" },
        { dimensions: { walkers: { value: { position: "out" } } }, turn: 1 },
      ),
    ).toBe("undecided");
    expect(
      evaluateCondition3(
        { dimension: "walkers", path: "__proto__", exists: false },
        { dimensions: { walkers: { value: {} } }, turn: 1 },
      ),
    ).toBe("undecided");
    expect(
      evaluateCondition3({ turn: false, gte: 0 }, { dimensions: {}, turn: 1 }),
    ).toBe("undecided");
    expect(
      evaluateCondition3(
        { time: "elapsedSinceStart", exists: false },
        { dimensions: {}, time: undefined, turn: 1 },
      ),
    ).toBe("undecided");
  });

  it("keeps last-train find-the-walkers active when dimensions or walkers.position are missing", () => {
    const worldsDir = path.resolve(import.meta.dirname, "../../../worlds");
    const [rawRecord] = YAML.parse(
      readFileSync(
        path.join(worldsDir, "last-train/content/flows.yaml"),
        "utf8",
      ),
    );
    const conditions = Object.fromEntries(
      YAML.parse(
        readFileSync(
          path.join(worldsDir, "last-train/content/conditions.yaml"),
          "utf8",
        ),
      ).map((r) => [r.key, r.value.condition]),
    );
    const expand = (cond) => {
      if (!cond || typeof cond !== "object") return cond;
      if (typeof cond.conditionRef === "string")
        return expand(conditions[cond.conditionRef]);
      if (cond.all) return { all: cond.all.map(expand) };
      if (cond.any) return { any: cond.any.map(expand) };
      if (cond.not) return { not: expand(cond.not) };
      return cond;
    };
    const raw = {
      ...rawRecord.value,
      stages: rawRecord.value.stages.map((s) => ({
        ...s,
        ...(s.when ? { when: expand(s.when) } : {}),
        ...(s.completeWhen ? { completeWhen: expand(s.completeWhen) } : {}),
      })),
    };
    const train = normalizeFlow({ key: rawRecord.key, value: raw }, "en-US");
    const saved = {
      value: { stageId: "find-the-walkers", stageIndex: 0, status: "active" },
    };

    // Empty dimensions must NOT complete find-the-walkers or advance to choose-systems
    const emptyCurrent = stageState(train, saved, { dimensions: {}, turn: 1 });
    expect(emptyCurrent.stage.id).toBe("find-the-walkers");
    expect(emptyCurrent.status).toBe("active");
    expect(
      nextStage(train, emptyCurrent, { dimensions: {}, turn: 1 }),
    ).toBeNull();

    // Missing walkers.position must also stay active
    const partialCurrent = stageState(train, saved, {
      dimensions: { walkers: { value: { lamps: 1 } } },
      turn: 1,
    });
    expect(partialCurrent.status).toBe("active");
    expect(
      nextStage(train, partialCurrent, {
        dimensions: { walkers: { value: { lamps: 1 } } },
        turn: 1,
      }),
    ).toBeNull();
  });

  it("selects the first eligible stage and advances only one stage", () => {
    const state = { dimensions: { clock: { value: { value: 2 } } }, turn: 2 };
    const current = stageState(
      flow,
      { value: { stageId: "start", stageIndex: 0, status: "active" } },
      state,
    );
    expect(current.stage.id).toBe("start");
    expect(nextStage(flow, current, state).stage.id).toBe("next");
  });

  it("restores progress strictly by stageId across stage reordering and returns null if stageId was removed", () => {
    const reordered = {
      ...flow,
      stages: [
        {
          id: "inserted-prologue",
          title: "Prologue",
          brief: "New opening stage.",
          goals: [],
          tags: [],
        },
        ...flow.stages,
      ],
    };
    const state = { dimensions: { clock: { value: { value: 0 } } }, turn: 2 };
    const restored = stageState(
      reordered,
      { value: { stageId: "start", stageIndex: 0, status: "active" } },
      state,
    );
    expect(restored.stage.id).toBe("start");
    expect(restored.index).toBe(1);

    // Removed stageId returns null rather than silently shifting onto index 0.
    const removed = stageState(
      flow,
      { value: { stageId: "deleted-stage", stageIndex: 0, status: "active" } },
      state,
    );
    expect(removed).toBeNull();

    // Missing stageId is never blindly indexed by stageIndex.
    const missingId = stageState(
      flow,
      { value: { stageIndex: 0, status: "active" } },
      state,
    );
    expect(missingId).toBeNull();
  });

  it("rejects flows with duplicate stage IDs in normalizeFlow", () => {
    const duplicate = normalizeFlow(
      {
        key: "dup",
        value: {
          id: "dup",
          title: "Dup",
          stages: [
            { id: "same", title: "A", brief: "First" },
            { id: "same", title: "B", brief: "Second" },
          ],
        },
      },
      "en-US",
    );
    expect(duplicate).toBeNull();
  });

  it("tightens flows.schema.json for turn: true, exactly one operator, and non-empty path segments", () => {
    const leaf = flowsSchema.$defs.leaf;
    expect(leaf.properties.turn).toEqual({ const: true });
    expect(leaf.properties.path.anyOf[0].pattern).toBe("^[^.]+(\\.[^.]+)*$");
    expect(leaf.allOf).toHaveLength(2);
    expect(leaf.allOf[1].oneOf).toHaveLength(8);
    expect(flowsSchema.properties.stages.uniqueItems).toBe(true);
    // Validate the string path regex against invalid empty segments
    const pathRe = new RegExp(leaf.properties.path.anyOf[0].pattern);
    expect(pathRe.test("position")).toBe(true);
    expect(pathRe.test("a.b.c")).toBe(true);
    expect(pathRe.test("")).toBe(false);
    expect(pathRe.test("a..b")).toBe(false);
    expect(pathRe.test("position.")).toBe(false);
    expect(pathRe.test(".a")).toBe(false);
  });

  it("builds a compact story context", () => {
    const value = storyContext([
      {
        id: "demo",
        title: "Demo Flow",
        stageId: "start",
        stageTitle: "Start",
        brief: "Begin here.",
        goals: ["Make the problem clear"],
        tags: [],
        status: "active",
      },
    ]);
    expect(value.content).toContain("Demo Flow — Start");
    expect(value.content).toContain("Make the problem clear");
  });

  it("advances a persisted complete stage once the next stage opens, even if completeWhen later becomes false", () => {
    const state = { dimensions: { clock: { value: { value: 2 } } }, turn: 3 };
    const nonMonotonic = {
      ...flow,
      stages: [
        {
          ...flow.stages[0],
          completeWhen: { dimension: "clock", path: "value", equals: 1 },
        },
        flow.stages[1],
      ],
    };
    const current = stageState(
      nonMonotonic,
      { value: { stageId: "start", stageIndex: 0, status: "complete" } },
      state,
    );
    expect(current.status).toBe("complete");
    expect(nextStage(nonMonotonic, current, state).stage.id).toBe("next");
  });

  it("keeps completed-stage guidance in the session language via ctx.messages", () => {
    const value = storyContext(
      [
        {
          id: "demo",
          title: "演示流程",
          stageId: "start",
          stageTitle: "开场",
          brief: "先把问题说清楚。",
          goals: [],
          tags: [],
          status: "complete",
        },
      ],
      {
        messages: {
          translations: {
            "World Flow": "世界流程",
            "The current stage is complete. Keep the next step gated by the world state.":
              "当前阶段已经完成。下一步仍须等待世界状态满足条件。",
          },
        },
      },
    );
    expect(value.title).toBe("世界流程");
    expect(value.content).toContain("当前阶段已经完成");
    expect(value.content).not.toContain("The current stage is complete");
  });

  it("keeps an ordered flow from skipping an ineligible first stage", () => {
    const later = {
      ...flow,
      stages: [
        {
          ...flow.stages[0],
          when: { dimension: "clock", path: "value", gte: 9 },
        },
        flow.stages[1],
      ],
    };
    expect(
      stageState(later, null, {
        dimensions: { clock: { value: { value: 2 } } },
      }),
    ).toBeNull();
  });

  it("reads elapsed time from a settled world-time summary", () => {
    const state = flowState({
      world: { dimensions: {} },
      inputs: { worldTime: { value: { summary: { elapsedSinceStart: 7 } } } },
      logicalTurn: 2,
    });
    expect(state.time.elapsedSinceStart).toBe(7);
  });

  it("keeps the context schema aligned with the runtime field name", () => {
    expect(worldFlowSchema.$defs.flow.required).toContain("flowId");
    expect(worldFlowSchema.$defs.flow.required).not.toContain("id");
  });

  it("keeps bundled worlds' flow gates consistent and deadlock-free", () => {
    const worldsDir = path.resolve(import.meta.dirname, "../../../worlds");
    const loadFlow = (worldId, locale) => {
      const [rawRecord] = YAML.parse(
        readFileSync(
          path.join(worldsDir, worldId, "content/flows.yaml"),
          "utf8",
        ),
      );
      const condPath = path.join(worldsDir, worldId, "content/conditions.yaml");
      const conditions = existsSync(condPath)
        ? Object.fromEntries(
            YAML.parse(readFileSync(condPath, "utf8")).map((r) => [
              r.key,
              r.value.condition,
            ]),
          )
        : {};
      const expand = (cond) => {
        if (!cond || typeof cond !== "object") return cond;
        if (typeof cond.conditionRef === "string")
          return expand(conditions[cond.conditionRef]);
        if (cond.all) return { all: cond.all.map(expand) };
        if (cond.any) return { any: cond.any.map(expand) };
        if (cond.not) return { not: expand(cond.not) };
        return cond;
      };
      const raw = {
        ...rawRecord.value,
        stages: rawRecord.value.stages.map((s) => ({
          ...s,
          ...(s.when ? { when: expand(s.when) } : {}),
          ...(s.completeWhen ? { completeWhen: expand(s.completeWhen) } : {}),
        })),
      };
      return normalizeFlow({ key: rawRecord.key, value: raw }, locale);
    };

    // Harukaze: day 2 (daysRemaining=20) stays in first-week; day 8 (14) moves to budget-review.
    const haruka = loadFlow("haruka-academy", "zh-CN");
    expect(
      stageState(
        haruka,
        {
          value: {
            stageId: haruka.stages[0].id,
            stageIndex: 0,
            status: "active",
          },
        },
        { dimensions: { festival: { value: { daysRemaining: 20 } } }, turn: 2 },
      ).status,
    ).toBe("active");
    const harukaDay8 = {
      dimensions: { festival: { value: { daysRemaining: 14 } } },
      turn: 8,
    };
    expect(
      nextStage(
        haruka,
        stageState(
          haruka,
          {
            value: {
              stageId: haruka.stages[0].id,
              stageIndex: 0,
              status: "active",
            },
          },
          harukaDay8,
        ),
        harukaDay8,
      ).stage.id,
    ).toBe("budget-review");

    // Last Train: walkers back on train while passengers remain aboard does not complete final-escape.
    const train = loadFlow("last-train", "en-US");
    expect(
      stageState(
        train,
        {
          value: {
            stageId: train.stages[3].id,
            stageIndex: 3,
            status: "active",
          },
        },
        {
          dimensions: {
            floodline: { value: { stage: "knee", carEmpty: false } },
            walkers: { value: { position: "back-on-train" } },
          },
          turn: 6,
        },
      ).status,
    ).toBe("active");
    expect(
      stageState(
        train,
        {
          value: {
            stageId: train.stages[3].id,
            stageIndex: 3,
            status: "active",
          },
        },
        {
          dimensions: {
            floodline: { value: { stage: "knee", carEmpty: true } },
            walkers: { value: { position: "back-on-train" } },
          },
          turn: 7,
        },
      ).status,
    ).toBe("complete");

    // Lantern Barrow: a stealth run (alarm=1) still progresses through throne-approach to lantern-resolution.
    const barrow = loadFlow("lantern-barrow", "zh-CN");
    const stealthRecovered = {
      dimensions: {
        lantern: { value: { heart: "recovered" } },
        barrowAlarm: { value: { level: 1, stage: "murmuring" } },
        delveMap: { value: { "throne-room": { status: "rumored" } } },
      },
      turn: 8,
    };
    const atThrone = nextStage(
      barrow,
      stageState(
        barrow,
        {
          value: {
            stageId: barrow.stages[2].id,
            stageIndex: 2,
            status: "active",
          },
        },
        stealthRecovered,
      ),
      stealthRecovered,
    );
    expect(atThrone.stage.id).toBe("throne-approach");
    const stealthReturned = {
      dimensions: {
        lantern: { value: { heart: "returned" } },
        barrowAlarm: { value: { level: 0, stage: "sleeping" } },
        delveMap: { value: { "throne-room": { status: "rumored" } } },
      },
      turn: 9,
    };
    expect(
      nextStage(
        barrow,
        stageState(
          barrow,
          {
            value: {
              stageId: barrow.stages[3].id,
              stageIndex: 3,
              status: "active",
            },
          },
          stealthReturned,
        ),
        stealthReturned,
      ).stage.id,
    ).toBe("lantern-resolution");

    // Mistport: only references authored caseBoard leads and still enters deep-ebb if flood arrived early.
    const mistportDimRecords = YAML.parse(
      readFileSync(
        path.join(worldsDir, "mistport/content/dimensions.yaml"),
        "utf8",
      ),
    );
    const caseBoard = mistportDimRecords.find(
      (r) => r.key === "caseBoard",
    ).value;
    const authoredLeads = new Set(Object.keys(caseBoard.initialValue));
    const mistport = loadFlow("mistport", "zh-CN");
    const collectLeadKeys = (cond) => {
      if (!cond) return [];
      if (cond.all) return cond.all.flatMap(collectLeadKeys);
      if (cond.any) return cond.any.flatMap(collectLeadKeys);
      if (cond.not) return collectLeadKeys(cond.not);
      if (cond.dimension === "caseBoard" && typeof cond.path === "string")
        return [cond.path.split(".")[0]];
      return [];
    };
    for (const stage of mistport.stages) {
      for (const key of [
        ...collectLeadKeys(stage.when),
        ...collectLeadKeys(stage.completeWhen),
      ]) {
        expect(
          authoredLeads.has(key),
          `unexpected Mistport lead key: ${key}`,
        ).toBe(true);
      }
    }
    const floodState = {
      dimensions: { deepWithdrawal: { value: { stage: "flood" } } },
      turn: 6,
    };
    expect(
      nextStage(
        mistport,
        stageState(
          mistport,
          {
            value: {
              stageId: mistport.stages[1].id,
              stageIndex: 1,
              status: "active",
            },
          },
          floodState,
        ),
        floodState,
      ).stage.id,
    ).toBe("deep-ebb");
  });
});
