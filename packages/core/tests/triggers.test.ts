import { describe, expect, it } from "vitest";
import {
  createCallBudget,
  createTurnCallCache,
  type AbilityEnv,
} from "../src/agents/index.js";
import { Draft, foldLog, thingCount } from "../src/state/index.js";
import { scriptedModel } from "../src/testing.js";
import {
  evaluateCondition,
  runTriggers,
  runTurnEnds,
} from "../src/triggers/index.js";
import {
  NONE,
  PLAYER,
  type Library,
  type LogEntry,
  type ThingItem,
} from "../src/types.js";
import {
  buildTestLibrary,
  makeChar,
  makeNote,
  makeState,
  makeThing,
  makeTrigger,
} from "./helpers.js";

function makeEnv(): AbilityEnv {
  return {
    model: scriptedModel([]),
    random: () => 0.5,
    budget: createCallBudget(30),
    callCache: createTurnCallCache(),
    signal: new AbortController().signal,
    codeMs: 20_000,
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
    const draft = new Draft(library, foldLog([]));

    expect(
      evaluateCondition({ state: "w#empty", test: { is: 1 } }, draft),
    ).toBeUndefined();
    expect(
      evaluateCondition({ not: { state: "w#empty", test: { is: 1 } } }, draft),
    ).toBeUndefined();
    expect(
      evaluateCondition(
        {
          all: [
            { state: "w#empty", test: { is: 1 } },
            { state: "turn", test: { is: 2 } },
          ],
        },
        draft,
      ),
    ).toBe(false);
    expect(
      evaluateCondition(
        {
          any: [
            { state: "w#empty", test: { is: 1 } },
            { state: "turn", test: { is: 1 } },
          ],
        },
        draft,
      ),
    ).toBe(true);
    expect(
      evaluateCondition({ state: "w#bag", test: { has: "k1" } }, draft),
    ).toBe(true);
    expect(
      evaluateCondition(
        { state: "w#flags", test: { has: "__proto__" } },
        draft,
      ),
    ).toBe(false);
    expect(
      evaluateCondition({ state: "w#flags", test: { has: "visited" } }, draft),
    ).toBe(true);
    expect(
      evaluateCondition({ state: "w#trust[*]", test: { min: 1 } }, draft),
    ).toBe(false);

    draft.change(
      { kind: "host" },
      { state: "w#trust[w#b]", set: 2, why: "ok" },
    );
    expect(
      evaluateCondition({ state: "w#trust[*]", test: { min: 1 } }, draft),
    ).toBe(true);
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
      const draft = new Draft(library, foldLog(entries));
      if (setOil !== undefined) {
        draft.change(
          { kind: "host" },
          { state: "w#oil", set: setOil, why: "test" },
        );
      }
      await runTriggers(draft, makeEnv());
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

    const draft = new Draft(library, foldLog([]));
    await runTriggers(draft, makeEnv());

    expect(draft.problems).toEqual([]);
    expect(draft.value({ kind: "host" }, "w#chained")).toBe(true);
    // b-step1 fired once (0 -> 1), a-step2 fired once (1 -> 0); b-step1 did NOT fire a second time.
    expect(draft.value({ kind: "host" }, "w#x")).toBe(0);
    const fired = draft.events.filter(
      (e) => e.type === "trigger" && e.status === "fired",
    );
    expect(fired).toHaveLength(2);
  });

  it("resets and re-fires a trigger whose condition turns false then true again within one chain", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "pulse", { kind: "flag" }, false),
          makeTrigger("w", "a-watch", { state: "w#x", test: { is: 0 } }, [
            { kind: "tell", text: "x returned to zero" },
          ]),
          makeTrigger("w", "b-restore", { state: "w#x", test: { is: 1 } }, [
            { kind: "set", state: "w#x", value: 0 },
          ]),
          makeTrigger(
            "w",
            "c-pulse",
            { state: "w#pulse", test: { is: true } },
            [{ kind: "set", state: "w#x", value: 1 }],
          ),
        ],
      },
    ]);

    // Turn 1: a-watch fires and disarms while x stays 0.
    const d1 = new Draft(library, foldLog([]), 1);
    await runTriggers(d1, makeEnv());
    const entries = appendDraftEvents([], 1, d1.events);

    // Turn 2: c-pulse sets x=1 (a-watch resets on next pass), b-restore sets x=0, a-watch re-fires once.
    const d2 = new Draft(library, foldLog(entries), 2);
    d2.change({ kind: "host" }, { state: "w#pulse", set: true, why: "pulse" });
    await runTriggers(d2, makeEnv());

    const tells = d2.events.filter((e) => e.type === "tell").map((e) => e.text);
    expect(tells).toEqual(["x returned to zero"]);
    expect(d2.value({ kind: "host" }, "w#x")).toBe(0);
  });

  it("stops a failing trigger's remaining actions without stopping other triggers", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s")],
      },
      {
        id: "p",
        items: [
          makeState("p", "flag", { kind: "flag" }, true),
          makeState("p", "locked", { kind: "number" }, 0),
          makeTrigger(
            "p",
            "a-failing",
            { state: "p#flag", test: { is: true } },
            [
              { kind: "set", state: "p#locked", value: 99 },
              { kind: "tell", text: "Should be skipped after failure" },
            ],
          ),
          makeTrigger(
            "p",
            "b-healthy",
            { state: "p#flag", test: { is: true } },
            [{ kind: "tell", text: "Other trigger still runs" }],
          ),
        ],
        code: {
          guard(change) {
            if (change.state === "p#locked") return "locked is frozen";
            return undefined;
          },
        },
      },
    ]);

    const draft = new Draft(library, foldLog([]));
    await runTriggers(draft, makeEnv());

    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.message).toContain("locked is frozen");
    const tells = draft.events.filter((e) => e.type === "tell");
    expect(tells).toEqual([
      { type: "tell", from: "p#b-healthy", text: "Other trigger still runs" },
    ]);
  });

  it("runs code and judged sentence triggers in one ref-sorted order, leaves unwatched triggers alone, and hides secret trigger names in why", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "y", { kind: "number" }, 0),
          makeTrigger(
            "w",
            "a-code",
            { state: "turn", test: { is: 1 } },
            [{ kind: "set", state: "w#x", value: 1 }],
            { name: "First Code" },
          ),
          makeTrigger(
            "w",
            "m-secret",
            { state: "turn", test: { is: 1 } },
            [{ kind: "set", state: "w#y", value: 9 }],
            { name: "Secret Plot", secret: true },
          ),
          makeTrigger("w", "u-unwatched", "Never shown to keeper.", [], {
            name: "Unwatched",
          }),
          makeTrigger(
            "w",
            "z-sentence",
            "Someone rings the bell.",
            [{ kind: "set", state: "w#x", value: 2 }],
            { name: "Bell Rung" },
          ),
        ],
      },
    ]);

    // Pretend u-unwatched was already disarmed; because it is not in watched, it must NOT reset.
    const prev = foldLog([
      {
        seq: 1,
        turn: 0,
        event: { type: "trigger", trigger: "w#u-unwatched", status: "fired" },
      },
    ]);
    const draft = new Draft(library, prev, 1);
    await runTriggers(draft, makeEnv(), {
      watched: new Set(["w#z-sentence"]),
      happened: new Set(["w#z-sentence"]),
    });

    // w#a-code ran BEFORE w#z-sentence -> final x is 2.
    expect(draft.value({ kind: "host" }, "w#x")).toBe(2);
    expect(draft.triggerStatus("w#u-unwatched").armed).toBe(false);
    const whys = draft.events
      .filter((e) => e.type === "change")
      .map((e) => [(e.by as { ref: string }).ref, e.change.why]);
    expect(whys).toEqual([
      ["w#a-code", "First Code"],
      ["w#m-secret", ""],
      ["w#z-sentence", "Bell Rung"],
    ]);
  });

  it("isolates throwing onTurnEnd hooks and lets other packages finish", async () => {
    const library = buildTestLibrary([
      { id: "w", start: "s", items: [makeNote("w", "s")] },
      {
        id: "a-bad",
        items: [
          makeState("a-bad", "count", { kind: "number" }, 0, { byOwner: true }),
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
          makeState("b-good", "ticks", { kind: "number" }, 0, {
            byOwner: true,
          }),
        ],
        code: {
          async onTurnEnd(ctx) {
            await ctx.change({ state: "ticks", add: 1, why: "tick" });
          },
        },
      },
    ]);

    const draft = new Draft(library, foldLog([]));
    await runTurnEnds(draft, makeEnv());

    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.message).toContain("turnEnd exploded");
    // Bad hook's change was dropped; good hook's byOwner change succeeded.
    expect(draft.value({ kind: "host" }, "a-bad#count")).toBe(0);
    expect(draft.value({ kind: "host" }, "b-good#ticks")).toBe(1);
  });

  it("batches all give actions of a trigger at the first give position and skips remaining actions on failure", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "mara"),
          makeChar("w", "lin"),
          makeState("w", "step", { kind: "number" }, 0),
          makeThing("w", "lamp", { stock: { "w#mara": 1 } }),
          makeThing("w", "key", { stock: { "w#mara": 1 }, byOwner: true }),
          // First give (player -> lin) only works because second give (mara -> player) runs in the same batch!
          makeTrigger("w", "a-swap", { state: "turn", test: { is: 1 } }, [
            { kind: "set", state: "w#step", value: 1 },
            {
              kind: "give",
              thing: "w#lamp",
              from: PLAYER,
              to: "w#lin",
              count: 1,
            },
            { kind: "tell", text: "Swap complete." },
            {
              kind: "give",
              thing: "w#lamp",
              from: "w#mara",
              to: PLAYER,
              count: 1,
            },
            {
              kind: "give",
              thing: "w#key",
              from: "w#mara",
              to: PLAYER,
              count: 1,
            },
          ]),
          // Failing batch: neither give happens, and the trailing tell is skipped!
          makeTrigger("w", "b-short", { state: "turn", test: { is: 1 } }, [
            {
              kind: "give",
              thing: "w#key",
              from: PLAYER,
              to: "w#lin",
              count: 1,
            },
            {
              kind: "give",
              thing: "w#lamp",
              from: PLAYER,
              to: "w#lin",
              count: 5,
            },
            { kind: "tell", text: "Must be skipped." },
          ]),
          // Trigger can also spawn from none and consume to none.
          makeTrigger("w", "c-spawn", { state: "turn", test: { is: 1 } }, [
            { kind: "give", thing: "w#lamp", from: NONE, to: PLAYER, count: 2 },
          ]),
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]), 1);
    await runTriggers(draft, makeEnv());

    const lamp = library.items.get("w#lamp") as ThingItem;
    const key = library.items.get("w#key") as ThingItem;
    // a-swap ran atomically before its tell; b-short failed without moving key; c-spawn gave 2 lamps.
    expect(thingCount(lamp, "w#lin", draft.state)).toBe(1);
    expect(thingCount(lamp, "w#mara", draft.state)).toBe(0);
    expect(thingCount(lamp, PLAYER, draft.state)).toBe(2);
    expect(thingCount(key, PLAYER, draft.state)).toBe(1);
    expect(thingCount(key, "w#lin", draft.state)).toBe(0);

    const aSwapIdxGive = draft.events.findIndex(
      (e) =>
        e.type === "give" && e.by.kind === "trigger" && e.by.ref === "w#a-swap",
    );
    const aSwapIdxTell = draft.events.findIndex(
      (e) => e.type === "tell" && e.from === "w#a-swap",
    );
    expect(aSwapIdxGive).toBeGreaterThan(-1);
    expect(aSwapIdxGive).toBeLessThan(aSwapIdxTell);
    expect(
      draft.events.filter(
        (e) =>
          e.type === "give" &&
          e.by.kind === "trigger" &&
          e.by.ref === "w#a-swap",
      ),
    ).toHaveLength(1);
    expect(
      draft.events.some(
        (e) => e.type === "tell" && e.text === "Must be skipped.",
      ),
    ).toBe(false);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]?.message).toContain("player is short 5");
  });

  it("excludes other packages' secret characters from [*] while including public and own characters", async () => {
    // World has no characters; plugin adds only a secret character -> world's trust[*] MUST NOT fire.
    const libSecretOnly = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "trust", { kind: "number" }, 1, { each: "character" }),
          makeThing("w", "coin"),
          makeTrigger("w", "reward", { state: "w#trust[*]", test: { is: 1 } }, [
            { kind: "give", thing: "w#coin", from: NONE, to: PLAYER, count: 1 },
          ]),
        ],
      },
      {
        id: "ext",
        items: [makeChar("ext", "spy", { secret: true })],
      },
    ]);
    const d1 = new Draft(libSecretOnly, foldLog([]), 1);
    await runTriggers(d1, makeEnv());
    expect(
      thingCount(
        libSecretOnly.items.get("w#coin") as ThingItem,
        PLAYER,
        d1.state,
      ),
    ).toBe(0);

    // Reverse: plugin has trust[*] and world has only a secret character -> MUST NOT fire;
    // adding a public character (even from another package without needs, or created in play) DOES fire!
    const libPlugin = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s"), makeChar("w", "ghost", { secret: true })],
      },
      {
        id: "p",
        items: [
          makeState("p", "mark", { kind: "number" }, 1, { each: "character" }),
          makeThing("p", "token"),
          makeTrigger("p", "grant", { state: "p#mark[*]", test: { is: 1 } }, [
            {
              kind: "give",
              thing: "p#token",
              from: NONE,
              to: PLAYER,
              count: 1,
            },
          ]),
        ],
      },
    ]);
    const d2 = new Draft(libPlugin, foldLog([]), 1);
    await runTriggers(d2, makeEnv());
    expect(
      thingCount(libPlugin.items.get("p#token") as ThingItem, PLAYER, d2.state),
    ).toBe(0);

    // Now create a public character in play -> p#grant fires!
    d2.push({
      type: "create",
      by: { kind: "host" },
      item: makeChar("session", "guest"),
    });
    await runTriggers(d2, makeEnv());
    expect(
      thingCount(libPlugin.items.get("p#token") as ThingItem, PLAYER, d2.state),
    ).toBe(1);
  });
});
