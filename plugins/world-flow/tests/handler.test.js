import { describe, expect, it, vi } from "vitest";

import advance from "../runtimes/advance/handler.js";
import context from "../runtimes/context/handler.js";

const FLOW = {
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
};

function makeContext({ progress = [], clock = 0, logicalTurn = 1 } = {}) {
  const set = vi.fn(async () => undefined);
  return {
    sessionId: "sess-world-flow",
    turnId: "turn-world-flow",
    pluginId: "world-flow",
    runtimeId: "world-flow/advance",
    locale: "en-US",
    logicalTurn,
    world: { dimensions: { clock: { value: { value: clock } } } },
    inputs: { worldTime: { value: {} } },
    store: {
      listPluginData: vi.fn(async (namespace) =>
        namespace === "flows" ? [FLOW] : progress,
      ),
    },
    pluginData: { set },
  };
}

describe("world-flow handlers", () => {
  it("initializes progress and emits the stage-entered event once", async () => {
    const ctx = makeContext();
    const result = await advance(ctx);

    expect(ctx.pluginData.set).toHaveBeenCalledTimes(1);
    expect(ctx.pluginData.set).toHaveBeenCalledWith(
      "progress",
      "demo",
      expect.objectContaining({
        flowId: "demo",
        stageId: "start",
        stageIndex: 0,
        status: "active",
        enteredTurn: 1,
      }),
    );
    expect(result.effects.events).toEqual([
      {
        topic: "world-flow.stage-entered",
        data: {
          flowId: "demo",
          stageId: "start",
          stageIndex: 0,
          turn: 1,
          tags: [],
        },
      },
    ]);
  });

  it("does not write progress again when the current stage is unchanged", async () => {
    const ctx = makeContext({
      progress: [
        {
          key: "demo",
          value: {
            flowId: "demo",
            title: "Demo Flow",
            stageId: "start",
            stageTitle: "Start",
            brief: "Begin here.",
            goals: [],
            tags: [],
            status: "active",
            stageIndex: 0,
            enteredTurn: 1,
          },
        },
      ],
    });
    const result = await advance(ctx);

    expect(ctx.pluginData.set).not.toHaveBeenCalled();
    expect(result.effects).toBeUndefined();
    expect(result.value.changed).toEqual([]);
  });

  it("advances one stage and keeps the signal generic", async () => {
    const ctx = makeContext({
      clock: 2,
      logicalTurn: 4,
      progress: [
        {
          key: "demo",
          value: {
            flowId: "demo",
            title: "Demo Flow",
            stageId: "start",
            stageTitle: "Start",
            brief: "Begin here.",
            goals: [],
            tags: [],
            status: "active",
            stageIndex: 0,
            enteredTurn: 1,
          },
        },
      ],
    });
    const result = await advance(ctx);

    expect(ctx.pluginData.set).toHaveBeenCalledWith(
      "progress",
      "demo",
      expect.objectContaining({
        stageId: "next",
        stageIndex: 1,
        enteredTurn: 4,
      }),
    );
    expect(result.effects.events[0]).toEqual({
      topic: "world-flow.stage-entered",
      data: {
        flowId: "demo",
        stageId: "next",
        stageIndex: 1,
        turn: 4,
        tags: [],
      },
    });
    expect(result.value.flows[0].stageId).toBe("next");
  });

  it("publishes the committed progress to the story context", async () => {
    const ctx = makeContext({
      progress: [
        {
          key: "demo",
          value: {
            flowId: "demo",
            title: "Demo Flow",
            stageId: "next",
            stageTitle: "Next",
            brief: "Continue.",
            goals: [],
            tags: [],
            status: "active",
            stageIndex: 1,
            enteredTurn: 2,
          },
        },
      ],
    });
    const result = await context({ ...ctx, runtimeId: "world-flow/context" });

    expect(result.value.flows).toEqual([
      expect.objectContaining({
        flowId: "demo",
        stageId: "next",
        status: "active",
      }),
    ]);
    expect(result.value.storyContext.content).toContain("Demo Flow — Next");
  });

  it("deterministically sorts and caps output to 32 flows when more than 32 flows exist", async () => {
    const manyFlows = Array.from({ length: 40 }, (_, idx) => {
      const id = `flow-${String(40 - idx).padStart(2, "0")}`;
      return {
        key: id,
        value: {
          id,
          title: id,
          stages: [
            {
              id: "s1",
              title: "S1",
              brief: "Brief",
              when: { turn: true, gte: 1 },
            },
          ],
        },
      };
    });
    const set = vi.fn(async () => undefined);
    const ctx = {
      ...makeContext(),
      store: {
        listPluginData: vi.fn(async (ns) => (ns === "flows" ? manyFlows : [])),
      },
      pluginData: { set },
    };
    const advResult = await advance(ctx);
    expect(advResult.value.flows).toHaveLength(32);
    expect(advResult.value.changed).toHaveLength(32);
    expect(advResult.effects.events).toHaveLength(32);
    expect(advResult.value.flows[0].flowId).toBe("flow-01");
    expect(advResult.value.flows[31].flowId).toBe("flow-32");

    const ctxResult = await context({ ...ctx, runtimeId: "world-flow/context" });
    expect(ctxResult.value.flows).toHaveLength(32);
    expect(ctxResult.value.flows[0].flowId).toBe("flow-01");
    expect(ctxResult.value.flows[31].flowId).toBe("flow-32");
  });
});
