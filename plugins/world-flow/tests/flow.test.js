import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

import worldFlowSchema from "../schemas/world-flow.schema.json" with { type: "json" };
import {
  evaluateCondition,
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

  it("selects the first eligible stage and advances only one stage", () => {
    const state = { dimensions: { clock: { value: { value: 2 } } }, turn: 2 };
    const current = stageState(
      flow,
      { value: { stageIndex: 0, status: "active" } },
      state,
    );
    expect(current.stage.id).toBe("start");
    expect(nextStage(flow, current, state).stage.id).toBe("next");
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
      { value: { stageIndex: 0, status: "complete" } },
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
      const [raw] = YAML.parse(
        readFileSync(path.join(worldsDir, worldId, "data/flows.yaml"), "utf8"),
      );
      return normalizeFlow({ key: raw.id, value: raw }, locale);
    };

    // Harukaze: day 2 (daysRemaining=20) stays in first-week; day 8 (14) moves to budget-review.
    const haruka = loadFlow("haruka-academy", "zh-CN");
    expect(
      stageState(
        haruka,
        { value: { stageIndex: 0, status: "active" } },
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
        stageState(haruka, { value: { stageIndex: 0, status: "active" } }, harukaDay8),
        harukaDay8,
      ).stage.id,
    ).toBe("budget-review");

    // Last Train: walkers back on train while passengers remain aboard does not complete final-escape.
    const train = loadFlow("last-train", "en-US");
    expect(
      stageState(
        train,
        { value: { stageIndex: 3, status: "active" } },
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
        { value: { stageIndex: 3, status: "active" } },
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
      stageState(barrow, { value: { stageIndex: 2, status: "active" } }, stealthRecovered),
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
        stageState(barrow, { value: { stageIndex: 3, status: "active" } }, stealthReturned),
        stealthReturned,
      ).stage.id,
    ).toBe("lantern-resolution");

    // Mistport: only references authored caseBoard leads and still enters deep-ebb if flood arrived early.
    const mistportDims = YAML.parse(
      readFileSync(path.join(worldsDir, "mistport/data/dimensions.yaml"), "utf8"),
    );
    const authoredLeads = new Set(Object.keys(mistportDims.caseBoard.initialValue));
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
        expect(authoredLeads.has(key), `unexpected Mistport lead key: ${key}`).toBe(true);
      }
    }
    const floodState = {
      dimensions: { deepWithdrawal: { value: { stage: "flood" } } },
      turn: 6,
    };
    expect(
      nextStage(
        mistport,
        stageState(mistport, { value: { stageIndex: 1, status: "active" } }, floodState),
        floodState,
      ).stage.id,
    ).toBe("deep-ebb");
  });
});
