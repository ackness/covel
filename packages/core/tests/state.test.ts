import { describe, expect, it } from "vitest";
import { resolvePlayableCharacter } from "../src/opening.js";
import {
  copyItem,
  Draft,
  errorMessage,
  foldLog,
  libraryInPlay,
  placeOf,
  thingCount,
} from "../src/state/index.js";
import { memoryStore, scriptedModel } from "../src/testing.js";
import {
  NONE,
  PLAYER,
  StaleGameError,
  type Actor,
  type ChangeRequest,
  type GuardedChange,
  type Json,
  type LogEntry,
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
} from "./helpers.js";

function makeFixtureLibrary() {
  const healthSpec = {
    kind: "record" as const,
    fields: {
      hp: {
        spec: { kind: "number" as const, min: 0, max: 10 },
        optional: false,
      },
      wounds: { spec: { kind: "list" as const }, optional: false },
    },
  };

  return buildTestLibrary([
    {
      id: "world",
      name: "Mist Harbor",
      start: "arrival",
      items: [
        makeNote("world", "arrival", { text: "Fog covers the pier." }),
        makeChar("world", "mara", { name: "Mara Vance", playable: false }),
        makeChar("world", "hero", { name: "Hero", playable: true }),
        makeChar("world", "spy", { name: "Shadow Spy", secret: true }),
        makeState(
          "world",
          "lamp-oil",
          { kind: "number", min: 0, max: 100 },
          3,
          {
            name: "灯油",
          },
        ),
        makeState("world", "trust", { kind: "number", min: -5, max: 5 }, 0, {
          name: "Trust",
          each: "character",
        }),
        makeState(
          "world",
          "secret-plot",
          { kind: "number", min: 0, max: 10 },
          1,
          {
            name: "Secret Plot",
            secret: true,
          },
        ),
        makeState("world", "dup", { kind: "number" }, 0),
      ],
    },
    {
      id: "rules",
      needs: ["world"],
      items: [
        makeState(
          "rules",
          "health",
          healthSpec,
          { hp: 10, wounds: [] },
          { each: "character", byOwner: true },
        ),
        makeState("rules", "guarded", { kind: "number", min: 0, max: 10 }, 5),
        makeState("rules", "throwing", { kind: "number", min: 0, max: 10 }, 5),
        makeRuntime("rules", "strike", { writes: ["health"] }),
        makeRuntime("rules", "heal", { writes: ["health"] }),
        makeRuntime("rules", "tick", { at: "after", writes: ["health"] }),
        makeRuntime("rules", "chk-health", {
          at: "check",
          on: "health",
          fn: "checkHealth",
        }),
        makeRuntime("rules", "chk-guarded", {
          at: "check",
          on: "guarded",
          fn: "checkGuarded",
        }),
        makeRuntime("rules", "chk-throwing", {
          at: "check",
          on: "throwing",
          fn: "checkThrowing",
        }),
      ],
      code: {
        strike: () => null,
        heal: () => null,
        tick: () => undefined,
        checkGuarded(change: GuardedChange) {
          if ((change.after as number) < 2) {
            return "guarded cannot drop below 2";
          }
          return undefined;
        },
        checkThrowing() {
          throw new Error("boom in check");
        },
        checkHealth(change: GuardedChange) {
          // Mutate handed copy to verify isolation.
          if (typeof change.after === "object" && change.after !== null) {
            (change.after as Record<string, unknown>).hp = -999;
          }
          return undefined;
        },
      },
    },
    {
      id: "other",
      items: [
        makeState("other", "dup", { kind: "number" }, 0),
        makeChar("other", "twin", { name: "Twin" }),
        makeChar("other", "twin-b", { name: "Twin" }),
        makeRuntime("other", "strike"),
        makeRuntime("other", "act", { writes: ["dup"] }),
      ],
      code: { strike: () => null, act: () => null },
    },
  ]);
}

describe("foldLog", () => {
  it("folds values, created items, tells from last turn, summaries and unkept turns", () => {
    const entries: LogEntry[] = [
      {
        seq: 1,
        turn: 1,
        event: {
          type: "change",
          by: { kind: "host" },
          change: {
            state: "world#lamp-oil",
            path: [],
            before: 40,
            after: 35,
            why: "burned an hour",
          },
        },
      },
      {
        seq: 2,
        turn: 1,
        event: {
          type: "tell",
          from: "world#t1",
          text: "Old tell from turn 1",
        },
      },
      {
        seq: 3,
        turn: 1,
        event: {
          type: "story",
          actions: [{ character: "world#hero", text: "Look around" }],
          text: "Turn 1 story.",
          choices: ["Go in"],
        },
      },
      {
        seq: 4,
        turn: 1,
        event: { type: "kept", turn: 1, summary: "Turn 1 happened." },
      },
      { seq: 5, turn: 1, event: { type: "settled" } },
      {
        seq: 6,
        turn: 2,
        event: { type: "plan", text: "Second plan" },
      },
      {
        seq: 7,
        turn: 2,
        event: {
          type: "tell",
          from: "world#t2",
          text: "Must happen in turn 3",
        },
      },
      {
        seq: 8,
        turn: 2,
        event: {
          type: "story",
          actions: [
            { character: "world#hero", text: "Wait" },
            { character: "world#ally", text: "Watch" },
          ],
          text: "Turn 2 story.",
          choices: [],
        },
      },
      {
        seq: 9,
        turn: 2,
        event: {
          type: "tell",
          from: "world#t3",
          text: "Must happen in turn 3",
        },
      },
      {
        seq: 10,
        turn: 2,
        event: {
          type: "reveal",
          by: { kind: "trigger", ref: "world#t3" },
          item: "world#truth",
        },
      },
      {
        seq: 11,
        turn: 2,
        event: {
          type: "end",
          by: { kind: "trigger", ref: "world#t3" },
          text: "Safe harbor.",
        },
      },
    ];

    const state = foldLog(entries);
    expect(state.turn).toBe(2);
    expect(state.seq).toBe(11);
    expect(state.values.get("world#lamp-oil")).toBe(35);
    expect(state.plan).toBe("Second plan");
    expect(state.pendingForHost).toEqual([
      { type: "tell", from: "world#t3", text: "Must happen in turn 3" },
      {
        type: "reveal",
        by: { kind: "trigger", ref: "world#t3" },
        item: "world#truth",
      },
      {
        type: "end",
        by: { kind: "trigger", ref: "world#t3" },
        text: "Safe harbor.",
      },
    ]);
    expect(state.revealed).toEqual(["world#truth"]);
    expect(state.ending).toEqual({ turn: 2, text: "Safe harbor." });
    expect(state.stories.map((s) => s.turn)).toEqual([1, 2]);
    expect(state.players).toEqual(["world#hero", "world#ally"]);
    expect(state.summaries.get(1)).toBe("Turn 1 happened.");
    expect(state.unkeptTurns).toEqual([2]);
    expect(state.unsettledTurn).toBe(2);
  });
});

describe("Draft", () => {
  it("resolves lenient agent names, clamps additions and reports the clamp note", () => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));

    // Display name (no spaces) and clamped add
    const clamped = draft.change(
      { kind: "host" },
      { state: "灯油", add: -5, why: "burned out" },
    );
    expect(clamped).toMatchObject({
      note: "stopped at the limit 0",
      change: { state: "world#lamp-oil", before: 3, after: 0 },
    });
    expect(draft.value({ kind: "host" }, "world#lamp-oil")).toBe(0);

    // Lenient character display name inside brackets
    const byName = draft.change(
      { kind: "host" },
      { state: "Trust[Mara Vance]", add: 2, why: "kept a promise" },
    );
    expect(byName).toMatchObject({
      change: { state: "world#trust", key: "world#mara", before: 0, after: 2 },
    });
    expect(draft.value({ kind: "host" }, "world#trust[world#mara]")).toBe(2);
    // Visibility applies to reads too: keeper cannot see secret states.
    expect(draft.value({ kind: "host" }, "world#secret-plot")).toBe(1);
    expect(
      draft.value({ kind: "keeper" }, "world#secret-plot"),
    ).toBeUndefined();
  });

  it("allows byOwner changes only from owning package runtimes (with writes) and triggers", () => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));

    const req: ChangeRequest = {
      state: "rules#health[world#mara].hp",
      add: -3,
      why: "fell",
    };

    expect(typeof draft.change({ kind: "host" }, req)).toBe("string");
    expect(typeof draft.change({ kind: "keeper" }, req)).toBe("string");
    expect(
      typeof draft.change({ kind: "runtime", ref: "other#strike" }, req),
    ).toBe("string");
    expect(
      typeof draft.change({ kind: "trigger", ref: "other#trap" }, req),
    ).toBe("string");

    // Owning package call runtime, trigger, and after runtime all succeed.
    expect(
      typeof draft.change({ kind: "runtime", ref: "rules#strike" }, req),
    ).toBe("object");
    expect(
      typeof draft.change({ kind: "trigger", ref: "rules#trap" }, req),
    ).toBe("object");
    expect(
      typeof draft.change({ kind: "runtime", ref: "rules#tick" }, req),
    ).toBe("object");
    expect(draft.value({ kind: "host" }, "rules#health[world#mara].hp")).toBe(
      1,
    );
  });

  it("enforces package-scoped bare names with no cross-package fallback", () => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));

    // Package "other" has no "lamp-oil"; bare name must NOT fall back to "world#lamp-oil".
    const res = draft.change(
      { kind: "runtime", ref: "other#act" },
      { state: "lamp-oil", set: 1, why: "cross" },
    );
    expect(res).toContain("unknown state");
  });

  it("protects stored state from external mutation and throwing checks", () => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));

    const external = { hp: 8, wounds: ["cut"] };
    const ok = draft.change(
      { kind: "runtime", ref: "rules#heal" },
      { state: "rules#health[world#mara]", set: external, why: "patched up" },
    );
    expect(typeof ok).toBe("object");
    external.hp = -50;
    external.wounds.push("mutated");
    // Neither external mutation nor check's mutation altered the stored value.
    expect(draft.value({ kind: "host" }, "rules#health[world#mara]")).toEqual({
      hp: 8,
      wounds: ["cut"],
    });

    const thrown = draft.change(
      { kind: "host" },
      { state: "rules#throwing", set: 1, why: "test" },
    );
    expect(thrown).toBe('check for "rules#throwing" failed');
    expect(draft.problems[0]?.message).toContain("boom in check");
    expect(draft.value({ kind: "host" }, "rules#throwing")).toBe(5);
  });

  it("copies items however deeply their data is nested", () => {
    let nested: Json = "end";
    for (let i = 0; i < 40; i++) nested = [nested];
    const item = makeChar("w", "c", { data: { nested, role: "keeper" } });
    const copy = copyItem(item);
    expect(copy).toEqual(item);
    (copy.data as Record<string, Json>).role = "changed";
    expect(item.data.role).toBe("keeper");
  });

  it("omits why from checks and omits key when the character is hidden from the check's package", () => {
    const seen: GuardedChange[] = [];
    const library = buildTestLibrary([
      {
        id: "world",
        start: "s",
        items: [
          makeNote("world", "s"),
          makeChar("world", "mara", { name: "Mara" }),
          makeChar("world", "spy", { name: "Shadow Spy", secret: true }),
        ],
      },
      {
        id: "other",
        items: [
          makeState("other", "mood", { kind: "number" }, 0, {
            each: "character",
          }),
          makeRuntime("other", "chk-mood", {
            at: "check",
            on: "mood",
            fn: "checkMood",
          }),
        ],
        code: {
          checkMood(change: GuardedChange) {
            seen.push(change);
            if ((change.after as number) > 50) return "too extreme";
            return undefined;
          },
        },
      },
    ]);
    const draft = new Draft(library, foldLog([]));

    // Host updates mood on hidden character -> check still runs & decides, with no key and no why,
    // and refusal reason is redacted to a generic message because the character is secret.
    expect(
      draft.change(
        { kind: "host" },
        { state: "other#mood[world#spy]", set: 99, why: "SECRET_WHY" },
      ),
    ).toBe("change was refused");
    expect(
      typeof draft.change(
        { kind: "host" },
        { state: "other#mood[world#spy]", set: 42, why: "SECRET_WHY" },
      ),
    ).toBe("object");
    // Host updates mood on public character -> check sees key, still no why, and public refusal stays verbatim.
    expect(
      draft.change(
        { kind: "host" },
        { state: "other#mood[world#mara]", set: 99, why: "public why" },
      ),
    ).toBe("too extreme");
    expect(
      typeof draft.change(
        { kind: "host" },
        { state: "other#mood[world#mara]", set: 7, why: "public why" },
      ),
    ).toBe("object");

    expect(seen).toHaveLength(4);
    expect("why" in seen[0]!).toBe(false);
    expect("key" in seen[0]!).toBe(false);
    expect("key" in seen[1]!).toBe(false);
    expect(seen[2]!.key).toBe("world#mara");
    expect("why" in seen[2]!).toBe(false);
    expect(seen[3]!.key).toBe("world#mara");
    expect("why" in seen[3]!).toBe(false);
  });

  it.each<[string, () => unknown]>([
    ["empty string", () => ""],
    ["whitespace string", () => "   "],
    ["boolean false", () => false],
    ["plain object", () => ({ ok: false })],
    ["resolved promise", () => Promise.resolve("deny")],
    ["rejected promise", () => Promise.reject(new Error("async check boom"))],
  ])(
    "refuses non-undefined invalid check return with error (%s)",
    async (_, ret) => {
      const library = buildTestLibrary([
        { id: "w", start: "s", items: [makeNote("w", "s")] },
        {
          id: "p",
          items: [
            makeState("p", "x", { kind: "number" }, 1),
            makeRuntime("p", "chk-x", { at: "check", on: "x", fn: "checkX" }),
          ],
          code: {
            checkX: () => ret(),
          },
        },
      ]);
      const draft = new Draft(library, foldLog([]));
      const res = draft.change(
        { kind: "host" },
        { state: "p#x", set: 2, why: "try" },
      );
      expect(typeof res).toBe("string");
      expect(draft.value({ kind: "host" }, "p#x")).toBe(1);
      expect(draft.problems.some((p) => p.level === "error")).toBe(true);
      // Let microtasks flush so any uncaught rejected promise would surface here.
      await Promise.resolve();
    },
  );

  it.each<[string, Actor, unknown, string]>([
    [
      "dual operation with bad add type",
      { kind: "host" },
      { state: "lamp-oil", set: 7, add: "3", why: "both" },
      "exactly one of set, add, push, remove",
    ],
    [
      "string add operand",
      { kind: "host" },
      { state: "lamp-oil", add: "3", why: "bad" },
      "add needs a number",
    ],
    [
      "non-plain why object from package code",
      { kind: "runtime", ref: "other#act" },
      {
        state: "dup",
        set: 1,
        why: {
          trim() {
            return this;
          },
        },
      },
      "other than plain data",
    ],
  ])("validates raw change request (%s)", (_, by, raw, expected) => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));
    const res = draft.change(by, raw);
    expect(typeof res).toBe("string");
    expect(res).toContain(expected);
  });

  it("formats hostile thrown values in errorMessage without throwing", () => {
    expect(errorMessage(Object.create(null))).toBe("unknown error");
    expect(
      errorMessage({
        toString() {
          throw new Error("no");
        },
      }),
    ).toBe("unknown error");
  });

  it.each<[string, Actor, ChangeRequest, string]>([
    [
      "invalid ref syntax",
      { kind: "host" },
      { state: "bad[ref", set: 1, why: "x" },
      "invalid state reference",
    ],
    [
      "unknown state",
      { kind: "host" },
      { state: "nonexistent", set: 1, why: "x" },
      "unknown state",
    ],
    [
      "ambiguous state",
      { kind: "host" },
      { state: "dup", set: 1, why: "x" },
      'state "dup" is ambiguous',
    ],
    [
      "target is not a state",
      { kind: "host" },
      { state: "world#arrival", set: 1, why: "x" },
      "not a state",
    ],
    [
      "missing character bracket on each state",
      { kind: "host" },
      { state: "trust", set: 1, why: "x" },
      "is per character",
    ],
    [
      "wildcard bracket on each state",
      { kind: "host" },
      { state: "trust[*]", set: 1, why: "x" },
      'not "*"',
    ],
    [
      "unexpected bracket on global state",
      { kind: "host" },
      { state: "lamp-oil[mara]", set: 1, why: "x" },
      "is not per character",
    ],
    [
      "unknown character in bracket",
      { kind: "host" },
      { state: "trust[nobody]", set: 1, why: "x" },
      "unknown character",
    ],
    [
      "ambiguous character name in bracket",
      { kind: "host" },
      { state: "trust[Twin]", set: 1, why: "x" },
      'character "Twin" is ambiguous',
    ],
    [
      "non-character in bracket",
      { kind: "host" },
      { state: "trust[world#arrival]", set: 1, why: "x" },
      "not a character",
    ],
    [
      "byOwner refused for host",
      { kind: "host" },
      { state: "rules#health[mara].hp", set: 5, why: "x" },
      "only be changed by code or triggers",
    ],
    [
      "empty why",
      { kind: "host" },
      { state: "lamp-oil", set: 5, why: "   " },
      "must say why",
    ],
    [
      "values.ts limit refusal",
      { kind: "host" },
      { state: "lamp-oil", set: 999, why: "too high" },
      "at most 100",
    ],
    [
      "non-json value refused",
      { kind: "host" },
      { state: "lamp-oil", set: Number.POSITIVE_INFINITY, why: "bad num" },
      "not a number",
    ],
    [
      "guard refusal",
      { kind: "host" },
      { state: "rules#guarded", set: 1, why: "too low" },
      "guarded cannot drop below 2",
    ],
    [
      "keeper cannot see secret state (same as unknown, no candidates)",
      { kind: "keeper" },
      { state: "world#secret-plot", set: 2, why: "guess" },
      'unknown state "world#secret-plot"',
    ],
    [
      "keeper cannot see byOwner state (same as unknown)",
      { kind: "keeper" },
      { state: "rules#health[world#mara].hp", set: 2, why: "guess" },
      'unknown state "rules#health"',
    ],
    [
      "keeper cannot see secret character (same as unknown)",
      { kind: "keeper" },
      { state: "world#trust[world#spy]", set: 2, why: "guess" },
      'unknown character "world#spy"',
    ],
    [
      "other package runtime cannot write foreign state (same for secret or missing)",
      { kind: "runtime", ref: "other#act" },
      { state: "world#secret-plot", set: 2, why: "snoop" },
      "another package",
    ],
  ])("refuses %s", (_, by, req, expected) => {
    const library = makeFixtureLibrary();
    const draft = new Draft(library, foldLog([]));
    const res = draft.change(by, req);
    expect(typeof res).toBe("string");
    expect(res).toContain(expected);
  });
});

describe("memoryStore", () => {
  it("enforces monotonic revisions across append and truncate", async () => {
    const store = memoryStore();
    const { revision: r0 } = await store.read("g1");
    const entry1: LogEntry = {
      seq: 1,
      turn: 1,
      event: { type: "plan", text: "a" },
    };
    const r1 = await store.append("g1", r0, [entry1]);

    // Stale append using old revision fails atomically.
    await expect(store.append("g1", r0, [entry1])).rejects.toBeInstanceOf(
      StaleGameError,
    );

    // Truncating back to 0 issues a brand-new revision (never reusing r0).
    const r2 = await store.truncate("g1", r1, 0);
    expect(r2).not.toBe(r0);
    await expect(store.append("g1", r0, [entry1])).rejects.toBeInstanceOf(
      StaleGameError,
    );
    await expect(store.truncate("g1", r1, 0)).rejects.toBeInstanceOf(
      StaleGameError,
    );

    const r3 = await store.append("g1", r2, [entry1]);
    const final = await store.read("g1");
    expect(final.revision).toBe(r3);
    expect(final.entries).toEqual([entry1]);

    // Mutating returned entries or input entries does not corrupt stored log.
    (entry1.event as { text: string }).text = "mutated-input";
    (final.entries[0]!.event as { text: string }).text = "mutated-output";
    const reread = await store.read("g1");
    expect(reread.revision).toBe(r3);
    expect(reread.entries[0]!.event).toEqual({ type: "plan", text: "a" });
  });

  it("reports live remaining counts on scriptedModel", async () => {
    const model = scriptedModel(["first", "second"]);
    const signal = new AbortController().signal;
    expect(model.remaining).toBe(2);
    await model({ messages: [], tools: [], toolChoice: "none", signal });
    expect(model.remaining).toBe(1);
    await model({ messages: [], tools: [], toolChoice: "none", signal });
    expect(model.remaining).toBe(0);
    model.assertDone();
  });
});

describe("things ledger, Draft.give, Draft.move, and libraryInPlay", () => {
  function makeInventoryLib(startAsPlace = false) {
    return buildTestLibrary([
      {
        id: "w",
        start: startAsPlace ? "pier" : "intro",
        items: [
          makeNote("w", "intro", { text: "Opening text." }),
          makePlace("w", "pier", { name: "Pier" }),
          makePlace("w", "tower", { name: "Tower" }),
          makePlace("w", "vault", { name: "Vault", secret: true }),
          makeChar("w", "mara", { name: "Mara", playable: true, at: "tower" }),
          makeChar("w", "lin", { name: "Lin", at: "pier" }),
          makeThing("w", "coin", {
            name: "Coin",
            stock: { player: 1, "w#mara": 2, "w#lin": 1 },
          }),
          makeThing("w", "key", {
            name: "Key",
            stock: { "w#mara": 1 },
            byOwner: true,
          }),
          makeThing("w", "letter", {
            name: "Secret Letter",
            secret: true,
            stock: { "w#lin": 1 },
          }),
        ],
      },
      {
        id: "ext",
        needs: ["w"],
      },
    ]);
  }

  it("checks net balances across a multi-transfer give and leaves everything untouched on shortage", () => {
    const lib = makeInventoryLib();
    const draft = new Draft(lib, foldLog([]));
    const coin = lib.items.get("w#coin") as ThingItem;

    // Player starts with 1 coin, gives 2 to Lin while receiving 1 from Mara -> net 0 for player, valid!
    const ok = draft.give(
      { kind: "host" },
      {
        gives: [
          { thing: "coin", from: "player", to: "lin", count: 2 },
          { thing: "coin", from: "mara", to: "player", count: 1 },
        ],
        why: "passed coin through",
      },
    );
    expect(typeof ok).toBe("object");
    expect(thingCount(coin, PLAYER, draft.state)).toBe(0);
    expect(thingCount(coin, "w#mara", draft.state)).toBe(1);
    expect(thingCount(coin, "w#lin", draft.state)).toBe(3);

    // Shortage: Lin has 3, tries to give 5 while Mara gives 1 -> Lin short 2; whole batch refused!
    const bad = draft.give(
      { kind: "host" },
      {
        gives: [
          { thing: "coin", from: "mara", to: "player", count: 1 },
          { thing: "coin", from: "lin", to: "player", count: 5 },
        ],
        why: "too many",
      },
    );
    expect(typeof bad).toBe("string");
    expect(bad).toContain("Lin (w#lin) is short 2 of Coin (w#coin)");
    expect(thingCount(coin, PLAYER, draft.state)).toBe(0);
    expect(thingCount(coin, "w#mara", draft.state)).toBe(1);
    expect(thingCount(coin, "w#lin", draft.state)).toBe(3);
  });

  it("takes a name that several kinds of items share for the kind it needs", () => {
    const lib = buildTestLibrary([
      {
        id: "w",
        start: "intro",
        items: [
          makeNote("w", "intro", {}),
          makeNote("w", "sell-rope", { name: "Rope" }),
          // Written without an ID, so its ID is the name.
          makeNote("w", "Rope", { name: "Rope" }),
          makeThing("w", "rope-coil", { name: "Rope", stock: { "w#lin": 2 } }),
          makeNote("w", "about-lin", { name: "Lin" }),
          makeChar("w", "lin", { name: "Lin", at: "pier", playable: true }),
          makeNote("w", "about-pier", { name: "Old Pier" }),
          makePlace("w", "pier", { name: "Old Pier" }),
          makeThing("w", "seal-a", { name: "Seal", stock: { player: 1 } }),
          makeThing("w", "seal-b", { name: "Seal", stock: { player: 1 } }),
        ],
      },
    ]);
    const rope = lib.items.get("w#rope-coil") as ThingItem;
    for (const kind of ["host", "keeper"] as const) {
      const draft = new Draft(lib, foldLog([]));
      const hand = (thing: string, to: string) =>
        draft.give(
          { kind },
          { gives: [{ thing, from: "Lin", to }], why: "handed over" },
        );
      expect(typeof hand("Rope", "Old Pier")).toBe("object");
      expect(thingCount(rope, "w#pier", draft.state)).toBe(1);
      expect(typeof draft.move({ kind }, { who: "Lin", to: "Old Pier" })).toBe(
        "object",
      );
      // Two things of one name stay ambiguous.
      expect(hand("Seal", "Old Pier")).toContain('thing "Seal" is ambiguous');
    }
    expect(resolvePlayableCharacter("Lin", lib).ref).toBe("w#lin");
    expect(lib.resolve("Lin")).toMatchObject({ reason: "ambiguous" });
    // Nothing that fits: say what the name is instead.
    expect(
      new Draft(lib, foldLog([])).give(
        { kind: "host" },
        { gives: [{ thing: "intro", from: "Lin", to: "player" }], why: "x" },
      ),
    ).toBe('"intro" is a note, not a thing');
  });

  it("enforces actor permissions for locked things and none endpoints", () => {
    const lib = makeInventoryLib();
    const draft = new Draft(lib, foldLog([]));

    // Locked thing refused for host, keeper, and triggers outside `needs`; allowed for owning and `needs` extension triggers.
    const req = {
      gives: [{ thing: "w#key", from: "w#mara", to: "player", count: 1 }],
      why: "handover",
    };
    expect(draft.give({ kind: "host" }, req)).toContain("locked");
    expect(draft.give({ kind: "keeper" }, req)).toContain(
      'unknown thing "w#key"',
    );
    expect(draft.give({ kind: "trigger", ref: "other#t" }, req)).toContain(
      "locked",
    );
    expect(typeof draft.give({ kind: "trigger", ref: "w#t" }, req)).toBe(
      "object",
    );
    const draft2 = new Draft(lib, foldLog([]));
    expect(typeof draft2.give({ kind: "trigger", ref: "ext#t" }, req)).toBe(
      "object",
    );

    // Host cannot use from: none (told to use create); keeper cannot either; trigger can!
    const fromNone = {
      gives: [{ thing: "w#coin", from: NONE, to: PLAYER, count: 2 }],
      why: "spawn",
    };
    expect(draft.give({ kind: "host" }, fromNone)).toContain("create");
    expect(draft.give({ kind: "keeper" }, fromNone)).toContain('from "none"');
    expect(typeof draft.give({ kind: "trigger", ref: "w#t" }, fromNone)).toBe(
      "object",
    );

    // Host and keeper can both use to: none (consume).
    expect(
      typeof draft.give(
        { kind: "host" },
        {
          gives: [{ thing: "coin", from: "player", to: NONE, count: 1 }],
          why: "spent",
        },
      ),
    ).toBe("object");
    expect(
      typeof draft.give(
        { kind: "keeper" },
        {
          gives: [{ thing: "coin", from: "player", to: NONE, count: 1 }],
          why: "lost",
        },
      ),
    ).toBe("object");
  });

  it("folds played character into PLAYER, tracks place precedence, and avoids redundant libraryInPlay rebuilds", () => {
    const libNoteStart = makeInventoryLib(false);
    const baseState = foldLog([]);
    // No created items or revealed secrets -> exact same Library reference returned.
    expect(libraryInPlay(libNoteStart, baseState)).toBe(libNoteStart);

    const draft = new Draft(libNoteStart, baseState);
    expect(draft.library).toBe(libNoteStart);
    expect(placeOf(PLAYER, draft.library, draft.state)).toBeUndefined();

    // Choosing Mara folds Mara's opening stock (2) with player's (1) -> 3, and uses Mara's at (tower).
    draft.push({ type: "player", character: "w#mara" });
    // No secret thing was revealed, so library was NOT rebuilt.
    expect(draft.library).toBe(libNoteStart);
    const coin = draft.library.items.get("w#coin") as ThingItem;
    expect(thingCount(coin, PLAYER, draft.state)).toBe(3);
    expect(thingCount(coin, "w#mara", draft.state)).toBe(3);
    expect(placeOf(PLAYER, draft.library, draft.state)).toBe("w#tower");

    // Moving Mara normalizes who to PLAYER and overrides character.at; moving to none sets unknown.
    expect(draft.move({ kind: "host" }, { who: "Mara", to: "Pier" })).toEqual({
      who: PLAYER,
      to: "w#pier",
    });
    expect(placeOf(PLAYER, draft.library, draft.state)).toBe("w#pier");
    expect(draft.move({ kind: "host" }, { who: "player", to: NONE })).toEqual({
      who: PLAYER,
      to: NONE,
    });
    expect(placeOf(PLAYER, draft.library, draft.state)).toBeUndefined();

    // When start IS a place, it beats played character's `at` until a move occurs.
    const libPlaceStart = makeInventoryLib(true);
    const d2 = new Draft(libPlaceStart, foldLog([]));
    d2.push({ type: "player", character: "w#mara" });
    expect(placeOf(PLAYER, d2.library, d2.state)).toBe("w#pier");

    // Giving a public thing does NOT rebuild draft.library; giving a secret thing DOES flip secret -> false!
    const beforePublicGive = draft.library;
    draft.give(
      { kind: "host" },
      {
        gives: [{ thing: "coin", from: "player", to: "lin", count: 1 }],
        why: "paid",
      },
    );
    expect(draft.library).toBe(beforePublicGive);
    expect(draft.library.items.get("w#letter")?.secret).toBe(true);

    draft.give(
      { kind: "host" },
      {
        gives: [{ thing: "letter", from: "lin", to: "player", count: 1 }],
        why: "found",
      },
    );
    expect(draft.library.items.get("w#letter")?.secret).toBe(false);

    // Giving it away keeps it permanently public.
    const afterReveal = draft.library;
    draft.give(
      { kind: "host" },
      {
        gives: [{ thing: "letter", from: "player", to: "lin", count: 1 }],
        why: "returned",
      },
    );
    expect(draft.library).toBe(afterReveal);
    expect(draft.library.items.get("w#letter")?.secret).toBe(false);
  });

  it("rejects counts above 1,000,000,000 and keeps a secret item hidden if given away before the character became player", () => {
    const lib = makeInventoryLib();
    const draft = new Draft(lib, foldLog([]));

    const huge = draft.give(
      { kind: "trigger", ref: "w#t" },
      {
        gives: [
          {
            thing: "w#coin",
            from: "w#mara",
            to: "w#lin",
            count: 1_000_000_001,
          },
        ],
        why: "overflow",
      },
    );
    expect(typeof huge).toBe("string");
    expect(huge).toContain("1000000000");

    // Lin starts with secret `letter` and gives it to Mara BEFORE Lin becomes the player.
    const lib2 = buildTestLibrary([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier"),
          makeChar("w", "lin", { playable: true }),
          makeChar("w", "mara"),
          makeThing("w", "letter", {
            secret: true,
            stock: { "w#lin": 1 },
          }),
        ],
      },
    ]);
    const d2 = new Draft(lib2, foldLog([]));
    d2.give(
      { kind: "host" },
      {
        gives: [{ thing: "letter", from: "lin", to: "mara", count: 1 }],
        why: "passed away before player chose lin",
      },
    );
    d2.push({ type: "player", character: "w#lin" });
    // Lin no longer holds the letter and never touched it as player -> must stay secret!
    expect(d2.library.items.get("w#letter")?.secret).toBe(true);
    expect(d2.viewFor({ kind: "keeper" }).items.has("w#letter")).toBe(false);
  });

  it("records only real transfers of an exchange, so a self-transfer never reveals a secret thing", () => {
    const draft = new Draft(makeInventoryLib(), foldLog([]));
    draft.push({ type: "player", character: "w#mara" });
    const trigger = { kind: "trigger", ref: "w#t" } as const;
    const award = { thing: "coin", from: NONE, to: PLAYER, count: 1 };

    // Mara is the player: the letter goes nowhere, and Lin still has it.
    draft.give(trigger, {
      gives: [{ thing: "letter", from: "mara", to: "player", count: 1 }, award],
      why: "Mara hides the letter",
    });
    // The shared reason goes too, as it can name what is not in the record.
    expect(draft.events.at(-1)).toMatchObject({
      type: "give",
      gives: [{ thing: "w#coin", from: NONE, to: PLAYER, count: 1 }],
      why: "",
    });
    expect(draft.library.items.get("w#letter")?.secret).toBe(true);

    // Passing through the player's hands is real, even with no net change.
    draft.give(trigger, {
      gives: [
        { thing: "letter", from: "lin", to: "player", count: 1 },
        { thing: "letter", from: "player", to: "lin", count: 1 },
        award,
      ],
    });
    expect(draft.library.items.get("w#letter")?.secret).toBe(false);
  });
});
