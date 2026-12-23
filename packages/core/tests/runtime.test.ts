import { describe, expect, it } from "vitest";
import {
  invokeCallRuntime,
  orderAfterRuntimes,
  runAfterRuntimes,
} from "../src/agents/index.js";
import { openGame } from "../src/game.js";
import { executeActionBatch } from "../src/triggers/actions.js";
import { buildLibrary, loadPackage } from "../src/items/index.js";
import { Draft, foldLog, thingCount } from "../src/state/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
} from "../src/testing.js";
import {
  PLAYER,
  type AfterEvent,
  type CheckedGive,
  type GuardedChange,
  type Json,
  type PackageCode,
  type RuntimeContext,
  type ThingItem,
} from "../src/types.js";
import { keep } from "./helpers.js";

const pack = (files: Readonly<Record<string, string>>) =>
  loadPackage(new Map(Object.entries(files)));

const sumWeight = (items: readonly { weight?: Json; count: number }[]) =>
  items.reduce(
    (acc, it) =>
      acc + (typeof it.weight === "number" ? it.weight : 0) * it.count,
    0,
  );

const makeBagPlugin = (
  id: string,
  maxGrams: number,
  opts?: {
    readonly onCall?: (g: CheckedGive) => void;
    readonly onlyHeavier?: boolean;
    readonly allPeople?: boolean;
  },
) => ({
  pkg: pack({
    "package.yaml": [
      "kind: plugin",
      `id: ${id}`,
      `name: ${id}`,
      "language: zh-CN",
      "items:",
      `  - { type: runtime, id: limit, at: check, on: give, function: limit }`,
    ].join("\n"),
    "code/index.js": "",
  }),
  code: {
    limit(g: CheckedGive) {
      opts?.onCall?.(structuredClone(g));
      const before = sumWeight(g.before);
      const after = sumWeight(g.after);
      const applies = opts?.allPeople ? true : g.who === PLAYER;
      if (!applies) return undefined;
      if (opts?.onlyHeavier && after <= before) return undefined;
      return after > maxGrams ? `背带撑不住 ${after} 克` : undefined;
    },
  } as PackageCode,
});

describe("runtime contract section 1: parsing, named exports, unsupported fields, and check exception", () => {
  it("rejects world runtimes, secret/about, wrong-at fields, and Phase 2/3 unsupported fields", () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: intro",
        "items:",
        "  - { type: note, id: intro, text: Hi. }",
        "  - { type: runtime, id: bad-world-rt, description: Nope, function: f }",
      ].join("\n"),
    });
    expect(world.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "bad-world-rt",
        field: "type",
      }),
    );
    expect(world.items.some((i) => i.id === "bad-world-rt")).toBe(false);

    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: s, value: 0 }",
        "  - { type: state, id: thing, value: 0 }",
        "  - { type: type, id: quest, fields: { reward: effect } }",
        "  - { type: runtime, id: abt, description: d, function: f, about: s }",
        "  - { type: runtime, id: no-desc, function: f }",
        "  - { type: runtime, id: no-impl, description: d }",
        "  - { type: runtime, id: both-impl, description: d, function: f, agent: a }",
        "  - { type: runtime, id: def-fn, description: d, function: default }",
        "  - { type: runtime, id: call-on, description: d, function: f, on: s }",
        "  - { type: runtime, id: call-when, description: d, agent: a, when: { s: 0 } }",
        "  - { type: runtime, id: after-in, at: after, function: f, input: { x: number } }",
        "  - { type: runtime, id: player-rt, at: player, function: f }",
        "  - { type: runtime, id: player-asks, at: player, function: f, asks: 1 }",
        "  - { type: runtime, id: player-input, at: player, function: f, input: { x: number } }",
        "  - { type: runtime, id: agent-rt, description: d, agent: Do something. }",
        "  - { type: runtime, id: creates-rt, description: d, function: f, creates: [note, quest] }",
        "  - { type: runtime, id: creates-bad, description: d, function: f, creates: [state] }",
        "  - { type: runtime, id: asks-rt, description: d, function: f, asks: 2 }",
        "  - { type: runtime, id: asks-zero, description: d, function: f, asks: 0 }",
        "  - { type: runtime, id: tools-fn, description: d, function: f, tools: [ok] }",
        "  - { type: runtime, id: output-fn, description: d, function: f, output: { x: text } }",
        "  - { type: runtime, id: writes-thing, description: d, function: f, writes: [thing] }",
        "  - { type: runtime, id: writes-type, description: d, function: f, writes: [quest] }",
        "  - { type: runtime, id: writes-thing-full, description: d, function: f, writes: ['p#thing'] }",
      ].join("\n"),
      "code/index.js": "",
    });
    // On its own: a file with a broken `secret` holds its whole plugin back.
    const secret = pack({
      "package.yaml": [
        "kind: plugin",
        "id: q",
        "items:",
        "  - { type: runtime, id: sec, description: d, function: f, secret: true }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([world, plugin, secret], {
      code: new Map([["p", { f: () => null }]]),
    });
    expect(lib.packages.map((x) => x.id)).toEqual(["w", "p"]);
    const errFor = (item: string) =>
      lib.problems.filter((p) => p.level === "error" && p.item === item);

    expect(errFor("sec")).toContainEqual(
      expect.objectContaining({ field: "secret" }),
    );
    expect(errFor("abt")).toContainEqual(
      expect.objectContaining({ field: "about" }),
    );
    expect(errFor("no-desc")).toContainEqual(
      expect.objectContaining({ field: "description" }),
    );
    expect(errFor("no-impl")).toContainEqual(
      expect.objectContaining({ field: "function" }),
    );
    expect(errFor("both-impl")).toContainEqual(
      expect.objectContaining({ field: "agent" }),
    );
    expect(errFor("def-fn")).toContainEqual(
      expect.objectContaining({ field: "function" }),
    );
    expect(errFor("call-on")[0]?.message).toContain("at: check");
    expect(errFor("call-when")[0]?.message).toBe(
      '"when" is only allowed on "at: after" (not "at: call")',
    );
    expect(errFor("after-in")[0]?.message).toContain("at: call");
    expect(errFor("player-rt")).toEqual([]);
    expect(lib.runtimes.get("p#player-rt")?.at).toBe("player");
    expect(errFor("player-asks")[0]?.message).toContain("at: call");
    expect(errFor("player-input")[0]?.message).toContain("at: call");
    expect(errFor("agent-rt")).toEqual([]);
    expect(lib.runtimes.get("p#agent-rt")?.agent).toBe("Do something.");
    expect(errFor("creates-rt")).toEqual([]);
    expect(lib.runtimes.get("p#creates-rt")?.creates).toEqual({
      kinds: ["note"],
      types: ["p#quest"],
    });
    expect(errFor("creates-bad")[0]?.field).toBe("creates");
    expect(errFor("asks-rt")).toEqual([]);
    expect(lib.runtimes.get("p#asks-rt")?.asks).toBe(2);
    expect(errFor("asks-zero")[0]?.field).toBe("asks");
    expect(errFor("tools-fn")[0]?.message).toContain("agent");
    expect(errFor("output-fn")[0]?.message).toContain("agent");
    expect(errFor("writes-thing")).toEqual([]);
    expect(lib.runtimes.get("p#writes-thing")?.writes).toEqual({
      states: [],
      thing: true,
      types: [],
    });
    expect(errFor("writes-type")).toEqual([]);
    expect(lib.runtimes.get("p#writes-type")?.writes).toEqual({
      states: [],
      thing: false,
      types: ["p#quest"],
    });
    // Full ref `p#thing` resolves to the state named `thing` rather than the kind `thing`.
    expect(errFor("writes-thing-full")).toEqual([]);
    expect(lib.runtimes.has("p#writes-thing-full")).toBe(true);
    expect(lib.runtimes.get("p#writes-thing-full")?.writes).toEqual({
      states: ["p#thing"],
      thing: false,
      types: [],
    });
  });

  it("checks after conditions in the same scope as triggers and drops only broken runtimes", () => {
    const dep = pack({
      "package.yaml": `kind: plugin
id: dep
items:
  - { type: state, id: ready, value: true }
  - { type: state, id: hidden, value: true, secret: true }`,
    });
    const plugin = pack({
      "package.yaml": `kind: plugin
id: p
needs: [dep]
items:
  - { type: state, id: locked, by: owner, value: false }
  - { type: state, id: opened, by: owner, value: false }
  - { type: runtime, id: opener, at: after, agent: A, when: { turn: 3 }, writes: [opened] }
  - { type: runtime, id: next, at: after, agent: A, when: { opened: true } }
  - { type: runtime, id: valid, at: after, agent: A, when: { "dep#ready": true } }
  - { type: runtime, id: stuck, at: after, agent: A, when: { locked: true }, writes: [locked] }
  - { type: runtime, id: missing, at: after, agent: A, when: { missing: true } }
  - { type: runtime, id: hidden, at: after, agent: A, when: { "dep#hidden": true } }
  - { type: runtime, id: outside, at: after, agent: A, when: { "other#s": true } }
  - { type: runtime, id: bad, at: after, agent: A, when: {} }`,
    });
    const lib = buildLibrary([dep, plugin], { code: "unchecked" });
    expect([...lib.runtimes.keys()]).toEqual([
      "p#opener",
      "p#next",
      "p#valid",
      "p#stuck",
    ]);
    // Its own `writes` cannot open the condition it waits for.
    expect(
      lib.problems.filter((p) => p.level === "notice").map((p) => p.item),
    ).toEqual(["stuck"]);
    expect(lib.runtimes.get("p#valid")?.when).toEqual({
      state: "dep#ready",
      test: { is: true },
    });
    expect(lib.problems.map((p) => [p.level, p.field, p.message])).toEqual(
      expect.arrayContaining([
        ["error", "when", "condition object cannot be empty"],
        ["error", "when.missing", 'unknown state "missing"'],
        ["error", "when.dep#hidden", 'unknown state "dep#hidden"'],
        ["error", "when.other#s", expect.stringContaining('is not in "needs"')],
        ["notice", "when", expect.stringContaining('"when" can never hold')],
      ]),
    );
  });

  it("rejects default exports and drops only broken call/after runtimes, while any broken check disables the whole plugin and its dependents", () => {
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });

    // Case 1: default export is rejected; missing/non-fn call/after drop only themselves; extra export gives notice.
    const partial = pack({
      "package.yaml": [
        "kind: plugin",
        "id: partial",
        "items:",
        "  - { type: runtime, id: ok-call, description: ok, function: good }",
        "  - { type: runtime, id: missing-call, description: bad, function: nope }",
        "  - { type: runtime, id: not-fn, at: after, function: numVal }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib1 = buildLibrary([world, partial], {
      code: new Map<string, PackageCode>([
        [
          "partial",
          {
            default: {
              abilities: { old: { description: "old", run: () => 1 } },
            },
            good: () => 1,
            numVal: 42,
            extraFn: () => 2,
          },
        ],
      ]),
    });
    expect(lib1.packages.map((p) => p.id)).toEqual(["w", "partial"]);
    expect(lib1.runtimes.has("partial#ok-call")).toBe(true);
    expect(lib1.runtimes.has("partial#missing-call")).toBe(false);
    expect(lib1.runtimes.has("partial#not-fn")).toBe(false);
    expect(lib1.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "code/index.js",
        field: "default",
      }),
    );
    expect(lib1.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "code/index.js",
        field: "extraFn",
      }),
    );

    // Case 2: broken `at: check` (missing on, unknown on, missing export on state or give, disallowed read) disables whole plugin + dependent.
    const dep = pack({
      "package.yaml": [
        "kind: plugin",
        "id: dep",
        "needs: [guarded]",
        "items:",
        "  - { type: note, id: n, text: Needs guarded. }",
      ].join("\n"),
    });
    const badCheckCases: {
      readonly label: string;
      readonly yaml: string;
      readonly code?: PackageCode;
    }[] = [
      {
        label: "on: give missing export",
        yaml: "  - { type: runtime, id: c, at: check, on: give, function: missingGiveChk }",
        code: { other: () => undefined },
      },
      {
        label: "missing on",
        yaml: "  - { type: runtime, id: c, at: check, function: chk }",
        code: { chk: () => undefined },
      },
      {
        label: "check with read",
        yaml: "  - { type: runtime, id: c, at: check, on: x, function: chk, read: [thing] }",
        code: { chk: () => undefined },
      },
      {
        label: "unknown state in on",
        yaml: "  - { type: runtime, id: c, at: check, on: missing, function: chk }",
        code: { chk: () => undefined },
      },
      {
        label: "foreign state in on",
        yaml: "  - { type: runtime, id: c, at: check, on: 'w#s', function: chk }",
        code: { chk: () => undefined },
      },
      {
        label: "missing export",
        yaml: "  - { type: runtime, id: c, at: check, on: x, function: missingChk }",
        code: { other: () => undefined },
      },
      {
        label: "non-function export",
        yaml: "  - { type: runtime, id: c, at: check, on: x, function: chk }",
        code: { chk: "not-a-fn" },
      },
      {
        label: "plugin has no code/",
        yaml: "  - { type: runtime, id: c, at: check, on: x, function: chk }",
      },
    ];

    for (const tc of badCheckCases) {
      const guarded = pack({
        "package.yaml": [
          "kind: plugin",
          "id: guarded",
          "items:",
          "  - { type: state, id: x, value: 0 }",
          "  - { type: runtime, id: ok, description: ok, function: ok }",
          tc.yaml,
        ].join("\n"),
        ...(tc.code ? { "code/index.js": "" } : {}),
      });
      const lib = buildLibrary([world, guarded, dep], {
        code: tc.code
          ? new Map([["guarded", { ok: () => 1, ...tc.code }]])
          : new Map(),
      });
      expect(
        lib.packages.map((p) => p.id),
        `failed check case: ${tc.label}`,
      ).toEqual(["w"]);
      expect(lib.items.has("dep#n")).toBe(false);
      expect(lib.runtimes.size).toBe(0);
    }
  });
});

describe("runtime contract section 2: read/writes enforcement, YAML-shaped items, and immediate chaining", () => {
  it("throws naming the missing field on undeclared access, hides secrets cleanly, and returns YAML-shaped live items", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: place, id: vault, name: Secret Vault, secret: true }",
        "  - { type: character, id: mara, name: Mara, at: pier, mood: calm, ref: fake-ref }",
        "  - { type: character, id: spy, name: Spy, at: vault, secret: true }",
        "  - { type: thing, id: lamp, name: Lamp, weight: 200, stock: { player: 1, mara: 2, spy: 3 }, by: owner, ref: fake-ref }",
        "  - { type: thing, id: pearl, name: Pearl, weight: 900, stock: { mara: 1 }, secret: true }",
        "  - { type: state, id: tide, value: low }",
        "  - { type: state, id: doom, value: 99, secret: true }",
      ].join("\n"),
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "needs: [w]",
        "items:",
        "  - { type: state, id: pub, value: 1 }",
        "  - { type: state, id: sec, value: 42, secret: true }",
        "  - { type: note, id: own-sec-note, text: Hidden note., secret: true }",
        "  - { type: runtime, id: bare, description: no perms, function: bare }",
        "  - { type: runtime, id: reader, description: reads things and chars, function: reader, read: [thing, character, state, sec, own-sec-note, story] }",
        "  - { type: runtime, id: writer, description: writes pub, function: writer, writes: [pub] }",
      ].join("\n"),
      "code/index.js": "",
    });

    const errors: Record<string, string> = {};
    let snapshot: Record<string, unknown> = {};
    const captureErr = (key: string, fn: () => unknown) => {
      try {
        fn();
        errors[key] = "(no error)";
      } catch (e) {
        errors[key] = (e as Error).message;
      }
    };

    const code = new Map<string, PackageCode>([
      [
        "p",
        {
          bare(_input: unknown, ctx: RuntimeContext) {
            // Own public state requires NO `read` declaration!
            expect(ctx.get("pub")).toBe(1);
            // Undeclared reads & writes throw naming the field to add.
            captureErr("ownSecretState", () => ctx.get("sec"));
            captureErr("foreignState", () => ctx.get("w#tide"));
            captureErr("foreignSecretState", () => ctx.get("w#doom"));
            captureErr("foreignMissingState", () => ctx.get("w#nope"));
            captureErr("itemsThing", () => ctx.items("thing"));
            captureErr("itemPublicChar", () => ctx.item("mara"));
            captureErr("itemForeignSecret", () => ctx.item("w#pearl"));
            captureErr("itemMissing", () => ctx.item("w#ghost"));
            captureErr("ownSecretNote", () => ctx.item("own-sec-note"));
            captureErr("story", () => ctx.story);
            captureErr("undeclaredWrite", () =>
              ctx.change({ state: "pub", set: 2, why: "x" }),
            );
            return { ok: true };
          },
          reader(_input: unknown, ctx: RuntimeContext) {
            // Mutate a first copy to prove later reads get a clean snapshot.
            const mutated = ctx.item("lamp")!;
            (mutated as Record<string, unknown>).weight = 9999;
            const lamp = ctx.item("lamp")!;
            const mara = ctx.item("mara")!;
            snapshot = {
              lamp,
              mara,
              pearl: ctx.item("pearl") ?? null,
              pearlFull: ctx.item("w#pearl") ?? null,
              doom: ctx.get("w#doom") ?? null,
              ownSec: ctx.get("sec"),
              ownSecNote: ctx.item("own-sec-note")?.text,
              story: ctx.story ?? null,
              thingCount: ctx.items("thing").length,
              charCount: ctx.items("character").length,
            };
            return { ok: true };
          },
          writer(_input: unknown, ctx: RuntimeContext) {
            ctx.change({ state: "pub", set: 7, why: "own write" });
            // Writing another package's unlocked state MUST throw and roll back `pub`!
            ctx.change({ state: "w#tide", set: "high", why: "forbidden" });
            return { ok: true };
          },
        },
      ],
    ]);

    const game = await openGame({
      id: "perms",
      packages: [world, plugin],
      code,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "bare", input: {} }] },
          "Opening story.",
          {
            toolCalls: [
              { name: "move", input: { who: "w#mara", to: "w#vault" } },
              { name: "reader", input: {} },
              { name: "writer", input: {} },
            ],
          },
          "Second story.",
        ]),
        keeper: scriptedModel([
          keep("Turn 1 summary."),
          keep("Turn 2 summary."),
        ]),
        judge: silentJudge,
      },
    });

    await (
      await game.start()
    ).settled;
    expect(errors.ownSecretState).toMatch(/add "sec" to "read"/);
    expect(errors.foreignState).toMatch(/read/);
    // Foreign secret and foreign missing states fail with the same pattern (no leak).
    expect(errors.foreignSecretState).toMatch(/read/);
    expect(errors.foreignMissingState).toMatch(/read/);
    expect(errors.itemsThing).toMatch(/add "thing" to "read"/);
    expect(errors.itemPublicChar).toMatch(/add "character" to "read"/);
    expect(errors.itemForeignSecret).toMatch(/read/);
    expect(errors.itemMissing).toMatch(/read/);
    expect(errors.ownSecretNote).toMatch(/add "own-sec-note" to "read"/);
    expect(errors.story).toMatch(/add "story" to "read"/);
    expect(errors.undeclaredWrite).toMatch(/add "pub" to "writes"/);

    await (
      await game.play([{ text: "Check items" }])
    ).settled;
    // YAML-shaped items: author fields at top level, no `data` wrapper, kernel fields win on collision!
    const lamp = snapshot.lamp as Record<string, unknown>;
    expect(lamp.ref).toBe("w#lamp");
    expect(lamp.type).toBe("thing");
    expect(lamp.weight).toBe(200);
    expect(lamp.by).toBe("owner");
    expect("data" in lamp).toBe(false);
    // Secret holder `w#spy` is omitted from live `stock`!
    expect(lamp.stock).toEqual({ player: 1, "w#mara": 2 });

    const mara = snapshot.mara as Record<string, unknown>;
    expect(mara.ref).toBe("w#mara");
    expect(mara.mood).toBe("calm");
    expect("data" in mara).toBe(false);
    // Mara moved to secret place `w#vault`, so `at` is hidden!
    expect("at" in mara).toBe(false);

    // Declared read of hidden foreign secrets returns undefined (null here), never leaks.
    expect(snapshot.pearl).toBeNull();
    expect(snapshot.pearlFull).toBeNull();
    expect(snapshot.doom).toBeNull();
    // Explicitly named own secrets ARE visible.
    expect(snapshot.ownSec).toBe(42);
    expect(snapshot.ownSecNote).toBe("Hidden note.");
    expect(snapshot.thingCount).toBe(1);
    expect(snapshot.charCount).toBe(1);
    // `ctx.story` holds Turn 1's written story.
    expect(snapshot.story).toEqual({
      turn: 1,
      actions: [],
      text: "Opening story.",
      earlier: [],
      now: [{ text: "Check items" }],
    });

    // `writer` threw on foreign write -> its earlier write to `pub` rolled back!
    expect(game.view().values["p#pub"]).toBe(1);
    expect(game.view().values["w#tide"]).toBe("low");
  });

  it("chains condition triggers immediately after each write inside a function and rolls them back on failure", async () => {
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: ring, value: false }",
        "  - { type: state, id: ever-held, value: false }",
        "  - { type: trigger, id: mark-held, when: { ring: true }, do: [{ set: { ever-held: true } }] }",
        "  - { type: runtime, id: pass-through, description: toggle ring, function: passThrough, input: { fail: flag }, writes: [ring] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([world, plugin], {
      code: new Map([
        [
          "p",
          {
            passThrough(
              input: Readonly<Record<string, Json>>,
              ctx: RuntimeContext,
            ) {
              ctx.change({ state: "ring", set: true, why: "picked up" });
              ctx.change({ state: "ring", set: false, why: "handed away" });
              if (input.fail) throw new Error("abort after chain");
              return { ok: true };
            },
          },
        ],
      ]),
    });

    const draft = new Draft(lib, foldLog([]), 1);
    const rt = lib.runtimes.get("p#pass-through")!;

    // Failing run rolls back BOTH ring writes AND the chained `ever-held` trigger!
    const failed = await invokeCallRuntime(
      draft,
      rt,
      { kind: "host" },
      { fail: true },
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect("error" in failed).toBe(true);
    expect(draft.value({ kind: "host" }, "p#ring")).toBe(false);
    expect(draft.value({ kind: "host" }, "p#ever-held")).toBe(false);

    // Succeeding run sees the transient `ring: true` condition fire immediately!
    const ok = await invokeCallRuntime(
      draft,
      rt,
      { kind: "host" },
      { fail: false },
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect(ok).toEqual({ output: { ok: true } });
    expect(draft.value({ kind: "host" }, "p#ring")).toBe(false);
    expect(draft.value({ kind: "host" }, "p#ever-held")).toBe(true);
  });
});

describe("runtime contract section 3: notice, tell, sync timeout, and log-backed call dedup", () => {
  it("delivers call notice immediately and call tell on next turn, deduplicates without resending, and drops calls from rolled-back forks", async () => {
    let execCount = 0;
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: runtime, id: ping, description: Ping., function: ping, input: { tag: text } }",
        "  - { type: runtime, id: after-msg, at: after, function: afterMsg }",
      ].join("\n"),
      "code/index.js": "",
    });
    const code = new Map<string, PackageCode>([
      [
        "p",
        {
          ping(input: Readonly<Record<string, Json>>) {
            execCount++;
            return {
              echo: input.tag,
              n: execCount,
              notice: `Notice #${execCount}`,
              tell: `Next turn tell #${execCount}`,
            };
          },
          afterMsg(_input: unknown, ctx: RuntimeContext) {
            if (ctx.turn === 1) {
              return { notice: "After notice 1", tell: "After tell 1" };
            }
            return undefined;
          },
        },
      ],
    ]);

    // 1. Rolled-back fork does NOT leave a cached call behind!
    const lib = buildLibrary([world, plugin], { code });
    const parent = new Draft(lib, foldLog([]), 1);
    const child = parent.fork();
    const pingRt = lib.runtimes.get("p#ping")!;
    await invokeCallRuntime(
      child,
      pingRt,
      { kind: "host" },
      { tag: "x" },
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect(execCount).toBe(1);
    // Discard `child` (never absorbed into `parent`) -> calling on `parent` really runs!
    const realRes = await invokeCallRuntime(
      parent,
      pingRt,
      { kind: "host" },
      { tag: "x" },
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect(execCount).toBe(2);
    expect(realRes).toEqual({
      output: {
        echo: "x",
        n: 2,
        notice: "Notice #2",
        tell: "Next turn tell #2",
      },
    });

    // 2. Full game: same call twice in turn 1 -> runs once, sends notice/tell once, tell arrives on turn 2!
    execCount = 0;
    const host = scriptedModel([
      {
        toolCalls: [
          { name: "ping", input: { tag: "a" } },
          { name: "ping", input: { tag: "a" } },
        ],
      },
      "Turn 1 story.",
      "Turn 2 story.",
    ]);
    const game = await openGame({
      id: "notice-tell",
      packages: [world, plugin],
      code,
      store: memoryStore(),
      models: {
        host,
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: silentJudge,
      },
    });

    await (
      await game.start()
    ).settled;
    expect(execCount).toBe(1);
    // Tool replies in turn 1 get the verbatim JSON, NOT "Must happen" for next-turn tell!
    const t1ToolMsgs = host.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(t1ToolMsgs).toEqual([
      '{"echo":"a","n":1,"notice":"Notice #1","tell":"Next turn tell #1"}',
      '{"echo":"a","n":1,"notice":"Notice #1","tell":"Next turn tell #1"}',
    ]);
    expect(game.view().notices).toEqual([
      { turn: 1, text: "Notice #1" },
      { turn: 1, text: "After notice 1" },
    ]);

    await (
      await game.play([{ text: "Go on" }])
    ).settled;
    // Turn 2 host prompt receives BOTH the call `tell` AND the after `tell` under # Must happen!
    const t2User = host.requests[2]!.messages.at(-1)!.text;
    expect(t2User).toContain("Next turn tell #1");
    expect(t2User).toContain("After tell 1");
  });

  it("rolls back synchronous code that exceeds codeMs (including writes, notices, tells, and chained triggers)", async () => {
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: count, value: 0 }",
        "  - { type: state, id: chained, value: false }",
        "  - { type: trigger, id: t, when: { count: 1 }, do: [{ set: { chained: true } }] }",
        "  - { type: runtime, id: hog, description: Sync busy loop., function: hog, writes: [count] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([world, plugin], {
      code: new Map([
        [
          "p",
          {
            hog(_input: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "count", set: 1, why: "before spin" });
              const end = performance.now() + 45;
              while (performance.now() < end) {
                // Synchronous busy loop past codeMs.
              }
              return { notice: "Should be dropped", tell: "Should be dropped" };
            },
          },
        ],
      ]),
    });

    const draft = new Draft(lib, foldLog([]), 1);
    const res = await invokeCallRuntime(
      draft,
      lib.runtimes.get("p#hog")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 15 },
    );

    expect(res).toEqual({ error: "the runtime timed out" });
    expect(draft.value({ kind: "host" }, "p#count")).toBe(0);
    expect(draft.value({ kind: "host" }, "p#chained")).toBe(false);
    expect(draft.state.notices).toEqual([]);
    expect(draft.state.pendingForNextTurn).toEqual([]);
    expect(draft.problems.some((p) => p.message.includes("timed out"))).toBe(
      true,
    );
  });
});

describe("runtime contract sections 4 & 5: multiple state checks, after ordering, isolation, and summary-only skip", () => {
  it("runs multiple checks on the same state in fixed ref order against identical copies and isolates checks per state", () => {
    const seen: string[] = [];
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: a, value: { n: 5 } }",
        "  - { type: state, id: b, value: 0 }",
        "  - { type: runtime, id: z-second, at: check, on: a, function: checkSecond }",
        "  - { type: runtime, id: a-first, at: check, on: a, function: checkFirst }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([world, plugin], {
      code: new Map([
        [
          "p",
          {
            checkFirst(c: GuardedChange) {
              const after = c.after as { n: number };
              seen.push(`first:${after.n}`);
              after.n = -999; // Mutating copy must not affect checkSecond.
              return undefined;
            },
            checkSecond(c: GuardedChange) {
              const after = c.after as { n: number };
              seen.push(`second:${after.n}`);
              return after.n > 10 ? "too big" : undefined;
            },
          },
        ],
      ]),
    });

    const draft = new Draft(lib, foldLog([]), 1);
    // Changing state `b` does NOT invoke checks on `a`.
    expect(
      typeof draft.change(
        { kind: "host" },
        { state: "p#b", set: 99, why: "other state" },
      ),
    ).toBe("object");
    expect(seen).toEqual([]);

    // Changing state `a` runs a-first then z-second on fresh copies; refusal blocks commit.
    expect(
      draft.change(
        { kind: "host" },
        { state: "p#a", set: { n: 12 }, why: "too high" },
      ),
    ).toBe("too big");
    expect(seen).toEqual(["first:12", "second:12"]);
    expect(draft.value({ kind: "host" }, "p#a")).toEqual({ n: 5 });
  });

  it("orders after runtimes by needs, package ID (including mutual cycles), and authored order within a package; gives each its own timeout", async () => {
    const order: string[] = [];
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    // Package `a` needs `c`; `x` and `y` mutually need each other; `z` needs `x`; `c` has two runtimes (z-first then a-second).
    const mk = (id: string, needs: readonly string[], runtimes: string[]) =>
      pack({
        "package.yaml": [
          "kind: plugin",
          `id: ${id}`,
          ...(needs.length ? [`needs: [${needs.join(", ")}]`] : []),
          "items:",
          ...runtimes.map(
            (r) => `  - { type: runtime, id: ${r}, at: after, function: ${r} }`,
          ),
        ].join("\n"),
        "code/index.js": "",
      });

    const pA = mk("a", ["c"], ["runA"]);
    const pC = mk("c", [], ["zFirst", "aSecond"]);
    const pX = mk("x", ["y"], ["runX"]);
    const pY = mk("y", ["x"], ["runY"]);
    const pZ = mk("z", ["x"], ["runZ"]);
    const pHang = mk("b-hang", [], ["hang"]);

    const lib = buildLibrary([world, pZ, pA, pY, pHang, pX, pC], {
      code: new Map<string, PackageCode>([
        ["a", { runA: () => void order.push("a#runA") }],
        [
          "c",
          {
            zFirst: () => void order.push("c#zFirst"),
            aSecond: () => void order.push("c#aSecond"),
          },
        ],
        ["x", { runX: () => void order.push("x#runX") }],
        ["y", { runY: () => void order.push("y#runY") }],
        ["z", { runZ: () => void order.push("z#runZ") }],
        [
          "b-hang",
          {
            async hang() {
              order.push("b-hang#hang");
              await new Promise(() => {});
            },
          },
        ],
      ]),
    });

    expect(orderAfterRuntimes(lib).map((r) => r.ref)).toEqual([
      "b-hang#hang",
      "c#zFirst",
      "c#aSecond",
      "a#runA",
      "x#runX",
      "y#runY",
      "z#runZ",
    ]);

    const draft = new Draft(lib, foldLog([]), 1);
    await runAfterRuntimes(draft, { random: () => 0.5, codeMs: 25 });
    // `b-hang` timed out on its own 25ms clock, and all subsequent `after` runtimes still ran cleanly!
    expect(order).toEqual([
      "b-hang#hang",
      "c#zFirst",
      "c#aSecond",
      "a#runA",
      "x#runX",
      "y#runY",
      "z#runZ",
    ]);
    expect(draft.problems).toHaveLength(1);
    expect(draft.problems[0]!.message).toContain("b-hang#hang");
  });

  it("skips after runtimes on summary-only catch-up turns when a rule package went missing", async () => {
    let afterRuns = 0;
    const world = pack({
      "package.yaml":
        "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
    });
    const rulePkg = pack({
      "package.yaml": [
        "kind: plugin",
        "id: rule-pkg",
        "items:",
        "  - { type: state, id: n, value: 0 }",
        "  - { type: trigger, id: t, when: { turn: 1 }, do: [{ add: { n: 1 } }] }",
      ].join("\n"),
    });
    const afterPkg = pack({
      "package.yaml": [
        "kind: plugin",
        "id: after-pkg",
        "items:",
        "  - { type: runtime, id: tick, at: after, function: tick }",
      ].join("\n"),
      "code/index.js": "",
    });
    const code = new Map([["after-pkg", { tick: () => void afterRuns++ }]]);
    const store = memoryStore();

    // Turn 1: keeper fails so turn 1 stays unsettled.
    const g1 = await openGame({
      id: "summary-only-after",
      packages: [world, rulePkg, afterPkg],
      code,
      store,
      models: {
        host: scriptedModel(["Turn 1 story."]),
        keeper: scriptedModel([
          () => {
            throw new Error("keeper down");
          },
        ]),
        judge: silentJudge,
      },
    });
    const s1 = await (await g1.start()).settled;
    expect(s1.ok).toBe(false);
    expect(afterRuns).toBe(0);

    // Reopen WITHOUT `rule-pkg`: turn 1 catches up as summary-only (NO `after` run for turn 1!),
    // while turn 2 runs normally (1 `after` run for turn 2).
    const g2 = await openGame({
      id: "summary-only-after",
      packages: [world, afterPkg],
      code,
      store,
      models: {
        host: scriptedModel(["Turn 2 story."]),
        keeper: scriptedModel([keep("Turn 1 summary only."), keep("Turn 2.")]),
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "Next" }])
    ).settled;
    expect(afterRuns).toBe(1);
  });
});

describe("runtime audit fixes (fix-2 & fix-3)", () => {
  const world = pack({
    "package.yaml":
      "kind: world\nid: w\nstart: s\nitems:\n  - { type: note, id: s, text: Hi. }\n",
  });
  const dep = pack({
    "package.yaml":
      "kind: plugin\nid: dep\nneeds: [p]\nitems:\n  - { type: note, id: d, text: Dep. }\n",
  });
  const stateLine = "  - { type: state, id: x, value: 0 }";
  const validCheck =
    "{ type: runtime, id: c, at: check, on: x, function: deny }";

  it.each<[string, string, Readonly<Record<string, string>>]>([
    [
      "dash omitted in limits.yaml",
      "limits.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.yaml":
          "items:\n  type: runtime\n  id: c\n  at: check\n  on: x\n  function: deny\n",
        "code/index.js": "",
      },
    ],
    [
      "dash omitted in package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems: ${validCheck}\n`,
        "state.yaml": `items:\n${stateLine}\n`,
        "code/index.js": "",
      },
    ],
    [
      "bare sequence in limits.yaml",
      "limits.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.yaml": `- ${validCheck}\n`,
        "code/index.js": "",
      },
    ],
    [
      "wrong list key item: in limits.yaml",
      "limits.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.yaml": `item:\n  - ${validCheck}\n`,
        "code/index.js": "",
      },
    ],
    [
      "second document in package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n---\nitems:\n  - ${validCheck}\n`,
        "code/index.js": "",
      },
    ],
    [
      "json items object",
      "limits.json",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.json":
          '{"items":{"type":"runtime","id":"c","at":"check","on":"x","function":"deny"}}',
        "code/index.js": "",
      },
    ],
    [
      "json missing closing brace",
      "limits.json",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.json":
          '{"items":[{"type":"runtime","id":"c","function":"deny","on":"x","at":"check"]}',
        "code/index.js": "",
      },
    ],
    [
      "at: newline with comment and dup key",
      "limits.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.yaml":
          "items:\n  - type: runtime\n    id: c\n    at: # timing\n      check\n    on: x\n    on: x\n    function: deny\n",
        "code/index.js": "",
      },
    ],
    [
      "YAML anchor on at: check with dup key",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n  - { type: runtime, id: c, at: &timing check, on: x, on: x, function: deny }\n`,
        "code/index.js": "",
      },
    ],
    [
      "dup on inline",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n  - { type: runtime, id: c, at: check, on: x, on: x, function: deny }\n`,
        "code/index.js": "",
      },
    ],
    [
      "dup function inline",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n  - { type: runtime, id: c, at: check, on: x, function: deny, function: deny }\n`,
        "code/index.js": "",
      },
    ],
    [
      "broken separate yaml",
      "limits.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limits.yaml":
          "items:\n  - { type: runtime, id: c, at: check, on: x, function: deny\n",
        "code/index.js": "",
      },
    ],
    [
      "dup field in markdown frontmatter",
      "limit.md",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limit.md":
          "---\ntype: runtime\nid: c\nat: check\non: x\non: x\nfunction: deny\n---\n",
        "code/index.js": "",
      },
    ],
    [
      "misspelt items in package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nitem:\n  - ${validCheck}\n`,
        "code/index.js": "",
      },
    ],
    [
      "check fields at the top of package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\ntype: runtime\nat: check\non: x\nfunction: deny\nitems:\n${stateLine}\n`,
        "code/index.js": "",
      },
    ],
    [
      "check on a later line of an unknown field in package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nplan: |\n  first a prep\n  check\nitems:\n${stateLine}\n`,
        "code/index.js": "",
      },
    ],
    [
      "check after an escaped line break in package.yaml",
      "package.yaml",
      {
        "package.yaml": `kind: plugin\nid: p\nplan: "a prep\\ncheck"\nitems:\n${stateLine}\n`,
        "code/index.js": "",
      },
    ],
    [
      "unclosed markdown frontmatter",
      "limit.md",
      {
        "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n`,
        "limit.md": "---\ntype: runtime\nid: c\nat: check\non: x\n",
        "code/index.js": "",
      },
    ],
  ])(
    "disables plugin and dependents when an errored file mentions check (%s)",
    (_, badFile, files) => {
      const p = pack(files);
      const lib = buildLibrary([world, p, dep], {
        code: new Map([["p", { deny: () => "denied" }]]),
      });
      expect(lib.packages.map((x) => x.id)).toEqual(["w"]);
      const errors = lib.problems.filter((pr) => pr.level === "error");
      expect(errors.map((pr) => pr.file)).toContain(badFile);
      expect(errors.map((pr) => pr.message)).toContain(
        'package "p" stays inactive: a file with the word "check" has errors',
      );
    },
  );

  it("drops only an ordinary bad item in a separate file not mentioning check while keeping a valid check active", () => {
    const ordinaryBad = pack({
      "package.yaml": `kind: plugin\nid: p\nitems:\n${stateLine}\n  - ${validCheck}\n`,
      "notes.yaml":
        "items:\n  - { type: note, id: bad-note, text: a, text: b }\n",
      "code/index.js": "",
    });
    const okLib = buildLibrary([world, ordinaryBad, dep], {
      code: new Map([["p", { deny: () => "denied" }]]),
    });
    expect(okLib.packages.map((x) => x.id)).toEqual(["w", "p", "dep"]);
    expect(okLib.items.has("p#bad-note")).toBe(false);
    expect(
      new Draft(okLib, foldLog([])).change(
        { kind: "host" },
        { state: "p#x", add: 1, why: "try" },
      ),
    ).toBe("denied");
  });

  it("preserves brought entities on reinstall ID collision, never runs skipped runtimes, and disables package on check/target collision", async () => {
    for (const kind of [
      "check",
      "state",
      "call",
      "after",
      "broken-call",
    ] as const) {
      const id = kind === "check" ? "ck" : kind === "state" ? "x" : "f";
      const oldPkg = pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          `  - { type: thing, id: ${id}, name: badge, stock: { player: 1 } }`,
        ].join("\n"),
      });
      const rtLine =
        kind === "check" || kind === "state"
          ? "  - { type: runtime, id: ck, at: check, on: x, function: deny }"
          : kind === "after"
            ? "  - { type: runtime, id: f, at: after, function: f, writes: [x] }"
            : "  - { type: runtime, id: f, description: Run, function: f, writes: [x] }";
      const newPkg = pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - { type: state, id: x, value: 0 }",
          rtLine,
        ].join("\n"),
        "code/index.js": "",
      });

      const store = memoryStore();
      const g1 = await openGame({
        id: `reinstall-${kind}`,
        packages: [world, oldPkg],
        code: new Map(),
        store,
        models: {
          host: scriptedModel(["Opening."]),
          keeper: scriptedModel([keep("S1.")]),
          judge: silentJudge,
        },
      });
      await (
        await g1.start()
      ).settled;
      expect(g1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
        [`p#${id}`, 1],
      ]);

      let runs = 0;
      const code = new Map<string, PackageCode>([
        [
          "p",
          kind === "broken-call"
            ? {}
            : kind === "check" || kind === "state"
              ? {
                  deny() {
                    runs++;
                    return "stop";
                  },
                }
              : {
                  f(_input: unknown, ctx: RuntimeContext) {
                    runs++;
                    return ctx.change({ state: "x", add: 1, why: "run" });
                  },
                },
        ],
      ]);
      const hostSteps =
        kind === "call"
          ? [{ toolCalls: [{ name: "f", input: {} }] }, "Turn 2."]
          : kind === "check"
            ? [
                {
                  toolCalls: [
                    {
                      name: "change",
                      input: { state: "p#x", add: 1, why: "try" },
                    },
                  ],
                },
                "Turn 2.",
              ]
            : ["Turn 2."];
      const g2 = await openGame({
        id: `reinstall-${kind}`,
        packages: [world, newPkg, dep],
        code,
        store,
        models: {
          host: scriptedModel(hostSteps),
          keeper: scriptedModel([keep("S2.")]),
          judge: silentJudge,
        },
      });
      await (
        await g2.play([{ text: "next" }])
      ).settled;

      // Original brought thing always survives intact with count 1.
      expect(g2.library.items.get(`p#${id}`)?.type, kind).toBe("thing");
      expect(
        g2.view().things.map((t) => [t.thing.ref, t.count]),
        kind,
      ).toEqual([[`p#${id}`, 1]]);
      expect(runs, kind).toBe(0);
      expect(g2.library.runtimes.size, kind).toBe(0);

      if (kind === "check" || kind === "state") {
        expect(
          g2.library.packages.map((p) => p.id),
          kind,
        ).toEqual(["w"]);
      } else {
        expect(
          g2.library.packages.map((p) => p.id),
          kind,
        ).toEqual(["w", "p", "dep"]);
        expect(g2.view().values["p#x"], kind).toBe(0);
      }
    }
  });

  it("redacts secret brought entity id, name, and type from player-facing reinstall collision errors while preserving public collision details", async () => {
    for (const target of ["check-id", "on-state"] as const) {
      const oldPkg = pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - { type: character, id: last-heir, name: Secret Heir, secret: true }",
        ].join("\n"),
      });
      const newPkg = pack({
        "package.yaml":
          target === "check-id"
            ? [
                "kind: plugin",
                "id: p",
                "items:",
                "  - { type: state, id: score, value: 0 }",
                "  - { type: runtime, id: last-heir, at: check, on: score, function: deny }",
              ].join("\n")
            : [
                "kind: plugin",
                "id: p",
                "items:",
                "  - { type: state, id: last-heir, value: 0 }",
                "  - { type: runtime, id: gate, at: check, on: last-heir, function: deny }",
              ].join("\n"),
        "code/index.js": "",
      });
      const store = memoryStore();
      const g1 = await openGame({
        id: `secret-reinstall-${target}`,
        packages: [world, oldPkg],
        code: new Map(),
        store,
        models: {
          host: scriptedModel(["Opening."]),
          keeper: scriptedModel([keep("S1.")]),
          judge: silentJudge,
        },
      });
      await (
        await g1.start()
      ).settled;

      const g2 = await openGame({
        id: `secret-reinstall-${target}`,
        packages: [world, newPkg, dep],
        code: new Map([["p", { deny: () => "stop" }]]),
        store,
        models: {
          host: scriptedModel([]),
          keeper: scriptedModel([]),
          judge: silentJudge,
        },
      });
      expect(
        g2.library.packages.map((x) => x.id),
        target,
      ).toEqual(["w"]);
      const rendered = JSON.stringify(g2.library.problems);
      expect(rendered, target).not.toContain("last-heir");
      expect(rendered, target).not.toContain("Secret Heir");
      expect(rendered, target).not.toContain("character");
      expect(rendered, target).toContain("a secret item has a problem");
    }
  });

  it("allows reading own secret states declared in writes without repeating them in read, and marks secret items with secret: true until revealed", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: score, value: 0 }",
        "  - { type: state, id: ending, value: THE_TWIST, secret: true }",
        "  - { type: trigger, id: reveal-ending, event: The curtain lifts., do: [{ reveal: ending }] }",
        "  - { type: runtime, id: f, description: Write secret, function: f, writes: [ending] }",
        "  - { type: runtime, id: summary, at: after, function: summary, read: [state], writes: [ending] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const snapshots: { itemSecret?: unknown; publicIds: string[] }[] = [];
    const game = await openGame({
      id: "secret-flag",
      packages: [world, plugin],
      code: new Map([
        [
          "p",
          {
            f(_input: unknown, ctx: RuntimeContext) {
              return {
                got: ctx.get("ending"),
                item: ctx.item("ending"),
                unchanged: ctx.change({
                  state: "ending",
                  set: "THE_TWIST",
                  why: "noop",
                }),
                updated: ctx.change({
                  state: "ending",
                  set: "NEW_TWIST",
                  why: "bump",
                }),
              };
            },
            summary(_input: unknown, ctx: RuntimeContext) {
              const rows = ctx.items("state").filter((s) => !s.secret);
              snapshots.push({
                itemSecret: ctx.item("ending")?.secret,
                publicIds: rows.map((s) => s.id),
              });
              return {
                notice: rows
                  .map((s) => `${s.id}=${String(s.value)}`)
                  .join(", "),
              };
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "f", input: {} }] },
          "Opening.",
          {
            toolCalls: [
              {
                name: "settle",
                input: { events: [{ event: "p#reveal-ending" }] },
              },
            ],
          },
          "Revealed.",
        ]),
        keeper: scriptedModel([keep("S1."), keep("S2.")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    // Before reveal: `ending` carries `secret: true`, so `summary` excludes it from player notice.
    expect(snapshots[0]).toEqual({ itemSecret: true, publicIds: ["score"] });
    expect(game.view().notices.map((n) => n.text)).toEqual(["score=0"]);

    await (
      await game.play([{ text: "Lift the curtain" }])
    ).settled;
    // After reveal: `secret` is removed from the projected item and `summary` includes `ending`.
    expect(snapshots[1]).toEqual({
      itemSecret: undefined,
      publicIds: ["score", "ending"],
    });
    expect(game.view().notices.at(-1)?.text).toBe("score=0, ending=NEW_TWIST");
  });

  it("redacts check refusal reasons for secret states and secret characters across host tools and settle triggers while preserving public reasons", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: sec, value: 42, secret: true }",
        "  - { type: state, id: pub, value: 10 }",
        "  - { type: character, id: masked, secret: true }",
        "  - { type: character, id: open-npc }",
        "  - { type: state, id: trust, each: character, value: 37 }",
        "  - { type: trigger, id: bell, event: The bell rings., do: [{ add: { sec: 1 } }] }",
        "  - { type: runtime, id: chk-sec, at: check, on: sec, function: deny }",
        "  - { type: runtime, id: chk-pub, at: check, on: pub, function: deny }",
        "  - { type: runtime, id: chk-trust, at: check, on: trust, function: deny }",
      ].join("\n"),
      "code/index.js": "",
    });
    const host = scriptedModel([
      {
        toolCalls: [
          {
            name: "change",
            input: {
              changes: [
                { state: "p#sec", add: 1, why: "try sec" },
                { state: "p#trust[p#masked]", add: 1, why: "try secret char" },
                { state: "p#pub", add: 1, why: "try pub" },
                {
                  state: "p#trust[p#open-npc]",
                  add: 1,
                  why: "try public char",
                },
              ],
            },
          },
          { name: "settle", input: { events: [{ event: "p#bell" }] } },
        ],
      },
      "Story.",
    ]);
    const store = memoryStore();
    const game = await openGame({
      id: "redact-check",
      packages: [world, plugin],
      code: new Map([
        ["p", { deny: (c: GuardedChange) => `PRIVATE_${String(c.before)}` }],
      ]),
      store,
      models: {
        host,
        keeper: scriptedModel([keep("S1.")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;

    const toolReplies = host.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    const changeReply = toolReplies[0]!;
    const settleReply = toolReplies[1]!;

    // Secret state and secret character get generic refusal with no leaked text.
    expect(changeReply).toContain("Refused p#sec: change was refused");
    expect(changeReply).toContain(
      "Refused p#trust[p#masked]: change was refused",
    );
    expect(changeReply).not.toContain("PRIVATE_42");
    expect(settleReply).not.toContain("PRIVATE_42");
    expect(settleReply).toContain("change was refused");

    // Public state and public character still return the verbatim check reason.
    expect(changeReply).toContain("Refused p#pub: PRIVATE_10");
    expect(changeReply).toContain("Refused p#trust[p#open-npc]: PRIVATE_37");

    // Trigger log event also has no secret leak.
    const triggerLog = (await store.read("redact-check")).entries.find(
      (e) => e.event.type === "trigger",
    );
    expect(triggerLog?.event).toMatchObject({
      type: "trigger",
      status: "refused",
      reason: "change was refused",
    });
  });

  it("closes ctx immediately on return and counts return-value conversion against codeMs", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: x, value: 0 }",
        "  - { type: runtime, id: micro, description: d, function: micro, writes: [x] }",
        "  - { type: runtime, id: getter-write, description: d, function: getterWrite, writes: [x] }",
        "  - { type: runtime, id: getter-then, description: d, function: getterThen, writes: [x] }",
        "  - { type: runtime, id: slow-getter, description: d, function: slowGetter, writes: [x] }",
      ].join("\n"),
      "code/index.js": "",
    });
    let lateErr = "";
    const lib = buildLibrary([world, plugin], {
      code: new Map([
        [
          "p",
          {
            micro(_input: unknown, ctx: RuntimeContext) {
              queueMicrotask(() => {
                try {
                  ctx.change({ state: "x", add: 1, why: "late" });
                } catch (e) {
                  lateErr = (e as Error).message;
                }
              });
              return 10;
            },
            getterWrite(_input: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "x", add: 1, why: "first" });
              return {
                get val() {
                  return ctx.change({ state: "x", add: 1, why: "in-getter" });
                },
              };
            },
            getterThen(_input: unknown, ctx: RuntimeContext) {
              return {
                // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing a hostile getter named "then"
                get then() {
                  ctx.change({ state: "x", add: 1, why: "in-then-getter" });
                  return undefined;
                },
              };
            },
            slowGetter(_input: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "x", add: 1, why: "before-slow" });
              return {
                get total() {
                  const stop = performance.now() + 50;
                  while (performance.now() < stop) {
                    // Busy-wait inside return conversion.
                  }
                  return 1;
                },
                notice: "late",
              };
            },
          },
        ],
      ]),
    });

    const d1 = new Draft(lib, foldLog([]));
    expect(
      await invokeCallRuntime(
        d1,
        lib.runtimes.get("p#micro")!,
        { kind: "host" },
        {},
        { random: () => 0.5, codeMs: 5_000 },
      ),
    ).toEqual({ output: 10 });
    await Promise.resolve();
    expect(lateErr).toContain("no longer active");
    expect(d1.value({ kind: "host" }, "p#x")).toBe(0);

    const d2 = new Draft(lib, foldLog([]));
    expect(
      await invokeCallRuntime(
        d2,
        lib.runtimes.get("p#getter-write")!,
        { kind: "host" },
        {},
        { random: () => 0.5, codeMs: 5_000 },
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(d2.events).toEqual([]);
    expect(d2.value({ kind: "host" }, "p#x")).toBe(0);

    const d3 = new Draft(lib, foldLog([]));
    expect(
      await invokeCallRuntime(
        d3,
        lib.runtimes.get("p#getter-then")!,
        { kind: "host" },
        {},
        { random: () => 0.5, codeMs: 5_000 },
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(d3.events).toEqual([]);
    expect(d3.value({ kind: "host" }, "p#x")).toBe(0);

    const d4 = new Draft(lib, foldLog([]));
    expect(
      await invokeCallRuntime(
        d4,
        lib.runtimes.get("p#slow-getter")!,
        { kind: "host" },
        {},
        { random: () => 0.5, codeMs: 15 },
      ),
    ).toEqual({ error: "the runtime timed out" });
    expect(d4.events).toEqual([]);
    expect(d4.value({ kind: "host" }, "p#x")).toBe(0);
  });

  it("carries broken check author errors from panel press (and not preview) to the next turn without writing to the log", async () => {
    const { formatRuleLock } = await import("../src/items/index.js");
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: x, value: 0 }",
        "  - { type: runtime, id: ck, at: check, on: x, function: bad }",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: offer, id: gift, deal: add one }",
        "  - { type: view, id: shop, list: offer, show: [name, deal], button: { text: Take, apply: deal } }",
      ].join("\n"),
      "covel.lock.yaml": formatRuleLock({
        rules: [],
        effects: [
          {
            item: "gift",
            field: "deal",
            sentence: "add one",
            confirmed: true,
            effect: { repeat: "once", do: [{ add: { x: 1 } }] },
          },
        ],
      }),
      "code/index.js": "",
    });
    let calls = 0;
    const store = memoryStore();
    const game = await openGame({
      id: "panel-err",
      packages: [world, plugin],
      code: new Map([
        [
          "p",
          {
            bad() {
              throw new Error(`CHECK_BOOM_${++calls}`);
            },
          },
        ],
      ]),
      store,
      models: {
        host: scriptedModel(["S1.", "S2.", "S3."]),
        keeper: scriptedModel([keep("K1."), keep("K2."), keep("K3.")]),
        judge: silentJudge,
      },
    });
    const first = await (await game.start()).settled;
    expect(first.problems).toEqual([]);

    // Previewing panels twice invokes check twice (calls 1 and 2) but carries zero errors.
    expect(game.view().panels).toHaveLength(1);
    expect(game.view().panels).toHaveLength(1);
    expect(calls).toBe(2);
    const seqBefore = (await store.read("panel-err")).entries.length;
    const pressed = await game.press({ view: "p#shop", item: "p#gift" });
    expect(pressed).toEqual({ ok: false, refusal: "refused" });
    expect(calls).toBe(3);
    expect((await store.read("panel-err")).entries.length).toBe(seqBefore);

    // Next turn carries ONLY the real press's error (call 3), never preview errors (1 or 2).
    const second = await (await game.play([{ text: "next" }])).settled;
    expect(second.problems).toHaveLength(1);
    expect(second.problems[0]).toMatchObject({
      level: "error",
      package: "p",
      item: "ck",
    });
    expect(second.problems[0]?.message).toContain("CHECK_BOOM_3");

    // Subsequent turn without pressing carries no leftover problems.
    const third = await (await game.play([{ text: "after" }])).settled;
    expect(third.problems).toEqual([]);
  });

  it("projects state YAML constraints (min, max, options, fields) as isolated copies alongside live value, and hints full ref on kind collision", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: hp, value: 8, min: 0, max: 10 }",
        "  - { type: state, id: stance, value: calm, options: [calm, irate] }",
        "  - { type: state, id: stat, value: { hp: 8 }, fields: { hp: { min: 0, max: 10 } } }",
        "  - { type: state, id: bag, value: [a], max: 5 }",
        "  - { type: state, id: thing, value: 20, secret: true }",
        "  - { type: runtime, id: inspect, description: d, function: inspect, read: [state] }",
      ].join("\n"),
      "code/index.js": "",
    });
    let errors: Record<string, string> = {};
    const lib = buildLibrary([world, plugin], {
      code: new Map([
        [
          "p",
          {
            inspect(_input: unknown, ctx: RuntimeContext) {
              const hp1 = ctx.item("hp")!;
              const stance1 = ctx.item("stance")!;
              const stat1 = ctx.item("stat")!;
              const bag1 = ctx.item("bag")!;
              // Mutate returned copies to verify isolation.
              (stance1.options as string[]).push("mutated");
              (
                (stat1.fields as Record<string, Record<string, unknown>>)
                  .hp as Record<string, unknown>
              ).max = 999;
              const getErr = (fn: () => unknown) => {
                try {
                  fn();
                  return "";
                } catch (e) {
                  return (e as Error).message;
                }
              };
              errors = {
                getThing: getErr(() => ctx.get("thing")),
                itemThing: getErr(() => ctx.item("thing")),
                writeThing: getErr(() =>
                  ctx.change({ state: "thing", add: 1, why: "x" }),
                ),
              };
              return {
                hp: hp1,
                stanceFresh: ctx.item("stance")!,
                statFresh: ctx.item("stat")!,
                bag: bag1,
                fromItems: ctx.items("state").find((s) => s.id === "hp"),
              };
            },
          },
        ],
      ]),
    });
    const draft = new Draft(lib, foldLog([]));
    const res = await invokeCallRuntime(
      draft,
      lib.runtimes.get("p#inspect")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect("output" in res).toBe(true);
    const out = (res as { output: Record<string, Record<string, Json>> })
      .output;
    expect(out.hp).toMatchObject({
      ref: "p#hp",
      type: "state",
      kind: "number",
      value: 8,
      min: 0,
      max: 10,
    });
    expect(out.fromItems).toMatchObject({ min: 0, max: 10, value: 8 });
    expect(out.stanceFresh).toMatchObject({
      kind: "text",
      value: "calm",
      options: ["calm", "irate"],
    });
    expect(out.statFresh).toMatchObject({
      kind: "record",
      value: { hp: 8 },
      fields: { hp: { kind: "number", min: 0, max: 10 } },
    });
    expect(out.bag).toMatchObject({
      kind: "list",
      value: ["a"],
      max: 5,
    });

    // Collision with kind `thing` suggests full ref `p#thing` for both read and writes!
    expect(errors.getThing).toContain('add "p#thing" to "read"');
    expect(errors.itemThing).toContain('add "p#thing" to "read"');
    expect(errors.writeThing).toContain('add "p#thing" to "writes"');

    // Following the suggested full ref works end-to-end.
    const fixed = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: thing, value: 20, secret: true }",
        "  - { type: runtime, id: use-thing, description: d, function: useThing, read: [p#thing], writes: [p#thing] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const fixedLib = buildLibrary([world, fixed], {
      code: new Map([
        [
          "p",
          {
            useThing(_input: unknown, ctx: RuntimeContext) {
              return [
                ctx.get("thing"),
                ctx.change({ state: "thing", add: 1, why: "ok" }),
              ];
            },
          },
        ],
      ]),
    });
    expect(fixedLib.problems).toEqual([]);
    const dFixed = new Draft(fixedLib, foldLog([]));
    expect(
      await invokeCallRuntime(
        dFixed,
        fixedLib.runtimes.get("p#use-thing")!,
        { kind: "host" },
        {},
        { random: () => 0.5, codeMs: 5_000 },
      ),
    ).toEqual({ output: [20, 21] });
  });
});

describe("runtime contract section 4 & 10: on: give, writes: thing, ctx.held/give, keeper batches, and after transfers", () => {
  it("acceptance #1: Mist Harbor + quests + harbor-fog + backpack refuses 1025g with public button reason, keeps reward, accepts 975g once, and checks exchanges/played-character/places correctly", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: mist-harbor",
        "name: 雾港",
        "language: zh-CN",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头 }",
        "  - { type: character, id: hero, name: 守灯学徒, at: pier, playable: true }",
        "  - { type: character, id: mara, name: 玛拉, at: pier }",
        "  - { type: thing, id: lamp, name: 航标灯, weight: 200, stock: { hero: 1 } }",
        "  - { type: thing, id: copper-coin, name: 铜币, weight: 5, stock: { mara: 20 }, by: owner }",
        "  - { type: thing, id: brass-key, name: 铜钥匙, weight: 180, stock: { mara: 1 } }",
        "  - { type: thing, id: crate, name: 木箱, weight: 2000, stock: { pier: 1 } }",
        "  - type: quest",
        "    id: cracked-lens",
        "    name: 裂开的镜片",
        "    steps: [把裂痕的事告诉玛拉]",
        "    reward: 玛拉给玩家 5 枚铜币",
        "  - type: trigger",
        "    id: return-lamp",
        "    event: 玩家把航标灯还给玛拉换铜钥匙",
        "    repeat: once",
        "    do:",
        "      - { give: { thing: lamp, from: player, to: mara } }",
        "      - { give: { thing: brass-key, from: mara, to: player } }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: cracked-lens",
        "    field: reward",
        "    sentence: 玛拉给玩家 5 枚铜币",
        "    after: steps",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - { give: { thing: copper-coin, from: mara, to: player, count: 5 } }",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: covel/quests",
        "name: 任务",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ notice: '完成「{name}」' }, { apply: reward }] }",
        "  - { type: view, id: board, name: 任务, list: quest, show: [name, steps, reward], button: { text: 领取, apply: reward } }",
      ].join("\n"),
    });
    const fog = pack({
      "package.yaml": [
        "kind: plugin",
        "id: harbor-fog",
        "name: 雾港海雾",
        "needs: [mist-harbor]",
        "items:",
        "  - { type: thing, id: arrow, name: 信号箭, weight: 50, stock: { player: 16 } }",
      ].join("\n"),
    });
    const calls: CheckedGive[] = [];
    const bag = makeBagPlugin("bag", 1000, {
      onlyHeavier: true,
      onCall: (g) => calls.push(g),
    });

    const host = scriptedModel([
      "开场：你背着航标灯和 16 支信号箭站在码头。",
      // Turn 2: settle quest step -> auto reward fails (1025g > 1000g).
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [
                {
                  event: "mist-harbor#cracked-lens.steps.1",
                  because: "告诉了玛拉",
                },
              ],
            },
          },
        ],
      },
      "玛拉递来铜币，但你背不动。",
      // Turn 3: drop 1 arrow to pier (now 950g) + place-to-none heavy crate (not checked!).
      { toolCalls: [{ name: "settle", input: {} }] },
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [
                {
                  thing: "harbor-fog#arrow",
                  from: "mist-harbor#hero",
                  to: "mist-harbor#pier",
                  count: 1,
                },
              ],
              why: "放下一支信号箭",
            },
          },
          {
            name: "give",
            input: {
              gives: [
                {
                  thing: "mist-harbor#crate",
                  from: "mist-harbor#pier",
                  to: "none",
                  count: 1,
                },
              ],
              why: "清走木箱",
            },
          },
        ],
      },
      "你放下一支信号箭，码头上的旧木箱也被拖走了。",
      // Turn 4: atomic swap at 975g: return lamp (-200g) + get key (+180g) = 955g <= 1000g!
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              events: [
                { event: "mist-harbor#return-lamp", because: "还灯换钥匙" },
              ],
            },
          },
        ],
      },
      "你把航标灯还给玛拉，接过铜钥匙。",
    ]);
    const keeper = scriptedModel([
      keep("开场"),
      keep("完成裂开的镜片但背不动奖励"),
      keep("放下一支信号箭"),
      keep("还灯换钥匙"),
    ]);

    const game = await openGame({
      id: "acc-1-mist-harbor",
      packages: [world, quests, fog, bag.pkg],
      code: new Map([["bag", bag.code]]),
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
    });
    expect(game.library.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    expect(await game.agree(game.pending())).toEqual({ ok: true });

    // Opening stock (lamp 200g + 16 arrows 800g = 1000g) does not trigger `on: give`.
    await (
      await game.start({ character: "mist-harbor#hero" })
    ).settled;
    expect(calls).toEqual([]);

    // Turn 2: quest finishes, auto reward refused (1025g), panel shows public refusal reason, reward stays intact.
    await (
      await game.play([{ text: "把裂痕告诉玛拉" }])
    ).settled;
    const rewardRow = () =>
      game
        .view()
        .panels.find((p) => p.view === "covel/quests#board")!
        .rows.find((r) => r.item === "mist-harbor#cracked-lens")!;
    expect(rewardRow().button).toEqual({
      text: "领取",
      refusal: "refused",
      reason: "背带撑不住 1025 克",
    });
    expect(
      await game.press({
        view: "covel/quests#board",
        item: "mist-harbor#cracked-lens",
      }),
    ).toEqual({
      ok: false,
      refusal: "refused",
      reason: "背带撑不住 1025 克",
    });
    expect(
      game.view().things.find((t) => t.thing.id === "copper-coin"),
    ).toBeUndefined();

    // Turn 3: drop 1 arrow (played hero folded into player -> checked ONCE as "player"),
    // and place -> none crate transfer is NOT passed to `on: give` at all!
    calls.length = 0;
    await (
      await game.play([{ text: "放下一支信号箭" }])
    ).settled;
    expect(calls.map((c) => c.who)).toEqual([PLAYER]);
    expect(rewardRow().button).toEqual({ text: "领取" });

    // Press button -> 975g succeeds ONCE; second press is `used`!
    expect(
      await game.press({
        view: "covel/quests#board",
        item: "mist-harbor#cracked-lens",
      }),
    ).toEqual({ ok: true });
    expect(
      game.view().things.find((t) => t.thing.id === "copper-coin")?.count,
    ).toBe(5);
    expect(
      await game.press({
        view: "covel/quests#board",
        item: "mist-harbor#cracked-lens",
      }),
    ).toEqual({ ok: false, refusal: "used" });

    // Turn 4: atomic swap (975 - 200 + 180 = 955g) succeeds!
    await (
      await game.play([{ text: "还灯换钥匙" }])
    ).settled;
    const heldNames = Object.fromEntries(
      game.view().things.map((t) => [t.thing.id, t.count]),
    );
    expect(heldNames).toEqual({
      arrow: 15,
      "brass-key": 1,
      "copper-coin": 5,
    });
  });

  it("acceptance #2: two backpacks check in ref order with isolated copies, secret things stay hidden until after first handover, and panel/press never leak secret characters or secret states", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: spy, name: Spy, at: pier, secret: true }",
        "  - { type: thing, id: brick, name: Brick, weight: 350, stock: { mara: 4, spy: 2 }, about: spy }",
        "  - { type: thing, id: pearl, name: Black Pearl, weight: 900, stock: { mara: 1 }, secret: true }",
        "  - { type: thing, id: coin, name: Coin, weight: 5, stock: { mara: 5 } }",
        "  - { type: offer, id: feed-spy, name: Feed Spy, deal: Give a brick to the courier }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: feed-spy",
        "    field: deal",
        "    sentence: Give a brick to the courier",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - { give: { thing: brick, from: mara, to: spy, count: 1 } }",
      ].join("\n"),
    });
    const shop = pack({
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: counter, name: Counter, list: offer, show: [name, deal], button: { text: Go, apply: deal } }",
      ].join("\n"),
    });
    const sguard = pack({
      "package.yaml": [
        "kind: plugin",
        "id: sguard",
        "needs: [shop]",
        "items:",
        "  - { type: state, id: vault, value: 0, secret: true }",
        "  - { type: runtime, id: chk, at: check, on: vault, function: chk }",
        "  - { type: offer, id: touch-secret-state, name: Touch Secret, deal: Mark secret flag }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: touch-secret-state",
        "    field: deal",
        "    sentence: Mark secret flag",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - { add: { vault: 1 } }",
      ].join("\n"),
      "code/index.js": "",
    });

    const order: string[] = [];
    const seenByB: CheckedGive[] = [];
    const bagA = pack({
      "package.yaml": [
        "kind: plugin",
        "id: bag-a",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const bagB = pack({
      "package.yaml": [
        "kind: plugin",
        "id: bag-b",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });

    const lib = buildLibrary([world, shop, sguard, bagA, bagB], {
      code: new Map<string, PackageCode>([
        ["sguard", { chk: () => "SECRET_VAULT_VALUE_999" }],
        [
          "bag-a",
          {
            limit(g: CheckedGive) {
              order.push(`a:${g.who ?? "hidden"}`);
              const before = sumWeight(g.before);
              const after = sumWeight(g.after);
              // Mutate argument AFTER reading to prove bag-b gets a fresh isolated copy.
              (g.after as unknown[]).push({ weight: 999_999, count: 1 });
              return after > 1000 && after > before
                ? `bag-a refused ${after}`
                : undefined;
            },
          },
        ],
        [
          "bag-b",
          {
            limit(g: CheckedGive) {
              order.push(`b:${g.who ?? "hidden"}`);
              seenByB.push(structuredClone(g));
              const before = sumWeight(g.before);
              const after = sumWeight(g.after);
              return after > 600 && after > before
                ? `bag-b refused ${after}`
                : undefined;
            },
          },
        ],
      ]),
    });

    const d = new Draft(lib, foldLog([]), 1);
    const brick = lib.items.get("w#brick") as ThingItem;
    const pearl = lib.items.get("w#pearl") as ThingItem;

    // 1. bag-a allows 700g (2 bricks), bag-b refuses 700g (> 600g) -> single ledger stays 0 for player!
    const r700 = d.give(
      { kind: "host" },
      {
        gives: [{ thing: "w#brick", from: "w#mara", to: PLAYER, count: 2 }],
        why: "heavy",
      },
    );
    expect(r700).toBe("bag-b refused 700");
    expect(thingCount(brick, PLAYER, d.state)).toBe(0);
    // bag-a's mutation did NOT reach bag-b, and secret `about: spy` / `stock.spy` were stripped!
    expect(seenByB.every((s) => !JSON.stringify(s).includes("spy"))).toBe(true);
    expect(seenByB.every((s) => !JSON.stringify(s).includes("999999"))).toBe(
      true,
    );

    // 2. First refusal stops immediately: bag-a refuses 1050g (3 bricks) -> bag-b never runs!
    order.length = 0;
    const r1050 = d.give(
      { kind: "host" },
      {
        gives: [{ thing: "w#brick", from: "w#mara", to: PLAYER, count: 3 }],
        why: "too heavy",
      },
    );
    expect(r1050).toBe("bag-a refused 1050");
    expect(order.every((o) => o.startsWith("a:"))).toBe(true);

    // 3. Heavy 900g secret pearl handed to player: excluded from BOTH before & after on first handover,
    //    so it passes! On the next transfer (adding a 5g coin), pearl is now public -> 905g refused by bag-b!
    seenByB.length = 0;
    expect(
      typeof d.give(
        { kind: "host" },
        {
          gives: [{ thing: "w#pearl", from: "w#mara", to: PLAYER, count: 1 }],
          why: "find",
        },
      ),
    ).toBe("object");
    expect(JSON.stringify(seenByB)).not.toMatch(/pearl|Black Pearl/i);
    expect(thingCount(pearl, PLAYER, d.state)).toBe(1);
    expect(
      d.give(
        { kind: "host" },
        {
          gives: [{ thing: "w#coin", from: "w#mara", to: PLAYER, count: 1 }],
          why: "tip",
        },
      ),
    ).toBe("bag-b refused 905");

    // 4. Panel preview and press for secret-character overweight & secret-state check:
    //    NO `reason` exposed and NO secret strings anywhere in `game.view()` or `press()`!
    const spySeen: CheckedGive[] = [];
    const game = await openGame({
      id: "acc-2-secret-panel",
      packages: [world, shop, sguard, bagB],
      code: new Map<string, PackageCode>([
        ["sguard", { chk: () => "SECRET_VAULT_VALUE_999" }],
        [
          "bag-b",
          {
            limit(g: CheckedGive) {
              spySeen.push(structuredClone(g));
              const before = sumWeight(g.before);
              const after = sumWeight(g.after);
              return after > 800 && after > before
                ? `spy-has-${after}`
                : undefined;
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["Start."]),
        keeper: scriptedModel([keep("t1")]),
        judge: silentJudge,
      },
    });
    expect(game.library.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    expect(await game.agree(game.pending())).toEqual({ ok: true });
    await (
      await game.start()
    ).settled;
    spySeen.length = 0;

    const view = game.view();
    const rows = view.panels.find((p) => p.view === "shop#counter")!.rows;
    expect(rows.find((r) => r.item === "w#feed-spy")!.button).toEqual({
      text: "Go",
      refusal: "refused",
    });
    expect(
      rows.find((r) => r.item === "sguard#touch-secret-state")!.button,
    ).toEqual({
      text: "Go",
      refusal: "refused",
    });
    // Secret character was checked with `who` omitted (`!("who" in g)`).
    expect(spySeen.some((s) => !Object.hasOwn(s, "who"))).toBe(true);

    const pressSpy = await game.press({
      view: "shop#counter",
      item: "w#feed-spy",
    });
    const pressVault = await game.press({
      view: "shop#counter",
      item: "sguard#touch-secret-state",
    });
    expect(pressSpy).toEqual({ ok: false, refusal: "refused" });
    expect(pressVault).toEqual({ ok: false, refusal: "refused" });
    const serialized = JSON.stringify({ view, pressSpy, pressVault });
    expect(serialized).not.toContain("spy-has-");
    expect(serialized).not.toContain("SECRET_VAULT_VALUE_999");
    expect(serialized).not.toContain("w#spy");
  });

  it("acceptance #3: ctx.held & ctx.give enforce read/writes declarations, locked/secret/from:none rules, on: give checks, immediate condition chaining, and rollback on throw", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: lin, name: Lin, at: pier }",
        "  - { type: character, id: spy, name: Spy, at: pier, secret: true }",
        "  - { type: thing, id: ring, name: Ring, weight: 10, count: 999, stock: { mara: 1, pier: 2 } }",
        "  - { type: thing, id: crown, name: Crown, weight: 100, stock: { mara: 1 }, by: owner }",
        "  - { type: thing, id: secret-gem, name: Secret Gem, weight: 5, stock: { mara: 1 }, secret: true }",
        "  - { type: state, id: ever-held, value: false }",
        "  - type: trigger",
        "    id: saw-ring",
        "    when: { has: { who: player, thing: ring } }",
        "    repeat: once",
        "    do: [{ set: { ever-held: true } }]",
      ].join("\n"),
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "needs: [w]",
        "items:",
        "  - { type: thing, id: token, name: Token, weight: 2, stock: { 'w#mara': 2 }, by: owner }",
        "  - { type: thing, id: hidden-sigil, name: Hidden Sigil, weight: 1, stock: { 'w#mara': 1 }, secret: true }",
        "  - { type: thing, id: named-sigil, name: Named Sigil, weight: 1, stock: { 'w#mara': 1 }, secret: true }",
        "  - { type: runtime, id: no-read, description: d, function: noRead }",
        "  - { type: runtime, id: no-write, description: d, function: noWrite }",
        "  - { type: runtime, id: inspect, description: d, function: inspect, read: [thing, named-sigil] }",
        "  - { type: runtime, id: transfer, description: d, function: transfer, writes: [thing], input: { mode: text } }",
      ].join("\n"),
      "code/index.js": "",
    });
    const bag = makeBagPlugin("bag", 50);

    const lib = buildLibrary([world, plugin, bag.pkg], {
      code: new Map<string, PackageCode>([
        ["bag", bag.code],
        [
          "p",
          {
            noRead(_i: unknown, ctx: RuntimeContext) {
              return ctx.held(PLAYER);
            },
            noWrite(_i: unknown, ctx: RuntimeContext) {
              return ctx.give(
                [{ thing: "w#ring", from: "w#mara", to: PLAYER }],
                "x",
              );
            },
            inspect(_i: unknown, ctx: RuntimeContext) {
              const maraHeld = ctx.held("w#mara");
              const pierHeld = ctx.held("w#pier");
              // Mutate returned copy to verify isolation.
              (maraHeld as unknown[]).push({ fake: true });
              return {
                maraIds: ctx.held("w#mara").map((x) => [x.ref, x.count]),
                ringWeightAndCount: ctx
                  .held("w#mara")
                  .find((x) => x.ref === "w#ring"),
                pierIds: pierHeld.map((x) => [x.ref, x.count]),
                spyHeld: ctx.held("w#spy"),
                ghostHeld: ctx.held("w#nobody"),
              };
            },
            transfer({ mode }: { mode: string }, ctx: RuntimeContext) {
              if (mode === "rules") {
                return {
                  foreignLocked: ctx.give(
                    [{ thing: "w#crown", from: "w#mara", to: PLAYER }],
                    "steal",
                  ),
                  foreignSecret: ctx.give(
                    [{ thing: "w#secret-gem", from: "w#mara", to: PLAYER }],
                    "peek",
                  ),
                  foreignSpy: ctx.give(
                    [{ thing: "w#ring", from: "w#mara", to: "w#spy" }],
                    "hand",
                  ),
                  foreignFromNone: ctx.give(
                    [{ thing: "w#ring", from: "none", to: PLAYER }],
                    "conjure",
                  ),
                  ownFromNone: ctx.give(
                    [{ thing: "token", from: "none", to: PLAYER, count: 2 }],
                    "mint",
                  ),
                  ownLocked: ctx.give(
                    [{ thing: "token", from: "w#mara", to: PLAYER, count: 1 }],
                    "grant",
                  ),
                  ownSecretShort: ctx.give(
                    [
                      {
                        thing: "hidden-sigil",
                        from: "w#mara",
                        to: PLAYER,
                        count: 9,
                      },
                    ],
                    "too many",
                  ),
                  mixedShort: ctx.give(
                    [
                      { thing: "w#ring", from: "w#mara", to: PLAYER, count: 9 },
                      {
                        thing: "hidden-sigil",
                        from: "w#mara",
                        to: PLAYER,
                        count: 1,
                      },
                    ],
                    "too many, with a secret",
                  ),
                  publicShort: ctx.give(
                    [{ thing: "w#ring", from: "w#mara", to: PLAYER, count: 9 }],
                    "too many",
                  ),
                  ownSecret: ctx.give(
                    [
                      {
                        thing: "hidden-sigil",
                        from: "w#mara",
                        to: PLAYER,
                        count: 1,
                      },
                    ],
                    "bestow",
                  ),
                  checkRefused: ctx.give(
                    [
                      {
                        thing: "token",
                        from: "none",
                        to: PLAYER,
                        count: 100,
                      },
                    ],
                    "too many tokens",
                  ),
                };
              }
              // Pass-through ring: mara -> player, then player -> lin.
              const r1 = ctx.give(
                [{ thing: "w#ring", from: "w#mara", to: PLAYER }],
                "hand to player",
              );
              const r2 = ctx.give(
                [{ thing: "w#ring", from: PLAYER, to: "w#lin" }],
                "pass to lin",
              );
              if (mode === "rollback") throw new Error("abort after chain");
              return { r1, r2 };
            },
          },
        ],
      ]),
    });
    expect(lib.problems).toEqual([]);

    const env = { random: () => 0.5, codeMs: 5_000 };

    // 1. Missing read / writes declarations throw naming the field to add.
    const dErr = new Draft(lib, foldLog([]), 1);
    expect(
      await invokeCallRuntime(
        dErr,
        lib.runtimes.get("p#no-read")!,
        { kind: "host" },
        {},
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(
      await invokeCallRuntime(
        dErr,
        lib.runtimes.get("p#no-write")!,
        { kind: "host" },
        {},
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(dErr.problems[0]!.message).toContain('add "thing" to "read"');
    expect(dErr.problems[1]!.message).toContain('add "thing" to "writes"');

    // 2. ctx.held returns YAML-shaped copies (kernel `count` wins over author `count: 999`),
    //    shows named own secret, hides foreign/unnamed secrets, and returns [] for hidden/missing holders.
    const dInspect = new Draft(lib, foldLog([]), 1);
    const inspected = await invokeCallRuntime(
      dInspect,
      lib.runtimes.get("p#inspect")!,
      { kind: "host" },
      {},
      env,
    );
    expect("output" in inspected).toBe(true);
    const out = (inspected as { output: Record<string, Json> }).output;
    expect(out.maraIds).toEqual([
      ["p#named-sigil", 1],
      ["p#token", 2],
      ["w#crown", 1],
      ["w#ring", 1],
    ]);
    expect(out.ringWeightAndCount).toMatchObject({
      ref: "w#ring",
      weight: 10,
      count: 1,
    });
    expect(out.pierIds).toEqual([["w#ring", 2]]);
    expect(out.spyHeld).toEqual([]);
    expect(out.ghostHeld).toEqual([]);

    // 3. ctx.give permission boundaries & on: give refusal return value.
    const dRules = new Draft(lib, foldLog([]), 1);
    const rulesRes = await invokeCallRuntime(
      dRules,
      lib.runtimes.get("p#transfer")!,
      { kind: "host" },
      { mode: "rules" },
      env,
    );
    expect("output" in rulesRes).toBe(true);
    const rOut = (rulesRes as { output: Record<string, Json> }).output;
    expect(String(rOut.foreignLocked)).toContain("locked");
    expect(String(rOut.foreignSecret)).toContain(
      'unknown thing "w#secret-gem"',
    );
    expect(String(rOut.foreignSpy)).toContain('unknown holder "w#spy"');
    expect(String(rOut.foreignFromNone)).toContain("only allowed for things");
    expect(rOut.ownFromNone).toBeUndefined();
    expect(rOut.ownLocked).toBeUndefined();
    expect(rOut.ownSecretShort).toBe("change was refused");
    expect(rOut.mixedShort).toBe("change was refused");
    expect(rOut.publicShort).toBe("Mara (w#mara) is short 8 of Ring (w#ring)");
    expect(rOut.ownSecret).toBeUndefined();
    expect(String(rOut.checkRefused)).toContain("背带撑不住");
    expect(
      thingCount(lib.items.get("p#token") as ThingItem, PLAYER, dRules.state),
    ).toBe(3);

    // 4. Pass-through ring inside one function: rollback discards BOTH gives and chained trigger!
    const dRoll = new Draft(lib, foldLog([]), 1);
    expect(
      await invokeCallRuntime(
        dRoll,
        lib.runtimes.get("p#transfer")!,
        { kind: "host" },
        { mode: "rollback" },
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(dRoll.state.values.get("w#ever-held")).toBeUndefined();
    expect(
      thingCount(lib.items.get("w#ring") as ThingItem, "w#mara", dRoll.state),
    ).toBe(1);

    // 5. Same pass-through ring succeeding: "player ever held ring" fires immediately in between!
    const dChain = new Draft(lib, foldLog([]), 1);
    const chainRes = await invokeCallRuntime(
      dChain,
      lib.runtimes.get("p#transfer")!,
      { kind: "host" },
      { mode: "pass" },
      env,
    );
    expect(chainRes).toEqual({ output: {} });
    expect(dChain.state.values.get("w#ever-held")).toBe(true);
    expect(
      thingCount(lib.items.get("w#ring") as ThingItem, PLAYER, dChain.state),
    ).toBe(0);
    expect(
      thingCount(lib.items.get("w#ring") as ThingItem, "w#lin", dChain.state),
    ).toBe(1);
  });

  it("acceptance #9: post-story after runtime transfers are narrated next turn without host or keeper double-recording, while pre-story call transfers stay in the same turn", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { mara: 20 } }",
        "  - { type: thing, id: pebble, name: Pebble, stock: { mara: 5 } }",
      ].join("\n"),
    });
    const stipend = pack({
      "package.yaml": [
        "kind: plugin",
        "id: stipend",
        "needs: [w]",
        "items:",
        "  - { type: runtime, id: pay, at: after, function: pay, writes: [thing] }",
        "  - { type: runtime, id: hand-pebble, description: Give 1 pebble now, function: handPebble, writes: [thing] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const host = scriptedModel([
      // Turn 1: call runtime gives 1 pebble before story -> narrated this turn, NOT next turn!
      { toolCalls: [{ name: "hand-pebble", input: {} }] },
      "Mara hands you a pebble.",
      // Turn 2: host tries re-recording the 5 coins that `after` already gave after Turn 1 -> refused!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "coin", from: "mara", to: PLAYER, count: 5 }],
              why: "stipend",
            },
          },
        ],
      },
      "Mara hands you 5 coins.",
    ]);
    const keeper = scriptedModel([
      keep("Turn 1."),
      // Turn 2 keeper also tries recording the 5 coins -> dismissed!
      keep("Turn 2.", {
        gives: [
          { thing: "coin", from: "mara", to: PLAYER, count: 5, why: "stipend" },
        ],
      }),
    ]);

    const game = await openGame({
      id: "acc-9-after-give",
      packages: [world, stipend],
      code: new Map<string, PackageCode>([
        [
          "stipend",
          {
            pay(_i: unknown, ctx: RuntimeContext) {
              if (ctx.turn === 1) {
                ctx.give(
                  [{ thing: "w#coin", from: "w#mara", to: PLAYER, count: 5 }],
                  "daily stipend",
                );
              }
            },
            handPebble(_i: unknown, ctx: RuntimeContext) {
              ctx.give(
                [{ thing: "w#pebble", from: "w#mara", to: PLAYER, count: 1 }],
                "keepsake",
              );
              return { ok: true };
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
    });
    await game.agree(game.pending());

    await (
      await game.start()
    ).settled;
    // Same-turn tool follow-up showed the pebble; after Turn 1, player holds 1 pebble + 5 coins.
    const turn1ToolReply = host.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(turn1ToolReply).toContain("Pebble (w#pebble) x1");
    expect(
      Object.fromEntries(game.view().things.map((t) => [t.thing.id, t.count])),
    ).toEqual({ coin: 5, pebble: 1 });

    await (
      await game.play([{ text: "next" }])
    ).settled;
    // Turn 2 host prompt `# Must happen` announces the 5 coins, NOT the earlier pebble!
    const turn2HostPrompt = host.requests[2]!.messages.at(-1)!.text;
    expect(turn2HostPrompt).toContain("# Must happen");
    expect(turn2HostPrompt).toContain("Coin (w#coin) x5");
    expect(turn2HostPrompt).not.toContain("gave Pebble (w#pebble)");
    // Turn 2 host give was refused!
    const turn2HostGiveReply = host.requests[3]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(turn2HostGiveReply).toContain(
      "already took effect after the previous story",
    );
    // Turn 2 keeper saw the 5 coins in `# Already recorded`, and its repeat was dismissed!
    const turn2KeeperPrompt = keeper.requests[1]!.messages.at(-1)!.text;
    expect(turn2KeeperPrompt).toContain("Turn 1: give w#coin x5");
    // Still 5 coins, never 10 or 15!
    expect(game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      5,
    );
  });

  it("acceptance #10: keeper commits gives atomically (3-party trade & event/reward bundle), permanently dismisses give & state check refusals without retry, tells host next turn, and hides secret-character overweight reasons", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: lin, name: Lin, at: pier }",
        "  - { type: character, id: courier, name: Secret Courier, at: pier, secret: true }",
        "  - { type: thing, id: pack, name: Luggage, weight: 985, stock: { player: 1 } }",
        "  - { type: thing, id: coin, name: Coin, weight: 5, stock: { player: 3, mara: 5 } }",
        "  - { type: thing, id: arrow, name: Arrow, weight: 50, stock: { lin: 2, player: 1 } }",
        "  - { type: thing, id: cargo, name: Cargo, weight: 990, stock: { courier: 1 } }",
        "  - { type: offer, id: lin-gift, name: Lin Gift, deal: Lin gives player 1 arrow }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: lin-gift",
        "    field: deal",
        "    sentence: Lin gives player 1 arrow",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - { give: { thing: arrow, from: lin, to: player, count: 1 } }",
      ].join("\n"),
    });
    const shop = pack({
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
      ].join("\n"),
    });
    const bag = makeBagPlugin("bag", 1000, { allPeople: true });
    const scorePkg = pack({
      "package.yaml": [
        "kind: plugin",
        "id: scorepkg",
        "items:",
        "  - { type: state, id: score, name: Score, value: 0 }",
        "  - { type: runtime, id: cap, at: check, on: score, function: cap }",
      ].join("\n"),
      "code/index.js": "",
    });

    // 1. 3-party trade in keeper: pay 3 coins (player -> mara) + receive 1 arrow (lin -> player, net 1085g -> refused!).
    //    Wait: use an uncluttered world without the lin-gift effect for the backpack check test, and test the effect bundle separately.
    const worldTrade = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: lin, name: Lin, at: pier }",
        "  - { type: character, id: courier, name: Secret Courier, at: pier, secret: true }",
        "  - { type: thing, id: pack, name: Luggage, weight: 985, stock: { player: 1 } }",
        "  - { type: thing, id: coin, name: Coin, weight: 5, stock: { player: 3 } }",
        "  - { type: thing, id: arrow, name: Arrow, weight: 50, stock: { lin: 2 } }",
        "  - { type: thing, id: cargo, name: Cargo, weight: 990, stock: { courier: 1 } }",
      ].join("\n"),
    });

    const host = scriptedModel([
      "Turn 1: you paid Mara 3 coins and took an arrow from Lin, and gained 7 score.",
      // Turn 2: host tries handing an arrow to the secret courier (990 + 50 = 1040g > 1000g) -> generic refusal!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "arrow", from: "lin", to: "courier", count: 1 }],
              why: "secret delivery",
            },
          },
        ],
      },
      "Turn 2 story.",
    ]);
    const keeper = scriptedModel([
      // Round 1: 3-party trade (refused by bag) + score +7 (refused by score cap) -> BOTH dismissed, NO round 2!
      keep("Paid Mara and took arrow; score +7.", {
        changes: [{ state: "scorepkg#score", add: 7, why: "big win" }],
        gives: [
          { thing: "coin", from: PLAYER, to: "mara", count: 3, why: "pay" },
          { thing: "arrow", from: "lin", to: PLAYER, count: 1, why: "goods" },
        ],
      }),
      // Turn 2 keeper:
      keep("Turn 2."),
    ]);

    const game = await openGame({
      id: "acc-10-keeper",
      packages: [worldTrade, bag.pkg, scorePkg],
      code: new Map<string, PackageCode>([
        ["bag", bag.code],
        [
          "scorepkg",
          {
            cap: ({ after }: GuardedChange) =>
              typeof after === "number" && after > 5
                ? "score cap is 5"
                : undefined,
          },
        ],
      ]),
      store: memoryStore(),
      models: { host, keeper, judge: silentJudge },
    });
    await game.agree(game.pending());
    await (
      await game.start()
    ).settled;

    // Neither payment (3 coins) nor arrow nor score (+7) was recorded, and keeper took ONLY 1 call (no retry)!
    expect(keeper.requests).toHaveLength(1);
    expect(
      Object.fromEntries(game.view().things.map((t) => [t.thing.id, t.count])),
    ).toEqual({ coin: 3, pack: 1 });
    expect(game.view().values["scorepkg#score"]).toBe(0);

    // Turn 2: host prompt receives BOTH unrecorded notices (one for the 3-party exchange, one for score),
    // and host trying to hand an arrow to secret courier gets ONLY generic "change was refused"!
    await (
      await game.play([{ text: "next" }])
    ).settled;
    const turn2HostMsg = host.requests[1]!.messages.at(-1)!.text;
    expect(turn2HostMsg).toContain("背带撑不住 1035 克");
    expect(turn2HostMsg).toContain("Coin (w#coin) x3");
    expect(turn2HostMsg).toContain("Arrow (w#arrow) x1");
    expect(turn2HostMsg).toContain("score cap is 5");
    const secretCourierReply = host.requests[2]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(secretCourierReply).toBe("Refused: change was refused");

    // 2. Even if another typo forces a Round 2 correction, keeper STILL cannot sneak in a smaller score (+5)
    //    or retry a check-refused transfer!
    const keeperRetry = scriptedModel([
      keep("Turn 1.", {
        changes: [
          { state: "scorepkg#score", add: 7, why: "big win" },
          { set: 1, why: "forces round 2" },
        ],
        gives: [
          { thing: "coin", from: PLAYER, to: "mara", count: 3, why: "pay" },
          { thing: "arrow", from: "lin", to: PLAYER, count: 1, why: "goods" },
        ],
      }),
      keep("Try smaller.", {
        changes: [{ state: "scorepkg#score", add: 5, why: "smaller win" }],
        gives: [
          { thing: "coin", from: PLAYER, to: "mara", count: 1, why: "smaller" },
        ],
      }),
    ]);
    const gameRetry = await openGame({
      id: "acc-10-no-sneak",
      packages: [worldTrade, bag.pkg, scorePkg],
      code: new Map<string, PackageCode>([
        ["bag", bag.code],
        [
          "scorepkg",
          {
            cap: ({ after }: GuardedChange) =>
              typeof after === "number" && after > 5
                ? "score cap is 5"
                : undefined,
          },
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["Story."]),
        keeper: keeperRetry,
        judge: silentJudge,
      },
    });
    await gameRetry.agree(gameRetry.pending());
    await (
      await gameRetry.start()
    ).settled;
    expect(gameRetry.view().values["scorepkg#score"]).toBe(0);
    expect(
      gameRetry.view().things.find((t) => t.thing.id === "coin")?.count,
    ).toBe(3);

    // 3. Payment bundled with an effect-matched reward in ONE record call -> payment is NOT deducted alone,
    //    a correction round cannot sneak in a smaller amount, and the host hears of it (no step to settle here).
    const bundleHost = scriptedModel(["Story.", "Turn 2 story."]);
    const bundleGives = (coins: number) => [
      { thing: "coin", from: PLAYER, to: "mara", count: coins, why: "pay" },
      { thing: "arrow", from: "lin", to: PLAYER, count: 1, why: "gift" },
    ];
    const bundleKeeper = scriptedModel([
      keep("Paid Mara and got Lin's arrow.", {
        changes: [{ set: 1, why: "forces round 2" }],
        gives: bundleGives(3),
      }),
      keep("Try smaller.", { gives: bundleGives(1).slice(0, 1) }),
      keep("Turn 2."),
    ]);
    const gameBundle = await openGame({
      id: "acc-10-effect-bundle",
      packages: [world, shop],
      store: memoryStore(),
      models: { host: bundleHost, keeper: bundleKeeper, judge: silentJudge },
    });
    await (
      await gameBundle.start()
    ).settled;
    expect(bundleKeeper.requests).toHaveLength(2);
    const bundleCounts = () =>
      Object.fromEntries(
        gameBundle.view().things.map((t) => [t.thing.id, t.count]),
      );
    expect(bundleCounts()).toEqual({ pack: 1, coin: 3, arrow: 1 });
    await (
      await gameBundle.play([{ text: "next" }])
    ).settled;
    expect(bundleHost.requests[1]!.messages.at(-1)!.text).toContain(
      "The story described player gave Coin (w#coin) x3 to Mara (w#mara); Lin (w#lin) gave Arrow (w#arrow) x1 to player, but it was not recorded because: only Lin Gift (w#lin-gift) can carry out this exchange.",
    );
  });

  it("judges secrecy by what was public before the effect: a reveal in the same refused effect leaks nothing, neither to the check nor to the player", async () => {
    const seen: (CheckedGive | GuardedChange)[] = [];
    const guard = pack({
      "package.yaml": [
        "kind: plugin",
        "id: guard",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: counter, list: offer, show: [name, deal], button: { text: Go, apply: deal } }",
        "  - { type: character, id: heir, name: Hidden Heir, secret: true }",
        "  - { type: state, id: mood, name: Mood, each: character, value: 0 }",
        "  - { type: runtime, id: gate, at: check, on: give, function: deny }",
        "  - { type: runtime, id: calm, at: check, on: mood, function: deny }",
      ].join("\n"),
      "code/index.js": "",
    });
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: character, id: spy, name: Hidden Heir, secret: true }",
        "  - { type: thing, id: relic, name: Hidden Grail, stock: { spy: 1 }, secret: true }",
        "  - { type: offer, id: box, name: Box, deal: Open it }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: box",
        "    field: deal",
        "    sentence: Open it",
        "    confirmed: true",
        "    effect:",
        "      repeat: once",
        "      do:",
        "        - { reveal: relic }",
        "        - { reveal: spy }",
        "        - { give: { thing: relic, from: spy, to: player } }",
      ].join("\n"),
    });
    const game = await openGame({
      id: "reveal-then-refused",
      packages: [world, guard],
      code: new Map([
        [
          "guard",
          {
            deny(input: CheckedGive | GuardedChange) {
              seen.push(input);
              return `no: ${JSON.stringify(input)}`;
            },
          } as PackageCode,
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel(["Story."]),
        keeper: scriptedModel([keep("Turn 1.")]),
        judge: silentJudge,
      },
    });
    expect(game.library.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    expect(game.library.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    expect(await game.agree(game.pending())).toEqual({ ok: true });
    await (
      await game.start()
    ).settled;

    expect(game.view().panels[0]!.rows[0]!.button).toEqual({
      text: "Go",
      refusal: "refused",
    });
    expect(await game.press({ view: "guard#counter", item: "w#box" })).toEqual({
      ok: false,
      refusal: "refused",
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(JSON.stringify(seen)).not.toMatch(/spy|relic|Hidden/);

    // The same for a check on a state of somebody who was secret.
    const mood = executeActionBatch(
      new Draft(game.library, foldLog([])),
      [
        { kind: "reveal", item: "guard#heir" },
        { kind: "add", state: "guard#mood[guard#heir]", value: 1 },
      ],
      { actor: { kind: "trigger", ref: "guard#any" }, why: "test" },
    );
    expect(mood).toMatchObject({ ok: false, reason: "change was refused" });

    // And for a shortage of what the effect itself reveals.
    const short = executeActionBatch(
      new Draft(game.library, foldLog([])),
      [
        { kind: "reveal", item: "w#relic" },
        { kind: "reveal", item: "w#spy" },
        { kind: "give", thing: "w#relic", from: "w#spy", to: PLAYER, count: 9 },
      ],
      { actor: { kind: "trigger", ref: "w#any" }, why: "test" },
    );
    expect(short).toMatchObject({ ok: false, kind: "lacking" });
    expect(short).not.toHaveProperty("publicReason");
  });

  it("tells the host of an effect on a secret item without asking for it in the story", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: offer, id: box, name: Hidden Traitor, secret: true, deal: Report to Lin }",
        "  - { type: offer, id: stall, name: Stall, deal: Open }",
        "  - { type: state, id: tally, secret: true, value: 0 }",
        "  - { type: runtime, id: behind, at: after, function: behind, read: [box], writes: [offer] }",
      ].join("\n"),
      "code/index.js": "",
      "covel.lock.yaml": [
        "effects:",
        ...[
          ["box", "Report to Lin"],
          ["stall", "Open"],
        ].flatMap(([item, sentence]) => [
          `  - item: ${item}`,
          "    field: deal",
          `    sentence: ${sentence}`,
          "    confirmed: true",
          "    effect: { repeat: once, do: [{ add: { tally: 1 } }] }",
        ]),
      ].join("\n"),
    });
    const host = scriptedModel(["Story.", "Turn 2 story."]);
    const game = await openGame({
      id: "secret-effect",
      packages: [
        pack({
          "package.yaml":
            "kind: world\nid: w\nstart: pier\nitems:\n  - { type: place, id: pier }",
        }),
        plugin,
      ],
      code: new Map([
        [
          "p",
          {
            behind(_: unknown, ctx: RuntimeContext) {
              if (ctx.turn > 1) return;
              expect(ctx.apply("box", "deal")).toBeUndefined();
              expect(ctx.apply("stall", "deal")).toBeUndefined();
            },
          } as PackageCode,
        ],
      ]),
      store: memoryStore(),
      models: {
        host,
        keeper: scriptedModel([keep("Turn 1."), keep("Turn 2.")]),
        judge: silentJudge,
      },
    });
    await game.agree(game.pending());
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "next" }])
    ).settled;
    const sections = host.requests[1]!.messages.at(-1)!.text.split("\n\n");
    const under = (title: string) =>
      sections.find((s) => s.startsWith(`# ${title}\n`)) ?? "";
    expect(under("Must happen")).toContain("Effect took effect for p#stall");
    expect(under("Must happen")).not.toMatch(/box|Traitor|Report/);
    expect(under("Happened unseen")).toContain("p#box.deal");
    expect(under("Happened unseen")).not.toContain("p#stall");
  });

  it("acceptance #12: bad on: give check return/throw/Promise refuses writes, records author problems (including on panel press), and hides internal error text from players", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { mara: 5 } }",
        "  - { type: offer, id: tip, name: Tip, deal: Mara gives player 1 coin }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        "  - item: tip",
        "    field: deal",
        "    sentence: Mara gives player 1 coin",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - { give: { thing: coin, from: mara, to: player, count: 1 } }",
      ].join("\n"),
    });
    const shop = pack({
      "package.yaml": [
        "kind: plugin",
        "id: shop",
        "items:",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: counter, name: Counter, list: offer, show: [name, deal], button: { text: Take, apply: deal } }",
      ].join("\n"),
    });
    const badBag = pack({
      "package.yaml": [
        "kind: plugin",
        "id: badbag",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });

    const badChecks: readonly [string, () => unknown][] = [
      [
        "throw",
        () => {
          throw new Error("boom");
        },
      ],
      ["resolved promise", () => Promise.resolve(undefined)],
      ["rejected promise", () => Promise.reject(new Error("late boom"))],
      ["number", () => 7],
      ["empty string", () => ""],
      ["whitespace string", () => "   "],
    ];

    for (const [label, limit] of badChecks) {
      const game = await openGame({
        id: `acc-12-${label.replaceAll(" ", "-")}`,
        packages: [world, shop, badBag],
        code: new Map<string, PackageCode>([["badbag", { limit }]]),
        store: memoryStore(),
        models: {
          host: scriptedModel(["Start.", "Next."]),
          keeper: scriptedModel([keep("t1"), keep("t2")]),
          judge: silentJudge,
        },
      });
      await game.agree(game.pending());
      await (
        await game.start()
      ).settled;
      const btn = game.view().panels.find((p) => p.view === "shop#counter")!
        .rows[0]!.button;
      // Player sees generic refusal (NO `reason` exposing internal failure message).
      expect(btn, label).toEqual({ text: "Take", refusal: "refused" });
      const pressed = await game.press({
        view: "shop#counter",
        item: "w#tip",
      });
      expect(pressed, label).toEqual({ ok: false, refusal: "refused" });
      // Author receives the error on the next turn via recovered problems!
      const nextSettled = await (await game.play([{ text: "go" }])).settled;
      expect(
        nextSettled.problems.some(
          (p) => p.level === "error" && p.package === "badbag",
        ),
        label,
      ).toBe(true);
    }
  });
});

describe("runtime contract section 2, 5 & 9: ctx.apply, at: player buttons, list-state panels, and after events", () => {
  const settleEvents = (...events: string[]) => ({
    toolCalls: [
      {
        name: "settle",
        input: { events: events.map((event) => ({ event })), held: [] },
      },
    ],
  });

  it("checks when just before each after run and retains steps until the condition holds", async () => {
    const world = pack({
      "package.yaml": `kind: world
id: w
start: pier
items:
  - { type: place, id: pier, name: Pier }
  - { type: quest, id: lens, steps: [Find the lens] }`,
    });
    const tracker = pack({
      "package.yaml": `kind: plugin
id: tracker
items:
  - { type: type, id: quest, fields: { steps: [event] } }
  - { type: state, id: ready, kind: flag, secret: true, by: owner }
  - { type: runtime, id: enable, at: after, when: { turn: 2 }, function: enable, writes: [ready] }
  - { type: runtime, id: watch, at: after, when: { not: { ready: false } }, function: watch, read: [quest] }`,
      "code/index.js": "",
    });
    const seen: [number, string[]][] = [];
    const code = {
      enable(_input: unknown, ctx: RuntimeContext) {
        ctx.change({ state: "ready", set: true, why: "ready" });
      },
      watch(input: { events: readonly AfterEvent[] }, ctx: RuntimeContext) {
        seen.push([ctx.turn, input.events.map((e) => e.item.ref)]);
      },
    };
    const game = await openGame({
      id: "after-when",
      packages: [world, tracker],
      code: new Map([["tracker", code]]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          settleEvents("w#lens.steps.1"),
          "Found it.",
          "Wait.",
          "Wait again.",
        ]),
        keeper: scriptedModel([keep("one"), keep("two"), keep("three")]),
        judge: silentJudge,
      },
    });
    expect(game.library.problems).toEqual([]);
    await (
      await game.start()
    ).settled;
    expect(seen).toEqual([]);
    await (
      await game.play([{ text: "wait" }])
    ).settled;
    await (
      await game.play([{ text: "wait" }])
    ).settled;
    expect(seen).toEqual([
      [2, ["w#lens"]],
      [3, []],
    ]);
  });

  it("acceptance #7: delivers after events in order with retry on failure/crash/undo, skips uninstalled turns, holds secret steps until reveal, delivers summary-only steps next turn, and writes no empty delivered logs", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - type: quest",
        "    id: lens",
        "    name: Cracked Lens",
        "    steps: [See the crack, Tell Mara]",
        "  - type: quest",
        "    id: secret-q",
        "    name: Hidden Quest",
        "    secret: true",
        "    steps: [Find the clue, Confront Lin]",
        "  - type: quest",
        "    id: extra",
        "    name: Extra Quest",
        "    steps: [Ring the bell, Light the lamp]",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event] } }",
      ].join("\n"),
    });
    const tracker = pack({
      "package.yaml": [
        "kind: plugin",
        "id: tracker",
        "needs: [quests]",
        "items:",
        "  - { type: state, id: count, value: 0 }",
        "  - { type: runtime, id: track, at: after, function: track, read: [quest], writes: [count] }",
        "  - { type: runtime, id: peer, at: after, function: peer, read: [quest] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const extraRules = pack({
      "package.yaml": [
        "kind: plugin",
        "id: extra-rules",
        "items:",
        "  - { type: state, id: flag, value: 0 }",
        "  - { type: trigger, id: ping, when: { turn: 99 }, do: [{ set: { flag: 1 } }] }",
      ].join("\n"),
    });

    // 1. Fail on Turn 1 -> redelivered with Turn 2 in order; peer succeeds on Turn 1 so only track gets redelivered;
    //    Turn 3 empty events writes NO `delivered` event; secret quest held until revealed then both steps delivered together;
    //    undo to Turn 1 & replay Turn 2 redelivers Turn 2's steps cleanly.
    const seenTrack: { turn: number; events: readonly AfterEvent[] }[] = [];
    const seenPeer: { turn: number; events: readonly AfterEvent[] }[] = [];
    let failTrack = true;
    const store1 = memoryStore();
    const game1 = await openGame({
      id: "acc-7-retry-secret-undo",
      packages: [world, quests, tracker],
      code: new Map<string, PackageCode>([
        [
          "tracker",
          {
            track(
              input: { events: readonly AfterEvent[] },
              ctx: RuntimeContext,
            ) {
              seenTrack.push({
                turn: ctx.turn,
                events: structuredClone(input.events),
              });
              if (failTrack) throw new Error("temporary failure");
              if (input.events.length > 0) {
                ctx.change({
                  state: "count",
                  add: input.events.length,
                  why: "counted",
                });
              }
            },
            peer(
              input: { events: readonly AfterEvent[] },
              ctx: RuntimeContext,
            ) {
              seenPeer.push({
                turn: ctx.turn,
                events: structuredClone(input.events),
              });
            },
          },
        ],
      ]),
      store: store1,
      models: {
        host: scriptedModel([
          // Turn 1: lens step 1 + secret-q step 1 (secret-q stays secret!)
          settleEvents("w#lens.steps.1", "w#secret-q.steps.1"),
          "Turn 1 story.",
          // Turn 2: lens step 2 + secret-q step 2 (reveals secret-q!)
          settleEvents("w#lens.steps.2", "w#secret-q.steps.2"),
          "Turn 2 story.",
          // Turn 3: no steps
          settleEvents(),
          "Turn 3 story.",
          // Replayed Turn 2 after undo(1): lens step 2 only
          settleEvents("w#lens.steps.2"),
          "Replayed Turn 2.",
        ]),
        keeper: scriptedModel([
          keep("t1"),
          keep("t2"),
          keep("t3"),
          keep("t2-replay"),
        ]),
        judge: silentJudge,
      },
    });
    expect(await game1.agree(game1.pending())).toEqual({ ok: true });

    // Turn 1: track throws (no delivered written for track); peer succeeds (only lens.steps.1, NOT secret-q.steps.1!).
    await (
      await game1.start()
    ).settled;
    expect(seenPeer[0]!.events.map((e) => [e.item.ref, e.left])).toEqual([
      ["w#lens", 1],
    ]);
    expect(game1.view().values["tracker#count"]).toBe(0);
    const logAfterT1 = (await store1.read("acc-7-retry-secret-undo")).entries;
    expect(
      logAfterT1
        .filter((e) => e.event.type === "delivered")
        .map((e) => e.event),
    ).toEqual([
      { type: "delivered", runtime: "tracker#peer", steps: ["w#lens.steps.1"] },
    ]);

    // Turn 2: track now succeeds -> receives lens.steps.1, secret-q.steps.1, lens.steps.2, secret-q.steps.2 in exact log order!
    // Peer already received lens.steps.1, so peer gets secret-q.steps.1, lens.steps.2, secret-q.steps.2 (no duplicate!).
    failTrack = false;
    await (
      await game1.play([{ text: "continue" }])
    ).settled;
    expect(seenTrack[1]!.events.map((e) => [e.item.ref, e.left])).toEqual([
      ["w#lens", 1],
      ["w#secret-q", 1],
      ["w#lens", 0],
      ["w#secret-q", 0],
    ]);
    expect(seenPeer[1]!.events.map((e) => [e.item.ref, e.left])).toEqual([
      ["w#secret-q", 1],
      ["w#lens", 0],
      ["w#secret-q", 0],
    ]);
    expect(game1.view().values["tracker#count"]).toBe(4);

    // Turn 3: empty events -> both run, ZERO new `delivered` entries written!
    const deliveredBeforeT3 = (
      await store1.read("acc-7-retry-secret-undo")
    ).entries.filter((e) => e.event.type === "delivered").length;
    await (
      await game1.play([{ text: "quiet" }])
    ).settled;
    expect(seenTrack[2]!.events).toEqual([]);
    expect(seenPeer[2]!.events).toEqual([]);
    const deliveredAfterT3 = (
      await store1.read("acc-7-retry-secret-undo")
    ).entries.filter((e) => e.event.type === "delivered").length;
    expect(deliveredAfterT3).toBe(deliveredBeforeT3);

    // Undo back to Turn 1 (track's Turn 2 delivered + count are gone; peer's Turn 1 delivered stays!) and replay Turn 2!
    await game1.undo(1);
    expect(game1.view().values["tracker#count"]).toBe(0);
    await (
      await game1.play([{ text: "replay" }])
    ).settled;
    expect(seenTrack.at(-1)!.events.map((e) => [e.item.ref, e.left])).toEqual([
      ["w#lens", 1],
      ["w#lens", 0],
    ]);
    expect(seenPeer.at(-1)!.events.map((e) => [e.item.ref, e.left])).toEqual([
      ["w#lens", 0],
    ]);
    expect(game1.view().values["tracker#count"]).toBe(2);

    // 2. Crash on second store append (settle) -> reopen & settle delivers Turn 1 step ONCE (no duplicate, no loss),
    //    AND summary-only Turn 1 skips `after` while Turn 2 delivers Turn 1's recorded step!
    const baseStore2 = memoryStore();
    let failSecondAppend = true;
    let appendCount = 0;
    const flakyStore = {
      read: (id: string) => baseStore2.read(id),
      truncate: (id: string, rev: string, seq: number) =>
        baseStore2.truncate(id, rev, seq),
      append: async (
        id: string,
        rev: string,
        newEntries: Parameters<typeof baseStore2.append>[2],
      ) => {
        appendCount++;
        if (failSecondAppend && appendCount === 2) {
          throw new Error("disk full on settle");
        }
        return baseStore2.append(id, rev, newEntries);
      },
    };
    const crashSeen: [string, number][][] = [];
    const trackerCode = new Map<string, PackageCode>([
      [
        "tracker",
        {
          track(input: { events: readonly AfterEvent[] }) {
            crashSeen.push(input.events.map((e) => [e.item.ref, e.left]));
          },
          peer() {},
        },
      ],
    ]);
    const game2a = await openGame({
      id: "acc-7-crash",
      packages: [world, quests, tracker, extraRules],
      code: trackerCode,
      store: flakyStore,
      models: {
        host: scriptedModel([settleEvents("w#lens.steps.1"), "Turn 1 story."]),
        keeper: scriptedModel([keep("t1")]),
        judge: silentJudge,
      },
    });
    expect(await game2a.agree(game2a.pending())).toEqual({ ok: true });
    const sCrash = await (await game2a.start()).settled;
    expect(sCrash.ok).toBe(false);
    expect(crashSeen).toEqual([[["w#lens", 1]]]);

    // Reopen WITHOUT `extra-rules`: Turn 1 catches up as summary-only (`after` does NOT run on Turn 1!),
    // then Turn 2 runs normally and delivers Turn 1's recorded `w#lens.steps.1` + Turn 2's `w#lens.steps.2`!
    failSecondAppend = false;
    crashSeen.length = 0;
    const game2b = await openGame({
      id: "acc-7-crash",
      packages: [world, quests, tracker],
      code: trackerCode,
      store: flakyStore,
      models: {
        host: scriptedModel([settleEvents("w#lens.steps.2"), "Turn 2 story."]),
        keeper: scriptedModel([keep("t1-summary"), keep("t2")]),
        judge: silentJudge,
      },
    });
    await (
      await game2b.play([{ text: "go" }])
    ).settled;
    // `after` ran ONCE (only for Turn 2, NOT Turn 1 summary-only), receiving both steps cleanly!
    expect(crashSeen).toEqual([
      [
        ["w#lens", 1],
        ["w#lens", 0],
      ],
    ]);

    // 3. Uninstall tracker on Turn 2 while a step fires -> reinstall on Turn 3 -> Turn 2's step is NEVER delivered!
    const store3 = memoryStore();
    const unSeen: [string, number][][] = [];
    const extraLeft: unknown[] = [];
    const unCode = new Map<string, PackageCode>([
      [
        "tracker",
        {
          track(input: { events: readonly AfterEvent[] }, ctx: RuntimeContext) {
            unSeen.push(input.events.map((e) => [e.item.ref, e.left]));
            extraLeft.push(ctx.item("w#extra")?.left);
          },
          peer() {},
        },
      ],
    ]);
    const g3a = await openGame({
      id: "acc-7-uninstall",
      packages: [world, quests, tracker],
      code: unCode,
      store: store3,
      models: {
        host: scriptedModel(["Turn 1."]),
        keeper: scriptedModel([keep("t1")]),
        judge: silentJudge,
      },
    });
    expect(await g3a.agree(g3a.pending())).toEqual({ ok: true });
    await (
      await g3a.start()
    ).settled;
    expect(unSeen).toEqual([[]]);

    // Turn 2 without tracker: w#extra.steps.1 fires while tracker is uninstalled!
    const g3b = await openGame({
      id: "acc-7-uninstall",
      packages: [world, quests],
      store: store3,
      models: {
        host: scriptedModel([settleEvents("w#extra.steps.1"), "Turn 2."]),
        keeper: scriptedModel([keep("t2")]),
        judge: silentJudge,
      },
    });
    await (
      await g3b.play([{ text: "ring" }])
    ).settled;

    // Turn 3 with tracker reinstalled: w#extra.steps.2 fires -> ONLY step 2 (`left: 0`) is delivered, NOT step 1!
    const g3c = await openGame({
      id: "acc-7-uninstall",
      packages: [world, quests, tracker],
      code: unCode,
      store: store3,
      models: {
        host: scriptedModel([settleEvents("w#extra.steps.2"), "Turn 3."]),
        keeper: scriptedModel([keep("t3")]),
        judge: silentJudge,
      },
    });
    await (
      await g3c.play([{ text: "lamp" }])
    ).settled;
    expect(unSeen).toEqual([[], [["w#extra", 0]]]);
    // The item itself says how far it is, also for steps that are never delivered.
    expect(extraLeft).toEqual([2, 0]);
  });

  it("acceptance #8: at: player buttons are invisible to host, never dry-run on preview, record notices without writing state, roll back 0 bytes on throw/timeout, undo with last turn, prevent double-recording, and support list-state panels", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: coin, name: Coin, stock: { player: 2, mara: 10 } }",
        "  - { type: thing, id: tea, name: Tea, stock: { mara: 5 } }",
        "  - { type: goods, id: mug, name: Hot Tea, price: 3 }",
        "  - { type: goods, id: free-sample, name: Tea Sample, price: 0 }",
      ].join("\n"),
    });
    const stall = pack({
      "package.yaml": [
        "kind: plugin",
        "id: stall",
        "needs: [w]",
        "items:",
        "  - { type: type, id: goods, fields: { price: number } }",
        "  - { type: state, id: bought, value: 0 }",
        "  - { type: state, id: ledger, kind: list, value: [{ name: '开张', price: 0 }] }",
        "  - { type: runtime, id: buy, at: player, function: buy, read: [thing], writes: [bought, ledger, thing] }",
        "  - { type: view, id: shelf, name: 茶摊, list: goods, show: [name, price], button: { text: 购买, run: buy } }",
        "  - { type: view, id: history, name: 账本, list: ledger, show: [name, price] }",
      ].join("\n"),
      "code/index.js": "",
    });

    // Validation check: bad list-state views & bad button.run targets are rejected cleanly!
    const badViews = pack({
      "package.yaml": [
        "kind: plugin",
        "id: badv",
        "needs: [w, stall]",
        "items:",
        "  - { type: state, id: secret-list, kind: list, value: [], secret: true }",
        "  - { type: state, id: num-state, value: 1 }",
        "  - { type: state, id: char-list, kind: list, each: character, value: [] }",
        "  - { type: state, id: ok-list, kind: list, value: [] }",
        "  - { type: runtime, id: call-rt, description: d, function: f }",
        "  - { type: view, id: v-sec, list: secret-list, show: [a] }",
        "  - { type: view, id: v-num, list: num-state, show: [a] }",
        "  - { type: view, id: v-char, list: char-list, show: [a] }",
        "  - { type: view, id: v-foreign, list: 'stall#ledger', show: [name] }",
        "  - { type: view, id: v-btn, list: ok-list, show: [a], button: { text: x, run: call-rt } }",
        "  - { type: view, id: v-badrun, list: 'stall#goods', show: [name], button: { text: x, run: call-rt } }",
        "  - { type: view, id: v-missing, list: 'stall#goods', show: [name], button: { text: x, run: nope } }",
      ].join("\n"),
      "code/index.js": "",
    });
    const badLib = buildLibrary([world, stall, badViews], {
      code: new Map<string, PackageCode>([
        ["stall", { buy: () => undefined }],
        ["badv", { f: () => undefined }],
      ]),
    });
    const badErr = (id: string) =>
      badLib.problems.filter((p) => p.level === "error" && p.item === id);
    expect(badErr("v-sec")[0]?.message).toContain("secret");
    expect(badErr("v-num")[0]?.message).toContain('"list"');
    expect(badErr("v-char")[0]?.message).toContain("per character");
    expect(badErr("v-foreign")[0]?.message).toContain("list state of");
    expect(badErr("v-btn")[0]?.message).toContain('cannot have a "button"');
    expect(badErr("v-badrun")[0]?.message).toContain('requires "at: player"');
    expect(badErr("v-missing")[0]?.message).toContain("unknown player runtime");

    // Live game tests for Acceptance #8:
    let calls = 0;
    let mode: "normal" | "throw" | "timeout" = "normal";
    const store = memoryStore();
    const host = scriptedModel([
      // Turn 1: try calling `buy` and `look("buy")` -> host cannot see or call `at: player`!
      {
        toolCalls: [
          { name: "buy", input: {} },
          { name: "look", input: { ref: "stall#buy" } },
        ],
      },
      "开场。",
      // Turn 2: try re-recording the Tea that the button function gave -> refused!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "tea", from: "mara", to: PLAYER, count: 1 }],
              why: "dup",
            },
          },
        ],
      },
      "第二回合：你喝着刚拿到的热茶。",
      // Turn 3: after undo, normal quiet turn.
      "第三回合。",
    ]);
    const keeper = scriptedModel([
      keep("t1"),
      // Turn 2 keeper also tries recording the Tea from the button function -> dismissed!
      keep("t2", {
        gives: [
          { thing: "tea", from: "mara", to: PLAYER, count: 1, why: "dup" },
        ],
      }),
      keep("t3"),
    ]);

    const game = await openGame({
      id: "acc-8-player-btn",
      packages: [world, stall],
      code: new Map<string, PackageCode>([
        [
          "stall",
          {
            async buy(
              { item }: { item: { ref: string; name: string; price: number } },
              ctx: RuntimeContext,
            ) {
              calls++;
              if (mode === "throw") {
                ctx.change({ state: "bought", add: 1, why: "partial" });
                throw new Error("mid-flight crash");
              }
              if (mode === "timeout") {
                ctx.change({ state: "bought", add: 1, why: "slow" });
                await new Promise((r) => setTimeout(r, 120));
                return { notice: "too late" };
              }
              const coins =
                ctx.held(PLAYER).find((t) => t.ref === "w#coin")?.count ?? 0;
              if (coins < item.price) {
                return { notice: "钱不够" };
              }
              const err = ctx.give(
                [{ thing: "w#tea", from: "w#mara", to: PLAYER, count: 1 }],
                `bought ${item.name}`,
              );
              if (err) return { notice: err };
              ctx.change({ state: "bought", add: 1, why: "bought" });
              ctx.change({
                state: "ledger",
                push: { name: item.name, price: item.price },
                why: "record sale",
              });
              return {
                notice: `买到了 ${item.name}`,
                tell: `Player bought ${item.name} at the stall.`,
              };
            },
          },
        ],
      ]),
      store,
      limits: { codeMs: 30 },
      models: { host, keeper, judge: silentJudge },
    });
    await game.agree(game.pending());

    await (
      await game.start()
    ).settled;
    // Host never saw `buy` in system prompt or tools, and calling/looking it up failed!
    expect(host.requests[0]!.messages[0]!.text).not.toContain("stall#buy");
    expect(host.requests[0]!.tools.map((t) => t.name)).not.toContain("buy");
    const t1Replies = host.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(t1Replies[0]).toContain("unknown tool");
    expect(t1Replies[1]).toContain('unknown item "stall#buy"');

    // Rendering panels NEVER calls `buy`! And list-state panel renders rows without buttons!
    const view1 = game.view();
    expect(calls).toBe(0);
    const shelf = view1.panels.find((p) => p.view === "stall#shelf")!;
    expect(shelf.rows.map((r) => [r.item, r.button])).toEqual([
      ["w#mug", { text: "购买" }],
      ["w#free-sample", { text: "购买" }],
    ]);
    const history = view1.panels.find((p) => p.view === "stall#history")!;
    expect(history.rows).toEqual([
      {
        item: "stall#ledger[0]",
        name: "开张",
        cells: [
          { field: "name", kind: "value", value: "开张" },
          { field: "price", kind: "value", value: 0 },
        ],
      },
    ]);

    // 1. Throw after partial write -> refused, ZERO bytes written to store!
    const lenBeforeThrow = (await store.read("acc-8-player-btn")).entries
      .length;
    mode = "throw";
    expect(
      await game.press({ view: "stall#shelf", item: "w#free-sample" }),
    ).toEqual({ ok: false, refusal: "refused" });
    expect((await store.read("acc-8-player-btn")).entries).toHaveLength(
      lenBeforeThrow,
    );
    expect(game.view().values["stall#bought"]).toBe(0);

    // 2. Timeout after partial write -> refused, ZERO bytes written to store!
    mode = "timeout";
    expect(
      await game.press({ view: "stall#shelf", item: "w#free-sample" }),
    ).toEqual({ ok: false, refusal: "refused" });
    expect((await store.read("acc-8-player-btn")).entries).toHaveLength(
      lenBeforeThrow,
    );
    expect(game.view().values["stall#bought"]).toBe(0);

    // 3. Normal return `{ notice: "钱不够" }` -> ok, notice immediately recorded, balance unchanged!
    mode = "normal";
    expect(await game.press({ view: "stall#shelf", item: "w#mug" })).toEqual({
      ok: true,
    });
    expect(game.view().notices).toEqual([{ turn: 1, text: "钱不够" }]);
    expect(game.view().values["stall#bought"]).toBe(0);
    expect(game.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      2,
    );

    // 4. Successful button press -> writes tea, bought=1, ledger row, notice, tell at turn 1!
    expect(
      await game.press({ view: "stall#shelf", item: "w#free-sample" }),
    ).toEqual({ ok: true });
    expect(game.view().values["stall#bought"]).toBe(1);
    expect(game.view().things.find((t) => t.thing.id === "tea")?.count).toBe(1);
    expect(game.view().notices.at(-1)).toEqual({
      turn: 1,
      text: "买到了 Tea Sample",
    });
    expect(
      game.view().panels.find((p) => p.view === "stall#history")!.rows,
    ).toHaveLength(2);

    // Turn 2: host receives tell + tea transfer in `# Must happen`, host & keeper cannot double-record Tea!
    // Also recovered author errors from the earlier throw & timeout arrive on Turn 2!
    const t2Settled = await (await game.play([{ text: "继续" }])).settled;
    expect(
      t2Settled.problems.some(
        (p) => p.level === "error" && p.message.includes("mid-flight crash"),
      ),
    ).toBe(true);
    expect(
      t2Settled.problems.some(
        (p) => p.level === "error" && p.message.includes("timed out"),
      ),
    ).toBe(true);
    const t2HostPrompt = host.requests[2]!.messages.at(-1)!.text;
    expect(t2HostPrompt).toContain("Player bought Tea Sample at the stall.");
    expect(t2HostPrompt).toContain("Tea (w#tea) x1");
    const t2HostGiveReply = host.requests[3]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(t2HostGiveReply).toContain(
      "already took effect after the previous story",
    );
    expect(game.view().things.find((t) => t.thing.id === "tea")?.count).toBe(1);

    // Undo to Turn 0 rolls back Turn 1's button writes, notices, and list-state rows completely!
    await game.undo(0);
    expect(game.view().values["stall#bought"]).toBe(0);
    expect(
      game.view().things.find((t) => t.thing.id === "tea"),
    ).toBeUndefined();
    expect(game.view().notices).toEqual([]);
    expect(
      game.view().panels.find((p) => p.view === "stall#history")!.rows,
    ).toHaveLength(1);

    // 5. Unsettled turn -> panel button shows `refusal: "unsettled"` and `press()` returns `unsettled` without running `buy`!
    const unsettledStore = memoryStore();
    let failSettle = true;
    let uCalls = 0;
    const uGame = await openGame({
      id: "acc-8-unsettled",
      packages: [world, stall],
      code: new Map<string, PackageCode>([
        [
          "stall",
          {
            buy() {
              uCalls++;
              return { notice: "ran" };
            },
          },
        ],
      ]),
      store: {
        read: (id) => unsettledStore.read(id),
        truncate: (id, rev, seq) => unsettledStore.truncate(id, rev, seq),
        append: (id, rev, es) => {
          if (failSettle && es.some((e) => e.event.type === "settled")) {
            failSettle = false;
            return Promise.reject(new Error("settle failed"));
          }
          return unsettledStore.append(id, rev, es);
        },
      },
      models: {
        host: scriptedModel(["开场。", "二。"]),
        keeper: scriptedModel([keep("t1"), keep("t1-retry"), keep("t2")]),
        judge: silentJudge,
      },
    });
    await uGame.agree(uGame.pending());
    await (
      await uGame.start()
    ).settled;
    expect(
      uGame.view().panels.find((p) => p.view === "stall#shelf")!.rows[0]!
        .button,
    ).toEqual({ text: "购买", refusal: "unsettled" });
    expect(
      await uGame.press({ view: "stall#shelf", item: "w#free-sample" }),
    ).toEqual({ ok: false, refusal: "unsettled" });
    expect(uCalls).toBe(0);

    // 6. Stale press queued behind `play()` returns `stale` without calling `buy`!
    const playPromise = uGame.play([{ text: "next" }]);
    const staleRes = await uGame.press({
      view: "stall#shelf",
      item: "w#free-sample",
    });
    await (
      await playPromise
    ).settled;
    expect(staleRes).toEqual({ ok: false, refusal: "stale" });
    expect(uCalls).toBe(0);
  });

  it("acceptance #9 & #12: ctx.apply enforces writes declaration, runs with authoring package permissions, hides secret refusals, chains/rolls back, and races atomically with auto-reward and panel button", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: spy, name: Spy, at: pier, secret: true }",
        "  - { type: thing, id: coin, name: Coin, weight: 5, stock: { mara: 20 }, by: owner }",
        "  - { type: thing, id: secret-key, name: Secret Key, secret: true }",
        "  - { type: state, id: got-coin, value: false }",
        "  - { type: trigger, id: saw-coin, when: { has: { who: player, thing: coin, min: 5 } }, repeat: once, do: [{ set: { got-coin: true } }] }",
        "  - { type: quest, id: q1, name: Quest 1, steps: [Done 1], reward: Mara gives player 5 coins }",
        "  - { type: quest, id: q2, name: Quest 2, steps: [Done 2], reward: Mara gives player 5 coins }",
        "  - { type: quest, id: q3, name: Quest 3, steps: [Done 3], reward: Mara gives player 5 coins }",
        "  - { type: quest, id: secret-q, name: Secret Quest, secret: true, steps: [Secret step], reward: Mara gives player 5 coins }",
        "  - { type: offer, id: secret-lacking, name: Secret Lacking, deal: Spy gives player secret key }",
      ].join("\n"),
      "covel.lock.yaml": [
        "effects:",
        ...["q1", "q2", "q3", "secret-q"].map((id) =>
          [
            `  - item: ${id}`,
            "    field: reward",
            "    sentence: Mara gives player 5 coins",
            "    after: steps",
            "    confirmed: true",
            "    effect:",
            "      repeat: once",
            "      do:",
            "        - { give: { thing: coin, from: mara, to: player, count: 5 } }",
          ].join("\n"),
        ),
        "  - item: secret-lacking",
        "    field: deal",
        "    sentence: Spy gives player secret key",
        "    confirmed: true",
        "    effect:",
        "      repeat: many",
        "      do:",
        "        - { give: { thing: secret-key, from: spy, to: player, count: 1 } }",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ apply: reward }] }",
        "  - { type: view, id: board, name: Quests, list: quest, show: [name, steps, reward], button: { text: Claim, apply: reward } }",
      ].join("\n"),
    });
    const runner = pack({
      "package.yaml": [
        "kind: plugin",
        "id: runner",
        "needs: [quests]",
        "items:",
        "  - { type: runtime, id: no-decl, description: d, function: noDecl }",
        "  - { type: runtime, id: wrong-decl, description: d, function: wrongDecl, writes: [offer] }",
        "  - { type: runtime, id: applier, description: d, function: applier, writes: [quest, offer], input: { item: text, field: text, failAfter: { kind: flag, optional: true } } }",
      ].join("\n"),
      "code/index.js": "",
    });
    const bag = makeBagPlugin("bag", 10);

    const runnerCode: PackageCode = {
      noDecl(_i: unknown, ctx: RuntimeContext) {
        return ctx.apply("w#q1", "reward");
      },
      wrongDecl(_i: unknown, ctx: RuntimeContext) {
        return ctx.apply("w#q1", "reward");
      },
      applier(
        input: { item: string; field: string; failAfter?: boolean },
        ctx: RuntimeContext,
      ) {
        const res = ctx.apply(input.item, input.field);
        if (input.failAfter) throw new Error("rollback apply");
        return { res: res ?? null };
      },
    };
    const env = { random: () => 0.5, codeMs: 5_000 };

    // 1. Undeclared `ctx.apply` (neither any type nor the item's type) throws naming `writes` and the type!
    const lib = buildLibrary([world, quests, runner], {
      code: new Map([["runner", runnerCode]]),
    });
    expect(lib.problems).toEqual([]);
    const d1 = new Draft(lib, foldLog([]), 1);
    expect(
      await invokeCallRuntime(
        d1,
        lib.runtimes.get("runner#no-decl")!,
        { kind: "host" },
        {},
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(
      await invokeCallRuntime(
        d1,
        lib.runtimes.get("runner#wrong-decl")!,
        { kind: "host" },
        {},
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(d1.problems[0]!.message).toContain('"writes"');
    expect(d1.problems[0]!.message).toContain("quests#quest");
    expect(d1.problems[1]!.message).toContain('"writes"');
    expect(d1.problems[1]!.message).toContain("quests#quest");

    // 2. Foreign secret item and nonexistent item both return `unknown item ...` (never `undefined`, no leak!);
    //    secret shortfall inside effect returns generic "change was refused" (never names `spy` or `secret-key`)!
    const d2 = new Draft(lib, foldLog([]), 1);
    const secItemRes = await invokeCallRuntime(
      d2,
      lib.runtimes.get("runner#applier")!,
      { kind: "host" },
      { item: "w#secret-q", field: "reward" },
      env,
    );
    expect(secItemRes).toEqual({
      output: { res: 'unknown item "w#secret-q"' },
    });
    const missingRes = await invokeCallRuntime(
      d2,
      lib.runtimes.get("runner#applier")!,
      { kind: "host" },
      { item: "w#nope", field: "reward" },
      env,
    );
    expect(missingRes).toEqual({ output: { res: 'unknown item "w#nope"' } });
    const secLackRes = await invokeCallRuntime(
      d2,
      lib.runtimes.get("runner#applier")!,
      { kind: "host" },
      { item: "w#secret-lacking", field: "deal" },
      env,
    );
    expect(secLackRes).toEqual({ output: { res: "change was refused" } });

    // 3. Authoring package permissions (world's `by: owner` coins!) + immediate chaining + rollback on throw!
    const d3 = new Draft(lib, foldLog([]), 1);
    d3.push({ type: "trigger", trigger: "w#q1.steps.1", status: "fired" });
    // Rollback case first: apply runs, chains `got-coin`, then throws -> everything rolls back and q1 stays claimable!
    expect(
      await invokeCallRuntime(
        d3,
        lib.runtimes.get("runner#applier")!,
        { kind: "host" },
        { item: "w#q1", field: "reward", failAfter: true },
        env,
      ),
    ).toEqual({ error: "the runtime failed" });
    expect(d3.state.values.get("w#got-coin")).toBeUndefined();
    expect(
      thingCount(lib.items.get("w#coin") as ThingItem, PLAYER, d3.state),
    ).toBe(0);

    // Succeeding case: world's locked `coin` transfers, `saw-coin` chains immediately!
    expect(
      await invokeCallRuntime(
        d3,
        lib.runtimes.get("runner#applier")!,
        { kind: "host" },
        { item: "w#q1", field: "reward" },
        env,
      ),
    ).toEqual({ output: { res: null } });
    expect(d3.state.values.get("w#got-coin")).toBe(true);
    expect(
      thingCount(lib.items.get("w#coin") as ThingItem, PLAYER, d3.state),
    ).toBe(5);

    // 4. Public `on: give` check refusal is returned verbatim by `ctx.apply`!
    const libBag = buildLibrary([world, quests, runner, bag.pkg], {
      code: new Map([
        ["runner", runnerCode],
        ["bag", bag.code],
      ]),
    });
    const dBag = new Draft(libBag, foldLog([]), 1);
    dBag.push({ type: "trigger", trigger: "w#q1.steps.1", status: "fired" });
    expect(
      await invokeCallRuntime(
        dBag,
        libBag.runtimes.get("runner#applier")!,
        { kind: "host" },
        { item: "w#q1", field: "reward" },
        env,
      ),
    ).toEqual({ output: { res: "背带撑不住 25 克" } });

    // 5. Race between auto `each`, `ctx.apply`, and panel button on `repeat: once` effects: only the FIRST succeeds!
    //    - q1: auto `each` wins on settle -> `ctx.apply` and button get `used`!
    //    - q2: (without `each` auto-trigger) `ctx.apply` wins -> button gets `used`!
    //    - q3: (without `each` auto-trigger) button wins -> `ctx.apply` gets `used`!
    const questsNoAuto = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - { type: type, id: offer, fields: { deal: effect } }",
        "  - { type: view, id: board, name: Quests, list: quest, show: [name, steps, reward], button: { text: Claim, apply: reward } }",
      ].join("\n"),
    });

    // 5a: auto `each` wins q1!
    const gAuto = await openGame({
      id: "acc-9-auto-first",
      packages: [world, quests, runner],
      code: new Map([["runner", runnerCode]]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          settleEvents("w#q1.steps.1"),
          {
            toolCalls: [
              { name: "applier", input: { item: "w#q1", field: "reward" } },
            ],
          },
          "Turn 1.",
        ]),
        keeper: scriptedModel([keep("t1")]),
        judge: silentJudge,
      },
    });
    expect(await gAuto.agree(gAuto.pending())).toEqual({ ok: true });
    await (
      await gAuto.start()
    ).settled;
    expect(gAuto.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      5,
    );
    expect(await gAuto.press({ view: "quests#board", item: "w#q1" })).toEqual({
      ok: false,
      refusal: "used",
    });

    // 5b: `ctx.apply` wins q2, then button loses (`used`); button wins q3, then `ctx.apply` loses (`used`)!
    const hostRace = scriptedModel([
      settleEvents("w#q2.steps.1", "w#q3.steps.1"),
      {
        toolCalls: [
          { name: "applier", input: { item: "w#q2", field: "reward" } },
        ],
      },
      "Turn 1.",
      settleEvents(),
      {
        toolCalls: [
          { name: "applier", input: { item: "w#q3", field: "reward" } },
        ],
      },
      "Turn 2.",
    ]);
    const gRace = await openGame({
      id: "acc-9-apply-vs-btn",
      packages: [world, questsNoAuto, runner],
      code: new Map([["runner", runnerCode]]),
      store: memoryStore(),
      models: {
        host: hostRace,
        keeper: scriptedModel([keep("t1"), keep("t2")]),
        judge: silentJudge,
      },
    });
    await gRace.agree(gRace.pending());
    await (
      await gRace.start()
    ).settled;
    // q2 already claimed via ctx.apply (5 coins) -> button press fails with `used`!
    expect(await gRace.press({ view: "quests#board", item: "w#q2" })).toEqual({
      ok: false,
      refusal: "used",
    });
    // q3 claimed via button press (now 10 coins)!
    expect(await gRace.press({ view: "quests#board", item: "w#q3" })).toEqual({
      ok: true,
    });
    expect(gRace.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      10,
    );
    // Turn 2: ctx.apply tries q3 -> gets "already took effect once", still 10 coins!
    await (
      await gRace.play([{ text: "next" }])
    ).settled;
    const t2ApplyReply = hostRace.requests[5]!.messages.filter(
      (m) => m.role === "tool",
    ).at(-1)!.text;
    expect(JSON.parse(t2ApplyReply)).toEqual({
      res: "already took effect once",
    });
    expect(gRace.view().things.find((t) => t.thing.id === "coin")?.count).toBe(
      10,
    );
  });
});

describe("runtime Phase 2c (ctx.ask, creates, ctx.create, dynamic typed items, and freezing)", () => {
  it("acceptance #3: stranger combat plugin creates enemy + sword atomically through on: give checks, host create checks too, world stays untouched, and undo removes them", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: harbor",
        "name: Mist Harbor",
        "language: en",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier, text: Lighthouse keeper. }",
        "  - { type: thing, id: lamp, name: Lamp, weight: 300, stock: { player: 1 } }",
        "  - { type: thing, id: brick, name: Brick, weight: 500, stock: { player: 1, mara: 1 } }",
      ].join("\n"),
    });
    const worldSnapshot = JSON.stringify(world.items);
    const bag = makeBagPlugin("bag", 1000, { allPeople: true });

    const errors: Record<string, string> = {};
    const observed: { maraHp?: Json } = {};
    const combat = pack({
      "package.yaml": [
        "kind: plugin",
        "id: combat",
        "name: Combat",
        "items:",
        "  - { type: state, id: hp, value: 10, each: character }",
        "  - { type: runtime, id: encounter, description: Spawn enemy and loot., function: encounter, input: { mode: text }, read: [character], creates: [character, thing], writes: [thing] }",
        "  - { type: runtime, id: no_create, description: No creates., function: noCreate }",
        "  - { type: runtime, id: no_stock, description: No thing write., function: noStock, creates: [thing] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const combatCode: PackageCode = {
      encounter(input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        const mara = ctx.items("character").find((c) => c.name === "Mara");
        if (!mara) throw new Error("Mara not found");
        observed.maraHp = ctx.get(`hp[${mara.ref}]`);

        if (input.mode === "catch-and-retry") {
          const enemyRef = ctx.create({
            type: "character",
            id: "wolf",
            name: "Salt Wolf",
            at: String(mara.at),
            text: "Hungry for salt.",
          });
          let caught = "";
          try {
            ctx.create({
              type: "thing",
              id: "sword",
              name: "Heavy Sword",
              weight: 300,
              stock: { player: 1 },
            });
          } catch (err) {
            caught = err instanceof Error ? err.message : String(err);
          }
          // Sword was rolled back cleanly -> same ID "sword" can immediately be reused!
          const swordRef = ctx.create({
            type: "thing",
            id: "sword",
            name: "Light Sword",
            weight: 100,
            stock: { player: 1 },
          });
          return { enemyRef, swordRef, caught };
        }
        if (input.mode === "propagate-throw") {
          ctx.create({
            type: "character",
            id: "bear",
            name: "Fog Bear",
            at: String(mara.at),
          });
          // Uncaught throw rolls back BOTH bear and axe!
          ctx.create({
            type: "thing",
            id: "axe",
            name: "Heavy Axe",
            weight: 400,
            stock: { player: 1 },
          });
          return { ok: true };
        }
        if (input.mode === "multi-holder-refused") {
          // Player fits (800+100=900), Mara fails (500+600=1100 > 1000) -> NEITHER gets it & ID stays free!
          let caught = "";
          try {
            ctx.create({
              type: "thing",
              id: "crate",
              name: "Salt Crate",
              weight: 600,
              stock: { player: 1, [mara.ref]: 1 },
            });
          } catch (err) {
            caught = err instanceof Error ? err.message : String(err);
          }
          const retryRef = ctx.create({
            type: "thing",
            id: "crate",
            name: "Empty Crate",
            weight: 10,
          });
          return { caught, retryRef };
        }
        if (input.mode === "validation-errors") {
          for (const [k, entry] of [
            ["dup", { type: "character", id: "wolf", name: "Dup Wolf" }],
            ["acts", { type: "character", id: "x1", name: "X1", acts: "nope" }],
            ["secret", { type: "thing", id: "x2", name: "X2", secret: true }],
            ["by", { type: "thing", id: "x3", name: "X3", by: "owner" }],
            ["note", { type: "note", id: "x4", name: "X4", text: "Hi" }],
          ] as const) {
            try {
              ctx.create(entry as Readonly<Record<string, Json>>);
            } catch (err) {
              errors[k] = err instanceof Error ? err.message : String(err);
            }
          }
          return { checked: true };
        }
        return { ok: true };
      },
      noCreate(_input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        ctx.create({ type: "note", id: "n1", name: "Note", text: "Hi" });
        return null;
      },
      noStock(_input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        ctx.create({
          type: "thing",
          id: "t1",
          name: "Coin",
          stock: { player: 1 },
        });
        return null;
      },
    };

    // Undeclared creates & missing writes:[thing] for stock throw naming the missing field.
    const libCheck = buildLibrary([world, combat], {
      code: new Map([["combat", combatCode]]),
    });
    const dCheck = new Draft(libCheck, foldLog([]), 1);
    const rNoCreate = await invokeCallRuntime(
      dCheck,
      libCheck.runtimes.get("combat#no_create")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect("error" in rNoCreate).toBe(true);
    expect(dCheck.problems.at(-1)?.message).toContain('"creates"');

    const rNoStock = await invokeCallRuntime(
      dCheck,
      libCheck.runtimes.get("combat#no_stock")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect("error" in rNoStock).toBe(true);
    expect(dCheck.problems.at(-1)?.message).toContain('"writes"');

    // Full game flow: catch-and-retry, propagate-throw, multi-holder check, host create check, reopen, unload, undo!
    const store = memoryStore();
    const host = scriptedModel([
      "Opening.",
      {
        toolCalls: [
          { name: "encounter", input: { mode: "catch-and-retry" } },
          { name: "encounter", input: { mode: "propagate-throw" } },
          { name: "encounter", input: { mode: "multi-holder-refused" } },
          { name: "encounter", input: { mode: "validation-errors" } },
        ],
      },
      "Turn 2.",
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "thing",
              name: "Heavy Boulder",
              at: "player",
              count: 1,
              weight: 500,
            },
          },
          {
            name: "create",
            input: {
              type: "thing",
              name: "Light Pebble",
              at: "player",
              count: 1,
              weight: 50,
            },
          },
        ],
      },
      "Turn 3.",
    ]);
    const game = await openGame({
      id: "acc-3-combat",
      packages: [world, bag.pkg, combat],
      code: new Map([
        ["bag", bag.code],
        ["combat", combatCode],
      ]),
      store,
      models: {
        host,
        keeper: scriptedModel([keep("t1"), keep("t2"), keep("t3")]),
        judge: silentJudge,
      },
    });
    expect(game.library.problems.filter((p) => p.level === "error")).toEqual(
      [],
    );
    expect(await game.agree(game.pending())).toEqual({ ok: true });
    await (
      await game.start()
    ).settled;

    await (
      await game.play([{ text: "Fight" }])
    ).settled;
    expect(observed.maraHp).toBe(10);
    // Catch-and-retry kept wolf and reused "sword" with light weight; propagate-throw left neither bear nor axe!
    expect(game.view().characters.map((c) => c.ref)).toEqual([
      "harbor#mara",
      "session#wolf",
    ]);
    expect(
      game.view().things.map((t) => [t.thing.ref, t.thing.name, t.count]),
    ).toEqual([
      ["harbor#brick", "Brick", 1],
      ["harbor#lamp", "Lamp", 1],
      ["session#sword", "Light Sword", 1],
    ]);
    expect(errors.dup).toContain("already exists");
    expect(errors.acts).toContain("acts");
    expect(errors.secret).toContain("secret");
    expect(errors.by).toContain("by");
    expect(errors.note).toContain("creates");

    // Turn 3: host `create` goes through `on: give` check too! Heavy boulder refused (not left behind), light pebble succeeds.
    await (
      await game.play([{ text: "Pick up stones" }])
    ).settled;
    const t3ToolReplies = host.requests[4]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(t3ToolReplies[0]).toContain("Refused:");
    expect(t3ToolReplies[0]).toContain("1400");
    expect(t3ToolReplies[1]).toContain("Created thing session#light-pebble");
    expect(
      game.view().things.some((t) => t.thing.name === "Heavy Boulder"),
    ).toBe(false);
    expect(
      game.view().things.find((t) => t.thing.ref === "session#light-pebble")
        ?.count,
    ).toBe(1);

    // World files unchanged!
    expect(JSON.stringify(world.items)).toBe(worldSnapshot);

    // Reopen WITHOUT combat plugin: built-in character/thing NEVER freeze, and sword count stays 1 (no double-count)!
    const reopened = await openGame({
      id: "acc-3-combat",
      packages: [world, bag.pkg],
      code: new Map([["bag", bag.code]]),
      store,
      models: {
        host: scriptedModel(["After reopen."]),
        keeper: scriptedModel([keep("t4")]),
        judge: silentJudge,
      },
    });
    expect(reopened.view().characters.map((c) => c.ref)).toEqual([
      "harbor#mara",
      "session#wolf",
    ]);
    expect(
      reopened.view().things.find((t) => t.thing.ref === "session#sword")
        ?.count,
    ).toBe(1);

    // Undo back to turn 1 removes wolf, sword, and pebble cleanly!
    await reopened.undo(1);
    expect(reopened.view().characters.map((c) => c.ref)).toEqual([
      "harbor#mara",
    ]);
    expect(reopened.view().things.map((t) => t.thing.ref)).toEqual([
      "harbor#brick",
      "harbor#lamp",
    ]);
  });

  it("acceptance #5: ctx.ask supports boolean, options, and scale on both DecisionModel and LLM, counts rolled-back asks, keeps probability log-only, and hides story/secrets", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: note, id: secret-ledger, name: Secret Ledger, text: Hidden truth., secret: true }",
      ].join("\n"),
    });

    const persuade = pack({
      "package.yaml": [
        "kind: plugin",
        "id: persuade",
        "items:",
        "  - { type: runtime, id: assess, description: Assess tone., function: assess, input: { mode: text, words: text }, asks: 2 }",
        "  - { type: runtime, id: no_asks, description: Undeclared ask., function: noAsks }",
      ].join("\n"),
      "code/index.js": "",
    });
    const persuadeCode: PackageCode = {
      async assess(input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        const words = String(input.words ?? "");
        if (input.mode === "three-types") {
          const threat = await ctx.ask({
            question: "Is this a threat?",
            about: words,
          });
          const tone = await ctx.ask({
            question: "What tone is used?",
            about: words,
            options: ["恳求", "交换", "威胁"],
          });
          // 3rd ask exceeds asks: 2 -> returns null + emits author notice!
          const score = await ctx.ask({
            question: "How strong is the reason?",
            about: words,
            scale: [1, 5],
          });
          return { threat, tone, score };
        }
        if (input.mode === "scale-and-unsure") {
          const score = await ctx.ask({
            question: "How strong is the reason?",
            about: words,
            scale: [1, 5],
          });
          const maybe = await ctx.ask({
            question: "Is this sincere?",
            about: words,
          });
          return { score, maybe };
        }
        if (input.mode === "ask-then-throw") {
          await ctx.ask({ question: "First ask before throw?", about: words });
          throw new Error("rollback after ask");
        }
        if (input.mode === "invalid-args") {
          const errs: string[] = [];
          for (const bad of [
            { question: "", about: words },
            { question: "Q?", about: words, options: ["only-one"] },
            {
              question: "Q?",
              about: words,
              options: Array.from({ length: 21 }, (_, i) => `o${i}`),
            },
            { question: "Q?", about: words, scale: [5, 1] },
            { question: "Q?", about: words, scale: [1, 25] },
            {
              question: "Q?",
              about: words,
              options: ["a", "b"],
              scale: [1, 3],
            },
          ]) {
            try {
              await ctx.ask(bad as Parameters<RuntimeContext["ask"]>[0]);
            } catch (err) {
              errs.push(err instanceof Error ? err.message : String(err));
            }
          }
          // Invalid calls must NOT spend any quota; this valid ask still succeeds!
          const ok = await ctx.ask({ question: "Still works?", about: words });
          return { errsCount: errs.length, ok };
        }
        return null;
      },
      async noAsks(
        _input: Readonly<Record<string, Json>>,
        ctx: RuntimeContext,
      ) {
        return await ctx.ask({ question: "Allowed?", about: "hi" });
      },
    };

    // 1. DecisionModel: boolean (0.93 -> true, 0.65 -> null), options, scale, over-limit -> null + notice,
    //    rolled-back ask STILL counts against per-turn asks: 2, probability stays ONLY in `asked` log,
    //    and DecisionRequest never contains story or secret-ledger!
    const storeDm = memoryStore();
    const dmJudge = scriptedDecisionModel([
      // Turn 1 (three-types): 2 calls only (3rd hits limit and never calls judge!)
      { answers: { q: { kind: "boolean", probability: 0.93 } } },
      { answers: { q: { kind: "choice", choice: "3" } } },
      // Turn 2 (scale-and-unsure): scale 4 + boolean 0.65 (unsure -> null)
      { answers: { q: { kind: "choice", choice: "4" } } },
      { answers: { q: { kind: "boolean", probability: 0.65 } } },
      // Turn 3: ask-then-throw spends 1 of 2; next call (three-types) spends 2nd (false) and 3rd hits limit -> null!
      { answers: { q: { kind: "boolean", probability: 0.91 } } },
      { answers: { q: { kind: "boolean", probability: 0.12 } } },
      // Turn 4: invalid-args spends 0 for 6 bad calls, then 1 valid call -> true!
      { answers: { q: { kind: "boolean", probability: 0.95 } } },
    ]);
    const hostDm = scriptedModel([
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "three-types", words: "Sail now or else." },
          },
          { name: "no_asks", input: {} },
        ],
      },
      "Turn 1 story with UNIQUE_STORY_MARKER.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "scale-and-unsure", words: "Please help us." },
          },
        ],
      },
      "Turn 2 story.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "ask-then-throw", words: "Attempt 1." },
          },
          {
            name: "assess",
            input: { mode: "three-types", words: "Attempt 2." },
          },
        ],
      },
      "Turn 3 story.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "invalid-args", words: "Check args." },
          },
        ],
      },
      "Turn 4 story.",
    ]);
    const gDm = await openGame({
      id: "acc-5-dm",
      packages: [world, persuade],
      code: new Map([["persuade", persuadeCode]]),
      store: storeDm,
      models: {
        host: hostDm,
        keeper: scriptedModel([keep("t1"), keep("t2"), keep("t3"), keep("t4")]),
        judge: dmJudge,
      },
    });
    await gDm.agree(gDm.pending());
    const s1 = await (await gDm.start()).settled;
    const t1Tools = hostDm.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(JSON.parse(t1Tools[0]!)).toEqual({
      threat: true,
      tone: "威胁",
      score: null,
    });
    expect(t1Tools[1]).toContain("Error: the runtime failed");
    // Undeclared asks error names "asks"; over-limit emits author notice!
    expect(s1.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "no_asks",
        message: expect.stringContaining('"asks"'),
      }),
    );
    expect(s1.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "assess",
        message: expect.stringContaining("asks limit (2)"),
      }),
    );

    // Turn 2: scale 4 + unsure (0.65 -> null)
    await (
      await gDm.play([{ text: "Persuade" }])
    ).settled;
    const t2Reply = hostDm.requests[3]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(JSON.parse(t2Reply)).toEqual({ score: 4, maybe: null });

    // Turn 3: rolled-back ask STILL counted (only 1 ask left for second call in Turn 3!)
    await (
      await gDm.play([{ text: "Retry" }])
    ).settled;
    const t3Tools = hostDm.requests[5]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(t3Tools[0]).toContain("Error: the runtime failed");
    expect(JSON.parse(t3Tools[1]!)).toEqual({
      threat: false,
      tone: null,
      score: null,
    });

    // Turn 4: invalid args throw without consuming quota
    await (
      await gDm.play([{ text: "Validate" }])
    ).settled;
    const t4Reply = hostDm.requests[7]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(JSON.parse(t4Reply)).toEqual({ errsCount: 6, ok: true });

    dmJudge.assertDone();
    // DecisionModel requests contain ONLY material (`about`) and explicit `unsure` option on choices — NEVER story or secret!
    for (const req of dmJudge.requests) {
      expect(Object.keys(req.state)).toEqual(["material"]);
      expect(JSON.stringify(req)).not.toMatch(
        /UNIQUE_STORY_MARKER|Secret Ledger|Hidden truth/,
      );
    }
    expect(dmJudge.requests[1]!.questions.q).toMatchObject({
      kind: "choice",
      options: expect.objectContaining({ unsure: expect.any(String) }),
    });
    expect(dmJudge.requests[2]!.questions.q).toMatchObject({
      kind: "choice",
      options: expect.objectContaining({
        "1": "1",
        "5": "5",
        unsure: expect.any(String),
      }),
    });

    // Probability appears ONLY in `asked` log entries, NEVER in GameView!
    const dmLog = (await storeDm.read("acc-5-dm")).entries.map((e) => e.event);
    const askedEvents = dmLog.filter((e) => e.type === "asked");
    expect(askedEvents).toHaveLength(7);
    expect(askedEvents[0]).toEqual({
      type: "asked",
      runtime: "persuade#assess",
      question: "Is this a threat?",
      answer: true,
      probability: 0.93,
    });
    expect(askedEvents[1]).toEqual({
      type: "asked",
      runtime: "persuade#assess",
      question: "What tone is used?",
      answer: "威胁",
    });
    expect(askedEvents[3]).toEqual({
      type: "asked",
      runtime: "persuade#assess",
      question: "Is this sincere?",
      answer: null,
      probability: 0.65,
    });
    expect(JSON.stringify(gDm.view())).not.toContain("0.93");
    expect(JSON.stringify(gDm.view())).not.toContain("0.65");

    // 2. Plain LLM judge: all 3 question types + unsure + invalid answer + refusal + thrown model error -> null!
    const llmJudge = scriptedModel([
      // Turn 1 (three-types): yes -> true, "2" -> "交换" (3rd hits limit)
      { toolCalls: [{ name: "answer", input: { answer: "yes" } }] },
      { toolCalls: [{ name: "answer", input: { answer: "2" } }] },
      // Turn 2 (scale-and-unsure): "4" -> 4, "unsure" -> null
      { toolCalls: [{ name: "answer", input: { answer: "4" } }] },
      { toolCalls: [{ name: "answer", input: { answer: "unsure" } }] },
      // Turn 3 (scale-and-unsure): out-of-range "9" -> null, refused (no tool call) -> null
      { toolCalls: [{ name: "answer", input: { answer: "9" } }] },
      "I refuse to answer.",
      // Turn 4 (scale-and-unsure): model error -> null, invalid boolean "maybe" -> null
      () => {
        throw new Error("judge offline");
      },
      { toolCalls: [{ name: "answer", input: { answer: "maybe" } }] },
    ]);
    const hostLlm = scriptedModel([
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "three-types", words: "Let us trade." },
          },
        ],
      },
      "LLM Turn 1 story SECRET_STORY_TEXT.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "scale-and-unsure", words: "Fair offer." },
          },
        ],
      },
      "LLM Turn 2.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "scale-and-unsure", words: "Bad reply." },
          },
        ],
      },
      "LLM Turn 3.",
      {
        toolCalls: [
          {
            name: "assess",
            input: { mode: "scale-and-unsure", words: "Down judge." },
          },
        ],
      },
      "LLM Turn 4.",
    ]);
    const gLlm = await openGame({
      id: "acc-5-llm",
      packages: [world, persuade],
      code: new Map([["persuade", persuadeCode]]),
      store: memoryStore(),
      models: {
        host: hostLlm,
        keeper: scriptedModel([keep("t1"), keep("t2"), keep("t3"), keep("t4")]),
        judge: llmJudge,
      },
    });
    await gLlm.agree(gLlm.pending());
    await (
      await gLlm.start()
    ).settled;
    await (
      await gLlm.play([{ text: "2" }])
    ).settled;
    await (
      await gLlm.play([{ text: "3" }])
    ).settled;
    await (
      await gLlm.play([{ text: "4" }])
    ).settled;

    const llmToolResults = [1, 3, 5, 7].map((idx) =>
      JSON.parse(
        hostLlm.requests[idx]!.messages.find((m) => m.role === "tool")!.text,
      ),
    );
    expect(llmToolResults).toEqual([
      { threat: true, tone: "交换", score: null },
      { score: 4, maybe: null },
      { score: null, maybe: null },
      { score: null, maybe: null },
    ]);
    llmJudge.assertDone();
    for (const req of llmJudge.requests) {
      expect(JSON.stringify(req.messages)).not.toMatch(
        /SECRET_STORY_TEXT|Secret Ledger|Hidden truth/,
      );
    }
  });

  it("acceptance #6 (function-based): dynamic typed items work with zero pre-filled quests, enforce creator writes & plain-language redaction, freeze on unload, resume on reinstall, and stay out of mine", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "name: Harbor",
        "language: en",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: thing, id: apple, name: Apple, stock: { mara: 3 } }",
        "  - { type: thing, id: coin, name: Gold Coin, stock: { mara: 5 }, by: owner }",
        "  - { type: state, id: trust, value: 0 }",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "name: Quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: { kind: effect, optional: true } } }",
        "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ apply: reward }] }",
        "  - { type: view, id: board, name: Quests, list: quest, show: [name, steps, reward], button: { text: Claim, apply: reward } }",
      ].join("\n"),
    });

    const badErrors: Record<string, string> = {};
    const weaver = pack({
      "package.yaml": [
        "kind: plugin",
        "id: weaver",
        "name: Personal Story",
        "needs: [w, quests]",
        "items:",
        "  - { type: state, id: wpoints, name: Story Points, value: 0, by: owner }",
        "  - { type: state, id: sflag, name: Secret Mark, value: false, secret: true }",
        "  - { type: runtime, id: weave, description: Create a personal quest., function: weave, input: { mode: text }, creates: ['quests#quest'], writes: [thing, wpoints, sflag] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const weaverCode: PackageCode = {
      weave(input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        if (input.mode === "bad-rewards") {
          for (const [k, reward] of [
            [
              "locked-foreign",
              {
                do: [
                  { give: { thing: "w#coin", from: "w#mara", to: "player" } },
                ],
              },
            ],
            [
              "foreign-from-none",
              {
                do: [
                  { give: { thing: "w#apple", from: "none", to: "player" } },
                ],
              },
            ],
            ["foreign-state", { do: [{ add: { "w#trust": 1 } }] }],
            ["bad-action", { do: [{ tell: "nope" }] }],
            ["plain-string", "Give player 1 apple"],
          ] as const) {
            try {
              ctx.create({
                type: "quests#quest",
                id: `bad-${k}`,
                name: `Bad ${k}`,
                steps: ["Do something"],
                reward: reward as Json,
              });
            } catch (err) {
              badErrors[k] = err instanceof Error ? err.message : String(err);
            }
          }
          return { badCount: Object.keys(badErrors).length };
        }
        if (input.mode === "create-q1") {
          const ref = ctx.create({
            type: "quests#quest",
            id: "q1",
            name: "Find the Ring",
            text: "Mara lost her ring near the pier.",
            steps: [
              "Player finds the lost ring",
              "Player returns the ring to Mara",
            ],
            reward: {
              do: [
                {
                  give: {
                    thing: "w#apple",
                    from: "w#mara",
                    to: "player",
                    count: 1,
                  },
                },
                { add: { wpoints: 5 } },
                { set: { sflag: true } },
              ],
            },
          });
          return { ref };
        }
        return null;
      },
    };

    const store = memoryStore();
    const host1 = scriptedModel([
      // Turn 1: world has ZERO pre-filled quests -> weave creates session#q1 -> settle tool appears IMMEDIATELY on the same turn!
      {
        toolCalls: [
          { name: "weave", input: { mode: "bad-rewards" } },
          { name: "weave", input: { mode: "create-q1" } },
        ],
      },
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [],
              events: [
                {
                  event: "session#q1.steps.1",
                  because: "Found the ring on the pier.",
                },
              ],
            },
          },
        ],
      },
      "You spot the ring glinting by the pier.",
    ]);
    const g1 = await openGame({
      id: "acc-6-dynamic",
      packages: [world, quests, weaver],
      code: new Map([["weaver", weaverCode]]),
      store,
      models: {
        host: host1,
        keeper: scriptedModel([keep("Found the ring.")]),
        judge: silentJudge,
      },
    });
    expect(g1.library.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(await g1.agree(g1.pending())).toEqual({ ok: true });
    await (
      await g1.start()
    ).settled;

    // 1. All illegal dynamic reward shapes were rejected at creation time!
    expect(badErrors["locked-foreign"]).toContain("by: owner");
    expect(badErrors["foreign-from-none"]).toContain("from: none");
    expect(badErrors["foreign-state"]).toContain("another package");
    expect(badErrors["bad-action"]).toContain("only allows");
    expect(badErrors["plain-string"]).toContain('"do"');

    // 2. Same-turn activation: before weave, no `settle` tool; right after weave, tool reply lists session#q1.steps.1 AND `settle` is in tools!
    expect(host1.requests[0]!.tools.some((t) => t.name === "settle")).toBe(
      false,
    );
    expect(host1.requests[1]!.tools.some((t) => t.name === "settle")).toBe(
      true,
    );
    const createReply = host1.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    )[1]!.text;
    expect(createReply).toContain("session#q1.steps.1");

    // 3. Panel shows session#q1 with step 1 done, step 2 current, and kernel-rendered plain language (redacting secret sflag!).
    const row1 = g1.view().panels[0]!.rows[0]!;
    expect(row1.item).toBe("session#q1");
    expect(row1.cells).toContainEqual({
      field: "steps",
      kind: "steps",
      done: ["Player finds the lost ring"],
      current: "Player returns the ring to Mara",
      left: 0,
    });
    const effCell = row1.cells.find((c) => c.field === "reward");
    expect(effCell?.kind).toBe("effect");
    if (effCell?.kind === "effect") {
      expect(effCell.sentence).toContain("Mara -> player: Apple x1");
      expect(effCell.sentence).toContain("Story Points +5");
      expect(effCell.sentence).toContain("a secret item");
      expect(effCell.sentence).not.toMatch(/Secret Mark|sflag/);
    }

    // 4. Unload creator (`weaver`) only -> session#q1 freezes (absent from panels, judge, ctx.item, ctx.apply; frozen ID "q1" STILL cannot be reused)!
    const observer = pack({
      "package.yaml": [
        "kind: plugin",
        "id: obs",
        "needs: [quests]",
        "items:",
        "  - { type: runtime, id: probe, description: Probe frozen quest., function: probe, read: ['quests#quest'], writes: ['quests#quest'], creates: ['quests#quest'] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const observerCode: PackageCode = {
      probe(_input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
        let dupErr = "";
        try {
          ctx.create({
            type: "quests#quest",
            id: "q1",
            name: "Collision",
            steps: ["Step"],
          });
        } catch (err) {
          dupErr = err instanceof Error ? err.message : String(err);
        }
        return {
          found: ctx.item("session#q1") !== undefined,
          listLen: ctx.items("quests#quest").length,
          applyRes: ctx.apply("session#q1", "reward") ?? "ok",
          dupErr,
        };
      },
    };
    const judgeCallsWhileFrozen: unknown[] = [];
    const hostFrozen = scriptedModel([
      { toolCalls: [{ name: "probe", input: {} }] },
      "You hand the ring back to Mara.",
    ]);
    const gFrozenWeaver = await openGame({
      id: "acc-6-dynamic",
      packages: [world, quests, observer],
      code: new Map([["obs", observerCode]]),
      store,
      models: {
        host: hostFrozen,
        keeper: scriptedModel([keep("Turn 2 while weaver unloaded.")]),
        judge: {
          async decide(req) {
            judgeCallsWhileFrozen.push(req);
            return { answers: {} };
          },
        },
      },
    });
    await gFrozenWeaver.agree(gFrozenWeaver.pending());
    expect(gFrozenWeaver.view().panels[0]!.rows).toEqual([]);
    await (
      await gFrozenWeaver.play([{ text: "Give ring" }])
    ).settled;
    expect(judgeCallsWhileFrozen).toEqual([]);
    expect(gFrozenWeaver.view().things).toEqual([]);
    const probeReply = JSON.parse(
      hostFrozen.requests[1]!.messages.find((m) => m.role === "tool")!.text,
    );
    expect(probeReply).toEqual({
      found: false,
      listLen: 0,
      applyRes: 'unknown item "session#q1"',
      dupErr: 'item "session#q1" already exists',
    });

    // 5. Reinstall `weaver`: Turn 3 unfreezes session#q1! Step 1 stays done, judge confirms step 2 -> auto-reward grants Apple + locked wpoints +5!
    const gResumed = await openGame({
      id: "acc-6-dynamic",
      packages: [world, quests, weaver],
      code: new Map([["weaver", weaverCode]]),
      store,
      models: {
        host: scriptedModel([
          { toolCalls: [{ name: "settle", input: { held: [], events: [] } }] },
          "You finally return Mara's ring.",
        ]),
        keeper: scriptedModel([keep("Returned the ring.")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.96 } } },
        ]),
      },
    });
    await (
      await gResumed.play([{ text: "Return the ring" }])
    ).settled;
    expect(gResumed.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#apple", 1],
    ]);
    expect(gResumed.view().values["weaver#wpoints"]).toBe(5);
    expect(gResumed.view().panels[0]!.rows[0]!.button).toEqual({
      text: "Claim",
      refusal: "used",
    });

    // 6. Unload `quests` only (plus `weaver` via needs) -> session#q1 freezes again!
    const gFrozenQuests = await openGame({
      id: "acc-6-dynamic",
      packages: [world, weaver],
      code: new Map([["weaver", weaverCode]]),
      store,
      models: {
        host: scriptedModel(["Turn 4 without quests."]),
        keeper: scriptedModel([keep("t4")]),
        judge: silentJudge,
      },
    });
    expect(gFrozenQuests.view().panels).toEqual([]);

    // 7. Reinstall `quests` -> session#q1 unfreezes, already-claimed reward stays `used` (never claimed twice)!
    const gBack = await openGame({
      id: "acc-6-dynamic",
      packages: [world, quests, weaver],
      code: new Map([["weaver", weaverCode]]),
      store,
      models: {
        host: scriptedModel(["Back again."]),
        keeper: scriptedModel([keep("t4")]),
        judge: silentJudge,
      },
    });
    await (
      await gBack.play([{ text: "Check board" }])
    ).settled;
    expect(
      await gBack.press({ view: "quests#board", item: "session#q1" }),
    ).toEqual({ ok: false, refusal: "used" });
    expect(gBack.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#apple", 1],
    ]);
    expect(gBack.view().values["weaver#wpoints"]).toBe(5);

    // 8. Dynamic quest is NEVER in `mine`; undo(0) removes it and its reward completely!
    const allPkgsEvents = (await store.read("acc-6-dynamic")).entries
      .map((e) => e.event)
      .filter((e) => e.type === "packages");
    for (const ev of allPkgsEvents) {
      expect(ev.mine).toEqual([]);
    }
    await gBack.undo(0);
    expect(gBack.view().panels[0]!.rows).toEqual([]);
    expect(gBack.view().things).toEqual([]);
    expect(gBack.view().values["weaver#wpoints"]).toBe(0);
  });
});
