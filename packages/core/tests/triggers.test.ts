import { describe, expect, it } from "vitest";
import {
  createTurnBudget,
  createTurnCallCache,
  type AbilityEnv,
} from "../src/agents/index.js";
import { defaultDeps } from "../src/deps.js";
import { createDraft, foldLog } from "../src/state/index.js";
import { scriptedModel } from "../src/testing.js";
import {
  evaluateCondition,
  runTriggers,
  runTurnEnds,
} from "../src/triggers/index.js";
import type { Library, LogEntry } from "../src/types.js";
import {
  buildTestLibrary,
  makeChar,
  makeNote,
  makeState,
  makeTrigger,
} from "./helpers.js";

function makeEnv(turn: number): AbilityEnv {
  return {
    turn,
    model: scriptedModel([]),
    random: () => 0.5,
    deps: defaultDeps,
    budget: createTurnBudget(),
    callCache: createTurnCallCache(),
  };
}

function appendDraftEvents(
  entries: LogEntry[],
  turn: number,
  events: readonly LogEntry["event"][],
): LogEntry[] {
  let seq = entries.at(-1)?.seq ?? 0;
  return [...entries, ...events.map((event) => ({ seq: ++seq, turn, event }))];
}

describe("evaluateCondition (three-valued)", () => {
  it("keeps unknown values unknown under not and handles wildcard and has", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "a"),
          makeChar("w", "b"),
          makeState("w", "empty", { kind: "number" }, null),
          makeState("w", "bag", { kind: "list" }, [{ id: "k1", name: "Key" }]),
          makeState("w", "flags", { kind: "record" }, { visited: true }),
          makeState("w", "trust", { kind: "number" }, 0, { each: "character" }),
        ],
      },
    ]);
    const draft = createDraft(library, foldLog([]));

    expect(
      evaluateCondition({ state: "w#empty", test: { is: 1 } }, draft, 1),
    ).toBe("unknown");
    expect(
      evaluateCondition(
        { not: { state: "w#empty", test: { is: 1 } } },
        draft,
        1,
      ),
    ).toBe("unknown");
    expect(
      evaluateCondition(
        {
          all: [
            { state: "w#empty", test: { is: 1 } },
            { state: "turn", test: { is: 2 } },
          ],
        },
        draft,
        1,
      ),
    ).toBe("false");
    expect(
      evaluateCondition(
        {
          any: [
            { state: "w#empty", test: { is: 1 } },
            { state: "turn", test: { is: 1 } },
          ],
        },
        draft,
        1,
      ),
    ).toBe("true");
    expect(
      evaluateCondition({ state: "w#bag", test: { has: "k1" } }, draft, 1),
    ).toBe("true");
    expect(
      evaluateCondition(
        { state: "w#flags", test: { has: "__proto__" } },
        draft,
        1,
      ),
    ).toBe("false");
    expect(
      evaluateCondition(
        { state: "w#flags", test: { has: "visited" } },
        draft,
        1,
      ),
    ).toBe("true");
    expect(
      evaluateCondition({ state: "w#trust[*]", test: { min: 1 } }, draft, 1),
    ).toBe("false");

    draft.change(
      { kind: "host" },
      { state: "w#trust[w#b]", set: 2, why: "ok" },
    );
    expect(
      evaluateCondition({ state: "w#trust[*]", test: { min: 1 } }, draft, 1),
    ).toBe("true");
  });
});

describe("runTriggers", () => {
  it("handles edge triggering, reset, and once", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "oil", { kind: "number", min: 0, max: 10 }, 0),
          makeTrigger("w", "lamp-out", { state: "w#oil", test: { max: 0 } }, [
            { kind: "tell", text: "The lamp went out." },
          ]),
          makeTrigger(
            "w",
            "first-dark",
            { state: "w#oil", test: { max: 0 } },
            [{ kind: "tell", text: "First darkness." }],
            { once: true },
          ),
        ],
      },
    ]);

    let entries: LogEntry[] = [];

    const step = async (turn: number, setOil?: number) => {
      const draft = createDraft(library, foldLog(entries));
      if (setOil !== undefined) {
        draft.change(
          { kind: "host" },
          { state: "w#oil", set: setOil, why: "test" },
        );
      }
      await runTriggers(draft, {
        turn,
        env: makeEnv(turn),
        keeperHappened: new Set(),
        keeperJudged: false,
      });
      entries = appendDraftEvents(entries, turn, draft.events);
      return draft.events.filter((e) => e.type === "tell").map((e) => e.text);
    };

    // Turn 1: both fire on initial edge.
    expect(await step(1)).toEqual(["First darkness.", "The lamp went out."]);
    // Turn 2: oil still 0 -> neither fires again.
    expect(await step(2)).toEqual([]);
    // Turn 3: oil refilled -> lamp-out resets, once stays spent.
    expect(await step(3, 5)).toEqual([]);
    // Turn 4: oil drops to 0 again -> only lamp-out re-fires.
    expect(await step(4, 0)).toEqual(["The lamp went out."]);
  });

  it("chains triggers across passes and terminates safely on a trigger loop", async () => {
    const library: Library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "chained", { kind: "flag" }, false),
          // Listed before trigger-a to confirm multi-pass chaining.
          makeTrigger("w", "a-step2", { state: "w#x", test: { is: 1 } }, [
            { kind: "set", state: "w#chained", value: true },
            { kind: "set", state: "w#x", value: 0 },
          ]),
          makeTrigger("w", "b-step1", { state: "w#x", test: { is: 0 } }, [
            { kind: "set", state: "w#x", value: 1 },
          ]),
        ],
      },
    ]);

    const draft = createDraft(library, foldLog([]));
    const problems = await runTriggers(draft, {
      turn: 1,
      env: makeEnv(1),
      keeperHappened: new Set(),
      keeperJudged: false,
    });

    expect(problems).toEqual([]);
    expect(draft.get("w#chained")).toBe(true);
    // b-step1 fired once (0 -> 1), a-step2 fired once (1 -> 0); b-step1 did NOT fire a second time.
    expect(draft.get("w#x")).toBe(0);
    const fired = draft.events.filter(
      (e) => e.type === "trigger" && e.status === "fired",
    );
    expect(fired).toHaveLength(2);
  });

  it("stops a failing trigger's remaining actions without stopping other triggers", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "flag", { kind: "flag" }, true),
          makeState("w", "locked", { kind: "number" }, 0),
          makeTrigger(
            "w",
            "a-failing",
            { state: "w#flag", test: { is: true } },
            [
              { kind: "set", state: "w#locked", value: 99 },
              { kind: "tell", text: "Should be skipped after failure" },
            ],
          ),
          makeTrigger(
            "w",
            "b-healthy",
            { state: "w#flag", test: { is: true } },
            [{ kind: "tell", text: "Other trigger still runs" }],
          ),
        ],
        code: {
          guard(change) {
            if (change.state === "w#locked") return "locked is frozen";
            return undefined;
          },
        },
      },
    ]);

    const draft = createDraft(library, foldLog([]));
    const problems = await runTriggers(draft, {
      turn: 1,
      env: makeEnv(1),
      keeperHappened: new Set(),
      keeperJudged: false,
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain("locked is frozen");
    const tells = draft.events.filter((e) => e.type === "tell");
    expect(tells).toEqual([
      { type: "tell", from: "w#b-healthy", text: "Other trigger still runs" },
    ]);
  });

  it("isolates throwing onTurnEnd hooks and lets other packages finish", async () => {
    const library = buildTestLibrary([
      {
        id: "a-bad",
        start: "s",
        items: [
          makeNote("a-bad", "s"),
          makeState("a-bad", "count", { kind: "number" }, 0, { byCode: true }),
        ],
        code: {
          async onTurnEnd(ctx) {
            await ctx.change({ state: "count", add: 5, why: "before throw" });
            throw new Error("turnEnd exploded");
          },
        },
      },
      {
        id: "b-good",
        items: [
          makeState("b-good", "ticks", { kind: "number" }, 0, { byCode: true }),
        ],
        code: {
          async onTurnEnd(ctx) {
            await ctx.change({ state: "ticks", add: 1, why: "tick" });
          },
        },
      },
    ]);

    const draft = createDraft(library, foldLog([]));
    const problems = await runTurnEnds(draft, makeEnv(1));

    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain("turnEnd exploded");
    // Bad hook's change was dropped; good hook's byCode change succeeded.
    expect(draft.get("a-bad#count")).toBe(0);
    expect(draft.get("b-good#ticks")).toBe(1);
  });
});
