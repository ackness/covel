import { describe, expect, it } from "vitest";
import { runAfterRuntimes } from "../src/agents/index.js";
import { Draft, foldLog, thingCount } from "../src/state/index.js";
import { buildView } from "../src/view.js";
import {
  evaluateCondition,
  executeTriggerOutcome,
  outcomeSpoils,
  runConditionTriggers,
  runEveryTurnTriggers,
  runHeldNonEventTriggers,
} from "../src/triggers/index.js";
import {
  NONE,
  PLAYER,
  type Library,
  type LogEntry,
  type RuntimeContext,
  type ThingItem,
} from "../src/types.js";
import {
  buildTestLibrary,
  makeChar,
  makeNote,
  makePlace,
  makeRuntime,
  makeState,
  makeThing,
  makeTrigger,
} from "./helpers.js";

function appendDraftEvents(
  entries: LogEntry[],
  turn: number,
  events: readonly LogEntry["event"][],
): LogEntry[] {
  let seq = entries.at(-1)?.seq ?? 0;
  return [...entries, ...events.map((event) => ({ seq: ++seq, turn, event }))];
}

describe("evaluateCondition (three-valued, has, at)", () => {
  it("keeps unknown state values unknown under not, and handles wildcard, has, and unknown-place at", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makePlace("w", "pier"),
          makePlace("w", "tower"),
          makeChar("w", "a", { at: "pier", playable: true }),
          makeChar("w", "b"), // unknown place!
          makeThing("w", "lamp", { stock: { "w#pier": 2, "w#a": 1 } }),
          makeState("w", "empty", { kind: "number" }, null),
          makeState("w", "bag", { kind: "list" }, [{ id: "k1", name: "Key" }]),
          makeState("w", "flags", { kind: "record" }, { visited: true }),
          makeState("w", "trust", { kind: "number" }, 0, { each: "character" }),
        ],
      },
    ]);
    const draft = new Draft(library, foldLog([]));

    // Empty state is undefined even under `not`.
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

    // List/record `has` and wildcard `[*]`.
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

    // `has` on place and player, default min=1, and max=0.
    expect(
      evaluateCondition(
        { has: { who: "w#pier", thing: "w#lamp", min: 2 } },
        draft,
      ),
    ).toBe(true);
    expect(
      evaluateCondition({ has: { who: PLAYER, thing: "w#lamp" } }, draft),
    ).toBe(false);
    expect(
      evaluateCondition(
        { has: { who: PLAYER, thing: "w#lamp", max: 0 } },
        draft,
      ),
    ).toBe(true);

    // `at`: unknown place is false, so `not: { at: ... }` is TRUE!
    expect(
      evaluateCondition({ at: { who: PLAYER, place: "w#pier" } }, draft),
    ).toBe(false);
    expect(
      evaluateCondition(
        { not: { at: { who: PLAYER, place: "w#pier" } } },
        draft,
      ),
    ).toBe(true);
    expect(
      evaluateCondition({ at: { who: "w#b", place: "w#pier" } }, draft),
    ).toBe(false);
    expect(
      evaluateCondition(
        { not: { at: { who: "w#b", place: "w#pier" } } },
        draft,
      ),
    ).toBe(true);

    // Choosing character `a` as player folds `a`'s stock & location into PLAYER.
    draft.push({ type: "player", character: "w#a" });
    expect(
      evaluateCondition({ has: { who: PLAYER, thing: "w#lamp" } }, draft),
    ).toBe(true);
    expect(
      evaluateCondition({ at: { who: PLAYER, place: "w#pier" } }, draft),
    ).toBe(true);
    expect(
      evaluateCondition(
        { not: { at: { who: PLAYER, place: "w#pier" } } },
        draft,
      ),
    ).toBe(false);
  });
});

describe("runConditionTriggers", () => {
  it("handles edge triggering, reset, repeat: once, chance misses, and undo", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "oil", { kind: "number", min: 0, max: 10 }, 0),
          makeTrigger("w", "lamp-out", {
            when: { state: "w#oil", test: { max: 0 } },
            do: [{ kind: "tell", text: "The lamp went out." }],
          }),
          makeTrigger("w", "first-dark", {
            when: { state: "w#oil", test: { max: 0 } },
            repeat: "once",
            chance: 0.5,
            do: [{ kind: "tell", text: "First darkness." }],
          }),
        ],
      },
    ]);

    let entries: LogEntry[] = [];
    const step = (
      turn: number,
      opts: { setOil?: number; rand?: number } = {},
    ) => {
      const draft = new Draft(library, foldLog(entries), turn);
      if (opts.setOil !== undefined) {
        draft.change(
          { kind: "host" },
          { state: "w#oil", set: opts.setOil, why: "test" },
        );
      }
      runConditionTriggers(draft, () => opts.rand ?? 0.2);
      entries = appendDraftEvents(entries, turn, draft.events);
      return draft.events.filter((e) => e.type === "tell").map((e) => e.text);
    };

    // Turn 1: first-dark misses draw (0.8 >= 0.5), lamp-out fires.
    expect(step(1, { rand: 0.8 })).toEqual(["The lamp went out."]);
    expect(foldLog(entries).triggers.get("w#first-dark")).toMatchObject({
      armed: false,
      firedEver: false,
      handled: { turn: 1, status: "missed" },
    });
    // Turn 2: oil still 0 -> missed trigger waits for reset, does NOT retry while still true.
    expect(step(2, { rand: 0.1 })).toEqual([]);
    // Turn 3: oil refilled -> both lamp-out AND missed once trigger reset!
    expect(step(3, { setOil: 5 })).toEqual([]);
    expect(foldLog(entries).triggers.get("w#first-dark")?.armed).toBe(true);
    // Turn 4: oil drops to 0 -> first-dark wins draw (0.1 < 0.5) and fires!
    const beforeTurn4 = entries.length;
    expect(step(4, { setOil: 0, rand: 0.1 })).toEqual([
      "First darkness.",
      "The lamp went out.",
    ]);
    // Turn 5 & 6: refill then drop again -> once trigger is spent, only lamp-out re-fires.
    expect(step(5, { setOil: 5 })).toEqual([]);
    expect(step(6, { setOil: 0, rand: 0.1 })).toEqual(["The lamp went out."]);

    // Undo back to end of turn 3 -> once trigger can fire again!
    entries = entries.slice(0, beforeTurn4);
    expect(step(4, { setOil: 0, rand: 0.1 })).toEqual([
      "First darkness.",
      "The lamp went out.",
    ]);
  });

  it("rolls back the whole outcome atomically on failure and retries a refused when-trigger next turn without waiting for reset", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeNote("w", "truth", { secret: true, text: "Hidden truth." }),
          makeChar("w", "mara"),
          makeThing("w", "coin", { stock: { "w#mara": 1 } }),
          makeState("w", "flag", { kind: "flag" }, true),
          makeState("w", "step", { kind: "number" }, 0),
          makeTrigger("w", "a-atomic", {
            when: { state: "w#flag", test: { is: true } },
            repeat: "once",
            do: [
              { kind: "set", state: "w#step", value: 1 },
              { kind: "reveal", item: "w#truth" },
              {
                kind: "give",
                thing: "w#coin",
                from: PLAYER,
                to: "w#mara",
                count: 1,
              },
              { kind: "tell", text: "Completed." },
            ],
          }),
          makeTrigger("w", "b-healthy", {
            when: { state: "w#flag", test: { is: true } },
            do: [{ kind: "tell", text: "Other trigger still runs." }],
          }),
        ],
      },
    ]);

    // Turn 1: player has 0 coins -> 3rd action fails -> step stays 0, truth stays secret, no tell!
    const d1 = new Draft(library, foldLog([]), 1);
    runConditionTriggers(d1, () => 0.5);

    expect(d1.value({ kind: "host" }, "w#step")).toBe(0);
    expect(d1.library.items.get("w#truth")?.secret).toBe(true);
    expect(d1.state.revealed).toEqual([]);
    expect(d1.state.pendingForHost).toEqual([
      { type: "tell", from: "w#b-healthy", text: "Other trigger still runs." },
    ]);
    // Refused when-only trigger logs a notice (not error) for authors, and does NOT disarm or spend once.
    expect(d1.problems).toEqual([
      expect.objectContaining({
        level: "notice",
        item: "w#a-atomic",
        message: expect.stringContaining("player is short 1"),
      }),
    ]);
    expect(d1.triggerStatus("w#a-atomic")).toMatchObject({
      armed: true,
      firedEver: false,
      handled: { turn: 1, status: "refused" },
    });
    // Does not retry within the same turn even if player gets a coin now.
    d1.give(
      { kind: "host" },
      {
        gives: [{ thing: "w#coin", from: "w#mara", to: PLAYER, count: 1 }],
        why: "given",
      },
    );
    runConditionTriggers(d1, () => 0.5);
    expect(d1.value({ kind: "host" }, "w#step")).toBe(0);

    // Turn 2: condition is STILL true (no reset happened!) -> retries and succeeds!
    const entries = appendDraftEvents([], 1, d1.events);
    const d2 = new Draft(library, foldLog(entries), 2);
    runConditionTriggers(d2, () => 0.5);
    expect(d2.value({ kind: "host" }, "w#step")).toBe(1);
    expect(d2.library.items.get("w#truth")?.secret).toBe(false);
    expect(d2.state.revealed).toEqual(["w#truth"]);
    expect(d2.triggerStatus("w#a-atomic").firedEver).toBe(true);
  });

  it("chains in ref order, re-checks conditions before each trigger, and terminates safely on loops", () => {
    const library: Library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "chained", { kind: "flag" }, false),
          makeState("w", "cancelled", { kind: "flag" }, false),
          makeTrigger("w", "a-step2", {
            when: { state: "w#x", test: { is: 1 } },
            do: [
              { kind: "set", state: "w#chained", value: true },
              { kind: "set", state: "w#x", value: 0 },
            ],
          }),
          makeTrigger("w", "b-step1", {
            when: { state: "w#x", test: { is: 0 } },
            do: [{ kind: "set", state: "w#x", value: 1 }],
          }),
          // Would have been true at x=0, but b-step1 ran first (ref order) and changed x to 1!
          makeTrigger("w", "c-stale", {
            when: { state: "w#x", test: { is: 0 } },
            do: [{ kind: "set", state: "w#cancelled", value: true }],
          }),
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]));
    runConditionTriggers(draft, () => 0.5);

    expect(draft.problems).toEqual([]);
    expect(draft.value({ kind: "host" }, "w#chained")).toBe(true);
    expect(draft.value({ kind: "host" }, "w#x")).toBe(0);
    // On pass 1: b-step1 changed x -> 1, so c-stale re-checked and skipped!
    // On pass 2: a-step2 changed x -> 0, then c-stale checked on pass 2 and ran!
    expect(draft.value({ kind: "host" }, "w#cancelled")).toBe(true);
    const firedOrder = draft.events
      .filter((e) => e.type === "trigger" && e.status === "fired")
      .map((e) => (e as { trigger: string }).trigger);
    expect(firedOrder).toEqual(["w#b-step1", "w#a-step2", "w#c-stale"]);
  });

  it("skips a later trigger whose condition was invalidated by an earlier trigger in the same pass", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "ready", { kind: "flag" }, true),
          makeState("w", "second-ran", { kind: "flag" }, false),
          makeTrigger("w", "a-first", {
            when: { state: "w#ready", test: { is: true } },
            do: [{ kind: "set", state: "w#ready", value: false }],
          }),
          makeTrigger("w", "b-second", {
            when: { state: "w#ready", test: { is: true } },
            do: [{ kind: "set", state: "w#second-ran", value: true }],
          }),
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]));
    runConditionTriggers(draft, () => 0.5);
    expect(draft.value({ kind: "host" }, "w#ready")).toBe(false);
    expect(draft.value({ kind: "host" }, "w#second-ran")).toBe(false);
  });

  it("resets and re-fires a trigger whose condition turns false then true again within one chain regardless of ref order", () => {
    for (const [setId, clearId] of [
      ["b-set", "c-clear"],
      ["c-set", "b-clear"],
    ] as const) {
      const library = buildTestLibrary([
        {
          id: "w",
          start: "s",
          items: [
            makeNote("w", "s"),
            makeState("w", "x", { kind: "number" }, 0),
            makeState("w", "score", { kind: "number" }, 0),
            makeTrigger("w", "a-watch", {
              when: { state: "w#x", test: { is: 0 } },
              do: [{ kind: "add", state: "w#score", value: 1 }],
            }),
            makeTrigger("w", setId, {
              when: { state: "turn", test: { is: 2 } },
              do: [{ kind: "set", state: "w#x", value: 1 }],
            }),
            makeTrigger("w", clearId, {
              when: { state: "w#x", test: { is: 1 } },
              do: [{ kind: "set", state: "w#x", value: 0 }],
            }),
          ],
        },
      ]);

      const d1 = new Draft(library, foldLog([]), 1);
      runConditionTriggers(d1, () => 0.5);
      expect(d1.value({ kind: "host" }, "w#score")).toBe(1);

      const d2 = new Draft(
        library,
        foldLog(appendDraftEvents([], 1, d1.events)),
        2,
      );
      runConditionTriggers(d2, () => 0.5);
      expect(d2.value({ kind: "host" }, "w#x")).toBe(0);
      expect(d2.value({ kind: "host" }, "w#score")).toBe(2);
    }

    // Held non-event triggers sync condition resets after each firing (so `a-watch` resets between b and c).
    const heldLib = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeNote("w", "s1", { secret: true, text: "First secret." }),
          makeNote("w", "s2", { secret: true, text: "Second secret." }),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "ready", { kind: "flag" }, false),
          makeState("w", "score", { kind: "number" }, 0),
          makeTrigger("w", "a-watch", {
            when: { state: "w#x", test: { is: 0 } },
            do: [{ kind: "add", state: "w#score", value: 1 }],
          }),
          makeTrigger("w", "b-set", {
            when: { state: "w#ready", test: { is: true } },
            do: [
              { kind: "set", state: "w#x", value: 1 },
              { kind: "reveal", item: "w#s1" },
            ],
          }),
          makeTrigger("w", "c-clear", {
            when: { state: "w#ready", test: { is: true } },
            do: [
              { kind: "set", state: "w#x", value: 0 },
              { kind: "reveal", item: "w#s2" },
            ],
          }),
        ],
      },
    ]);
    const hd1 = new Draft(heldLib, foldLog([]), 1);
    runConditionTriggers(hd1, () => 0.5);
    hd1.push({
      type: "story",
      actions: [],
      text: "T1.",
      choices: [],
    });
    hd1.change(
      { kind: "keeper" },
      { state: "w#ready", set: true, why: "ready" },
    );
    runConditionTriggers(hd1, () => 0.5);
    expect(hd1.value({ kind: "host" }, "w#score")).toBe(1);
    const hd2 = new Draft(
      heldLib,
      foldLog(appendDraftEvents([], 1, hd1.events)),
      2,
    );
    runHeldNonEventTriggers(hd2, () => 0.5);
    runConditionTriggers(hd2, () => 0.5);
    expect(hd2.value({ kind: "host" }, "w#score")).toBe(2);

    // Every-turn triggers also sync condition resets after each firing.
    const everyLib = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "score", { kind: "number" }, 0),
          makeTrigger("w", "a-watch", {
            when: { state: "w#x", test: { is: 0 } },
            do: [{ kind: "add", state: "w#score", value: 1 }],
          }),
          makeTrigger("w", "b-set", {
            when: { state: "turn", test: { min: 2 } },
            repeat: "every-turn",
            do: [{ kind: "set", state: "w#x", value: 1 }],
          }),
          makeTrigger("w", "c-clear", {
            when: { state: "turn", test: { min: 2 } },
            repeat: "every-turn",
            do: [{ kind: "set", state: "w#x", value: 0 }],
          }),
        ],
      },
    ]);
    const ed1 = new Draft(everyLib, foldLog([]), 1);
    runConditionTriggers(ed1, () => 0.5);
    expect(ed1.value({ kind: "host" }, "w#score")).toBe(1);
    const ed2 = new Draft(
      everyLib,
      foldLog(appendDraftEvents([], 1, ed1.events)),
      2,
    );
    runEveryTurnTriggers(ed2, () => 0.5);
    runConditionTriggers(ed2, () => 0.5);
    expect(ed2.value({ kind: "host" }, "w#score")).toBe(2);
  });

  it("holds spoiling condition and every-turn triggers after the story and runs them at next turn start without re-checking when", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeNote("w", "truth", {
            secret: true,
            text: "The mirror is cracked.",
          }),
          makeChar("w", "mara"),
          makeThing("w", "letter", {
            secret: true,
            stock: { "w#mara": 1 },
          }),
          makeThing("w", "map", {
            secret: true,
            stock: { "w#mara": 1 },
          }),
          makeState("w", "clues", { kind: "number" }, 3),
          makeState("w", "alarm", { kind: "flag" }, false),
          makeTrigger("w", "a-alarm", {
            when: { state: "w#clues", test: { min: 3 } },
            do: [{ kind: "set", state: "w#alarm", value: true }],
          }),
          makeTrigger("w", "b-reveal", {
            // `turn: 1` is FALSE on turn 2, yet held trigger still runs at turn 2 start!
            when: {
              all: [
                { state: "turn", test: { is: 1 } },
                { state: "w#clues", test: { min: 3 } },
              ],
            },
            chance: 0.5,
            do: [{ kind: "reveal", item: "w#truth" }],
          }),
          makeTrigger("w", "c-secret-gift", {
            when: { state: "w#clues", test: { min: 3 } },
            do: [
              {
                kind: "give",
                thing: "w#letter",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
            ],
          }),
          makeTrigger("w", "d-end", {
            when: { state: "turn", test: { is: 1 } },
            do: [{ kind: "end", text: "The harbor is saved." }],
          }),
          makeTrigger("w", "e-second-end", {
            when: { state: "turn", test: { is: 1 } },
            do: [{ kind: "end", text: "Second ending must be dropped." }],
          }),
          makeTrigger("w", "f-daily-secret", {
            when: { state: "w#clues", test: { min: 3 } },
            repeat: "every-turn",
            do: [
              {
                kind: "give",
                thing: "w#map",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
            ],
          }),
        ],
      },
    ]);

    let draws = 0;
    const countRand = () => {
      draws++;
      return 0.1;
    };

    // Turn 1 already has a story -> spoilers are marked `held` without drawing or applying!
    const afterStoryState = foldLog([
      {
        seq: 1,
        turn: 1,
        event: {
          type: "story",
          actions: [],
          text: "Turn 1 story.",
          choices: [],
        },
      },
    ]);
    const d1 = new Draft(library, afterStoryState, 1);
    expect(outcomeSpoils([{ kind: "reveal", item: "w#truth" }], d1)).toBe(true);
    expect(outcomeSpoils([{ kind: "end", text: "Done." }], d1)).toBe(true);
    expect(
      outcomeSpoils(
        [
          {
            kind: "give",
            thing: "w#letter",
            from: "w#mara",
            to: PLAYER,
            count: 1,
          },
        ],
        d1,
      ),
    ).toBe(true);
    expect(
      outcomeSpoils([{ kind: "set", state: "w#alarm", value: true }], d1),
    ).toBe(false);

    runConditionTriggers(d1, countRand);
    runEveryTurnTriggers(d1, countRand);
    expect(draws).toBe(0);
    expect(d1.value({ kind: "host" }, "w#alarm")).toBe(true);
    expect(d1.state.revealed).toEqual([]);
    expect(d1.state.ending).toBeUndefined();
    expect(
      thingCount(library.items.get("w#letter") as ThingItem, PLAYER, d1.state),
    ).toBe(0);
    expect(
      thingCount(library.items.get("w#map") as ThingItem, PLAYER, d1.state),
    ).toBe(0);
    expect(
      d1.events
        .filter((e) => e.type === "trigger" && e.status === "held")
        .map((e) => (e as { trigger: string }).trigger),
    ).toEqual([
      "w#b-reveal",
      "w#c-secret-gift",
      "w#d-end",
      "w#e-second-end",
      "w#f-daily-secret",
    ]);

    // Turn 2 start: runHeldNonEventTriggers executes all held non-event rules without re-checking `when`,
    // still enforcing single-ending (dropping e-second-end), drawing on turn 2!
    const entries = appendDraftEvents(
      [
        {
          seq: 1,
          turn: 1,
          event: {
            type: "story",
            actions: [],
            text: "Turn 1 story.",
            choices: [],
          },
        },
      ],
      1,
      d1.events,
    );
    const d2 = new Draft(library, foldLog(entries), 2);
    runHeldNonEventTriggers(d2, countRand);
    runConditionTriggers(d2, countRand);
    expect(draws).toBe(1);
    expect(d2.state.revealed).toEqual(["w#truth"]);
    expect(d2.state.ending).toEqual({ turn: 2, text: "The harbor is saved." });
    expect(d2.triggerStatus("w#e-second-end").held).toBeUndefined();
    expect(
      d2.events.some(
        (e) =>
          e.type === "trigger" &&
          e.trigger === "w#e-second-end" &&
          e.status === "dropped",
      ),
    ).toBe(true);
    expect(
      thingCount(library.items.get("w#letter") as ThingItem, PLAYER, d2.state),
    ).toBe(1);
    expect(
      thingCount(library.items.get("w#map") as ThingItem, PLAYER, d2.state),
    ).toBe(1);
    // Once letter is public, giving it again is no longer a spoiler.
    expect(
      outcomeSpoils(
        [
          {
            kind: "give",
            thing: "w#letter",
            from: "w#mara",
            to: PLAYER,
            count: 1,
          },
        ],
        d2,
      ),
    ).toBe(false);

    const view = buildView(library, d2.state);
    expect(view.revealed.map((i) => i.ref)).toEqual(["w#truth"]);
    expect(view.ending).toEqual({ turn: 2, text: "The harbor is saved." });
  });

  it("allows at most one ending per game", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "done", { kind: "flag" }, true),
          makeTrigger("w", "a-first-end", {
            when: { state: "w#done", test: { is: true } },
            do: [{ kind: "end", text: "First ending." }],
          }),
          makeTrigger("w", "b-second-end", {
            when: { state: "w#done", test: { is: true } },
            do: [{ kind: "end", text: "Second ending." }],
          }),
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]), 1);
    runConditionTriggers(draft, () => 0.5);
    expect(draft.state.ending).toEqual({ turn: 1, text: "First ending." });
    expect(draft.events.filter((e) => e.type === "end")).toHaveLength(1);
  });

  it("hides secret trigger names in why and respects every-turn triggers", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "oil", { kind: "number", min: 0, max: 100 }, 20),
          makeState("w", "secret-val", { kind: "number" }, 0),
          makeTrigger("w", "a-burn", {
            name: "Burn Oil",
            when: { state: "w#oil", test: { min: 1 } },
            repeat: "every-turn",
            do: [{ kind: "add", state: "w#oil", value: -5 }],
          }),
          makeTrigger("w", "m-secret", {
            name: "Secret Plot",
            secret: true,
            when: { state: "w#oil", test: { max: 15 } },
            do: [{ kind: "set", state: "w#secret-val", value: 9 }],
          }),
        ],
      },
    ]);

    // Turn 1: every-turn burns 20 -> 15, then condition trigger sets secret-val -> 9 with empty why.
    const d1 = new Draft(library, foldLog([]), 1);
    runEveryTurnTriggers(d1, () => 0.5);
    runConditionTriggers(d1, () => 0.5);
    expect(d1.value({ kind: "host" }, "w#oil")).toBe(15);
    expect(d1.value({ kind: "host" }, "w#secret-val")).toBe(9);
    expect(
      d1.events
        .filter((e) => e.type === "change")
        .map((e) => [(e.by as { ref: string }).ref, e.change.why]),
    ).toEqual([
      ["w#a-burn", "Burn Oil"],
      ["w#m-secret", ""],
    ]);

    // Turn 2: every-turn fires AGAIN without reset -> 15 -> 10.
    const d2 = new Draft(
      library,
      foldLog(appendDraftEvents([], 1, d1.events)),
      2,
    );
    runEveryTurnTriggers(d2, () => 0.5);
    expect(d2.value({ kind: "host" }, "w#oil")).toBe(10);
  });

  it("isolates throwing after runtimes and chains condition triggers immediately on each write", async () => {
    const library = buildTestLibrary([
      { id: "w", start: "s", items: [makeNote("w", "s")] },
      {
        id: "a-bad",
        items: [
          makeState("a-bad", "count", { kind: "number" }, 0, { byOwner: true }),
          makeRuntime("a-bad", "tick", {
            at: "after",
            writes: ["count"],
          }),
        ],
        code: {
          tick(_input: unknown, ctx: RuntimeContext) {
            ctx.change({ state: "count", add: 5, why: "before throw" });
            throw new Error("after exploded");
          },
        },
      },
      {
        id: "b-good",
        items: [
          makeState("b-good", "ticks", { kind: "number" }, 0, {
            byOwner: true,
          }),
          makeState("b-good", "chained", { kind: "flag" }, false),
          makeTrigger("b-good", "on-tick", {
            when: { state: "b-good#ticks", test: { is: 1 } },
            do: [{ kind: "set", state: "b-good#chained", value: true }],
          }),
          makeRuntime("b-good", "tick", {
            at: "after",
            writes: ["ticks"],
          }),
        ],
        code: {
          tick(_input: unknown, ctx: RuntimeContext) {
            ctx.change({ state: "ticks", add: 1, why: "tick" });
          },
        },
      },
      {
        id: "c-after",
        needs: ["b-good"],
        items: [
          makeState("c-after", "saw-chained", { kind: "flag" }, false),
          makeRuntime("c-after", "observe", {
            at: "after",
            read: ["b-good#chained"],
            writes: ["saw-chained"],
          }),
        ],
        code: {
          observe(_input: unknown, ctx: RuntimeContext) {
            if (ctx.get("b-good#chained") === true) {
              ctx.change({
                state: "saw-chained",
                set: true,
                why: "chained before c-after",
              });
            }
          },
        },
      },
    ]);

    const draft = new Draft(library, foldLog([]));
    await runAfterRuntimes(draft, { random: () => 0.5, codeMs: 20_000 });

    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.message).toContain("after exploded");
    expect(draft.value({ kind: "host" }, "a-bad#count")).toBe(0);
    expect(draft.value({ kind: "host" }, "b-good#ticks")).toBe(1);
    expect(draft.value({ kind: "host" }, "b-good#chained")).toBe(true);
    // Proves condition trigger ran right after b-good's write, BEFORE c-after's after runtime!
    expect(draft.value({ kind: "host" }, "c-after#saw-chained")).toBe(true);
  });

  it("batches all give actions of a trigger at the first give position and rolls back whole trigger on shortage", () => {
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
          makeTrigger("w", "a-swap", {
            when: { state: "turn", test: { is: 1 } },
            do: [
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
            ],
          }),
          makeTrigger("w", "b-short", {
            when: { state: "turn", test: { is: 1 } },
            do: [
              { kind: "set", state: "w#step", value: 99 },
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
            ],
          }),
          makeTrigger("w", "c-spawn", {
            when: { state: "turn", test: { is: 1 } },
            do: [
              {
                kind: "give",
                thing: "w#lamp",
                from: NONE,
                to: PLAYER,
                count: 2,
              },
            ],
          }),
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]), 1);
    runConditionTriggers(draft, () => 0.5);

    const lamp = library.items.get("w#lamp") as ThingItem;
    const key = library.items.get("w#key") as ThingItem;
    // b-short rolled back even its earlier `set step: 99`!
    expect(draft.value({ kind: "host" }, "w#step")).toBe(1);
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
      draft.events.some(
        (e) => e.type === "tell" && e.text === "Must be skipped.",
      ),
    ).toBe(false);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]?.level).toBe("notice");
    expect(draft.problems[0]?.message).toContain("player is short 5");
  });

  it("handles dropped status, unsure transparency, and give-before-reveal in the same outcome", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "mara"),
          makeThing("w", "secret-map", {
            name: "Secret Map",
            secret: true,
            text: "Shows a hidden cove.",
            stock: { "w#mara": 1 },
          }),
          makeState("w", "count", { kind: "number" }, 0),
          makeTrigger("w", "ev", {
            event: "Something happens",
            do: [{ kind: "add", state: "w#count", value: 1 }],
          }),
          makeTrigger("w", "give-then-reveal", {
            event: "Mara hands over the map",
            do: [
              {
                kind: "give",
                thing: "w#secret-map",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
              { kind: "reveal", item: "w#secret-map" },
            ],
          }),
        ],
      },
    ]);

    // Case 1: held from turn 1, dropped on turn 2 -> only clears held, can STILL fire on turn 2!
    const heldState = foldLog([
      {
        seq: 1,
        turn: 1,
        event: { type: "trigger", trigger: "w#ev", status: "held" },
      },
    ]);
    const d1 = new Draft(library, heldState, 2);
    d1.push({
      type: "trigger",
      trigger: "w#ev",
      status: "dropped",
      basis: { by: "host" },
    });
    expect(d1.triggerStatus("w#ev").held).toBeUndefined();
    expect(d1.triggerStatus("w#ev").handled).toEqual({
      turn: 1,
      status: "held",
    });
    expect(
      executeTriggerOutcome(
        library.items.get("w#ev") as never,
        0,
        d1,
        () => 0.5,
        { basis: { by: "host" } },
      ),
    ).toBe("fired");
    expect(d1.value({ kind: "host" }, "w#count")).toBe(1);

    // Case 2: NOT held, dropped on turn 2 -> counts as handled on turn 2, cannot fire again this turn!
    const d2 = new Draft(library, foldLog([]), 2);
    d2.push({
      type: "trigger",
      trigger: "w#ev",
      status: "dropped",
      basis: { by: "host" },
    });
    expect(d2.triggerStatus("w#ev").handled).toEqual({
      turn: 2,
      status: "dropped",
    });
    expect(
      executeTriggerOutcome(
        library.items.get("w#ev") as never,
        0,
        d2,
        () => 0.5,
        { basis: { by: "host" } },
      ),
    ).toBe("skipped");
    expect(d2.value({ kind: "host" }, "w#count")).toBe(0);

    // Case 3: `unsure` is logged only and does NOT mark the trigger handled or block firing this turn.
    const d3 = new Draft(library, foldLog([]), 1);
    d3.push({
      type: "trigger",
      trigger: "w#ev",
      status: "unsure",
      basis: { by: "judge", probability: 0.5 },
    });
    expect(d3.triggerStatus("w#ev")).toEqual({
      armed: true,
      firedEver: false,
    });
    expect(
      executeTriggerOutcome(
        library.items.get("w#ev") as never,
        0,
        d3,
        () => 0.5,
        { basis: { by: "host" } },
      ),
    ).toBe("fired");
    expect(d3.value({ kind: "host" }, "w#count")).toBe(1);

    // Case 4: `give` (secret thing -> player) followed by `reveal` in the same outcome STILL logs `reveal`!
    const d4 = new Draft(library, foldLog([]), 1);
    expect(
      executeTriggerOutcome(
        library.items.get("w#give-then-reveal") as never,
        0,
        d4,
        () => 0.5,
        { basis: { by: "host" } },
      ),
    ).toBe("fired");
    expect(d4.state.revealed).toEqual(["w#secret-map"]);
    expect(buildView(library, d4.state).revealed.map((i) => i.ref)).toEqual([
      "w#secret-map",
    ]);
  });

  it("excludes other packages' secret characters from [*] while including public and own characters", () => {
    const libSecretOnly = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "trust", { kind: "number" }, 1, { each: "character" }),
          makeThing("w", "coin"),
          makeTrigger("w", "reward", {
            when: { state: "w#trust[*]", test: { is: 1 } },
            do: [
              {
                kind: "give",
                thing: "w#coin",
                from: NONE,
                to: PLAYER,
                count: 1,
              },
            ],
          }),
        ],
      },
      {
        id: "ext",
        items: [makeChar("ext", "spy", { secret: true })],
      },
    ]);
    const d1 = new Draft(libSecretOnly, foldLog([]), 1);
    runConditionTriggers(d1, () => 0.5);
    expect(
      thingCount(
        libSecretOnly.items.get("w#coin") as ThingItem,
        PLAYER,
        d1.state,
      ),
    ).toBe(0);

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
          makeTrigger("p", "grant", {
            when: { state: "p#mark[*]", test: { is: 1 } },
            do: [
              {
                kind: "give",
                thing: "p#token",
                from: NONE,
                to: PLAYER,
                count: 1,
              },
            ],
          }),
        ],
      },
    ]);
    const d2 = new Draft(libPlugin, foldLog([]), 1);
    runConditionTriggers(d2, () => 0.5);
    expect(
      thingCount(libPlugin.items.get("p#token") as ThingItem, PLAYER, d2.state),
    ).toBe(0);

    d2.push({
      type: "create",
      by: { kind: "host" },
      item: makeChar("session", "guest"),
    });
    runConditionTriggers(d2, () => 0.5);
    expect(
      thingCount(libPlugin.items.get("p#token") as ThingItem, PLAYER, d2.state),
    ).toBe(1);
  });
});
