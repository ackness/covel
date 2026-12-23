import { describe, expect, it } from "vitest";
import {
  invokeCallRuntime,
  orderAfterRuntimes,
  runAfterRuntimes,
} from "../src/agents/index.js";
import { openGame } from "../src/game.js";
import { buildLibrary, loadPackage } from "../src/items/index.js";
import { Draft, foldLog } from "../src/state/index.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import type {
  GuardedChange,
  Json,
  PackageCode,
  RuntimeContext,
} from "../src/types.js";
import { keep } from "./helpers.js";

const pack = (files: Readonly<Record<string, string>>) =>
  loadPackage(new Map(Object.entries(files)));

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
        "  - { type: runtime, id: sec, description: d, function: f, secret: true }",
        "  - { type: runtime, id: abt, description: d, function: f, about: s }",
        "  - { type: runtime, id: no-desc, function: f }",
        "  - { type: runtime, id: no-impl, description: d }",
        "  - { type: runtime, id: both-impl, description: d, function: f, agent: a }",
        "  - { type: runtime, id: def-fn, description: d, function: default }",
        "  - { type: runtime, id: call-on, description: d, function: f, on: s }",
        "  - { type: runtime, id: after-in, at: after, function: f, input: { x: number } }",
        "  - { type: runtime, id: player-rt, at: player, function: f }",
        "  - { type: runtime, id: agent-rt, description: d, agent: Do something. }",
        "  - { type: runtime, id: creates-rt, description: d, function: f, creates: [note] }",
        "  - { type: runtime, id: asks-rt, description: d, function: f, asks: 2 }",
        "  - { type: runtime, id: tools-fn, description: d, function: f, tools: [ok] }",
        "  - { type: runtime, id: output-fn, description: d, function: f, output: { x: text } }",
        "  - { type: runtime, id: writes-thing, description: d, function: f, writes: [thing] }",
        "  - { type: runtime, id: writes-type, description: d, function: f, writes: [quest] }",
        "  - { type: runtime, id: writes-thing-full, description: d, function: f, writes: ['p#thing'] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([world, plugin], {
      code: new Map([["p", { f: () => null }]]),
    });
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
    expect(errFor("after-in")[0]?.message).toContain("at: call");
    expect(errFor("player-rt")[0]?.message).toContain("not supported yet");
    expect(errFor("agent-rt")[0]?.message).toContain("not supported yet");
    expect(errFor("creates-rt")[0]?.message).toContain("not supported yet");
    expect(errFor("asks-rt")[0]?.message).toContain("not supported yet");
    expect(errFor("tools-fn")[0]?.message).toContain("agent");
    expect(errFor("output-fn")[0]?.message).toContain("agent");
    expect(errFor("writes-thing")[0]?.message).toContain("not supported yet");
    expect(errFor("writes-type")[0]?.message).toContain("not supported yet");
    // Full ref `p#thing` resolves to the state named `thing` rather than the kind `thing`.
    expect(errFor("writes-thing-full")).toEqual([]);
    expect(lib.runtimes.has("p#writes-thing-full")).toBe(true);
    expect(lib.runtimes.get("p#writes-thing-full")?.writes.states).toEqual([
      "p#thing",
    ]);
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

    // Case 2: broken `at: check` (on: give, unknown on, missing export, disallowed read) disables whole plugin + dependent.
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
        label: "on: give (not supported yet)",
        yaml: "  - { type: runtime, id: c, at: check, on: give, function: chk }",
        code: { chk: () => undefined },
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
    await runAfterRuntimes(draft, () => 0.5, 25);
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
      expect(
        lib.problems.some(
          (pr) =>
            pr.level === "error" &&
            pr.message.includes(badFile) &&
            pr.message.includes('"check"'),
        ),
      ).toBe(true);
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
