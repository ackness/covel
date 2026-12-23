import { describe, expect, it } from "vitest";
import {
  AGENT_CATEGORY_BUDGET,
  buildAgentCreateTool,
  invokeCallRuntime,
  selectInitialRuntimes,
} from "../src/agents/index.js";
import { openGame } from "../src/game.js";
import {
  buildLibrary,
  formatRuleLock,
  loadPackage,
} from "../src/items/index.js";
import { inspectRuleLock } from "../src/rules/index.js";
import { Draft, foldLog } from "../src/state/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
} from "../src/testing.js";
import {
  type Json,
  type Model,
  type ModelReply,
  type ModelRequest,
  type PackageCode,
  type RuntimeContext,
} from "../src/types.js";
import { keep } from "./helpers.js";

const pack = (files: Readonly<Record<string, string>>) =>
  loadPackage(new Map(Object.entries(files)));

const MIN_WORLD = pack({
  "package.yaml": [
    "kind: world",
    "id: w",
    "name: Test World",
    "language: zh-CN",
    "start: pier",
    "items:",
    "  - { type: place, id: pier, name: 码头, text: 雾气弥漫的码头。 }",
    "  - { type: character, id: mara, name: 玛拉, at: pier, text: 守灯人。 }",
  ].join("\n"),
});

describe("agent runtimes section 1: reading, validation, and actionable errors", () => {
  it("reports every invalid agent/tools/output/writes combination with item, field, and actionable message", () => {
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
      ].join("\n"),
    });
    const other = pack({
      "package.yaml": [
        "kind: plugin",
        "id: other",
        "items:",
        "  - { type: runtime, id: ext-fn, description: External., function: extFn }",
      ].join("\n"),
      "code/index.js": "",
    });
    // 1. Parse-time errors (in a plugin without the word "check" so the plugin stays inspectable).
    const badParse = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p-parse",
        "items:",
        "  - { type: runtime, id: ok-fn, description: Helper., function: okFn }",
        "  - { type: runtime, id: neither-impl, description: Missing impl. }",
        "  - { type: runtime, id: both-impl, description: Both., function: okFn, agent: Prompt. }",
        "  - { type: runtime, id: empty-agent, description: Empty., agent: '   ' }",
        "  - { type: runtime, id: player-agent, at: player, agent: Prompt. }",
        "  - { type: runtime, id: agent-asks, description: Asks., agent: Prompt., asks: 2 }",
        "  - { type: runtime, id: after-input, at: after, agent: Prompt., input: { x: text } }",
        "  - { type: runtime, id: fn-tools, description: Tools on fn., function: okFn, tools: [ok-fn] }",
        "  - { type: runtime, id: fn-output, description: Output on fn., function: okFn, output: { x: text } }",
        "  - { type: runtime, id: bad-output, description: Bad output., agent: Prompt., output: { x: bogus } }",
      ].join("\n"),
      "code/index.js": "",
    });

    // 2. `at: check` with `agent`: parse error in a file mentioning "check" disables the whole plugin.
    const badCheck = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p-check",
        "items:",
        "  - { type: state, id: mood, value: calm }",
        "  - { type: runtime, id: check-agent, at: check, on: mood, agent: Prompt. }",
      ].join("\n"),
    });

    // 3. Resolve-time errors (`tools` and agent `writes`) — all items parse cleanly so `broken: "check"` does not fire.
    const badResolve = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "needs: [quests, other]",
        "items:",
        "  - { type: state, id: mood, value: calm }",
        "  - { type: type, id: bounty, fields: { reward: effect } }",
        "  - { type: runtime, id: ok-after-fn, at: after, function: okFn }",
        "  - { type: runtime, id: ok-player-fn, at: player, function: okFn }",
        "  - { type: runtime, id: ok-check-fn, at: check, on: mood, function: okChk }",
        "  - { type: runtime, id: broken-fn, description: Missing export., function: noSuchExport }",
        "  - { type: runtime, id: other-agent, description: Peer agent., agent: Do peer work. }",
        // Agent declared BEFORE ok-call-fn — must still build!
        "  - { type: runtime, id: valid-agent, description: Valid., agent: Help out., tools: [ok-call-fn], output: { summary: text, score: { kind: number, min: 0, max: 10, optional: true } } }",
        "  - { type: runtime, id: ok-call-fn, description: Helper., function: okFn }",
        "  - { type: runtime, id: tool-is-agent, description: Tool agent., agent: Prompt., tools: [other-agent] }",
        "  - { type: runtime, id: tool-is-self, description: Tool self., agent: Prompt., tools: [tool-is-self] }",
        "  - { type: runtime, id: tool-is-after, description: Tool after., agent: Prompt., tools: [ok-after-fn] }",
        "  - { type: runtime, id: tool-is-player, description: Tool player., agent: Prompt., tools: [ok-player-fn] }",
        "  - { type: runtime, id: tool-is-check, description: Tool check., agent: Prompt., tools: [ok-check-fn] }",
        "  - { type: runtime, id: tool-foreign, description: Tool foreign., agent: Prompt., tools: ['other#ext-fn'] }",
        "  - { type: runtime, id: tool-full-own, description: Tool full ref., agent: Prompt., tools: ['p#ok-call-fn'] }",
        "  - { type: runtime, id: tool-missing, description: Tool missing., agent: Prompt., tools: [ok-call-f] }",
        "  - { type: runtime, id: tool-is-state, description: Tool state., agent: Prompt., tools: [mood] }",
        "  - { type: runtime, id: tool-broken-fn, description: Tool broken., agent: Prompt., tools: [broken-fn] }",
        "  - { type: runtime, id: writes-own-type, description: Writes own type., agent: Prompt., writes: [bounty] }",
        "  - { type: runtime, id: writes-needs-type, description: Writes needs type., agent: Prompt., writes: ['quests#quest'] }",
      ].join("\n"),
      "code/index.js": "",
    });

    // 4. Pure-agent plugin without `code/`: must build with zero errors!
    const noCode = pack({
      "package.yaml": [
        "kind: plugin",
        "id: pure-agent",
        "items:",
        "  - { type: state, id: note-count, value: 0, by: owner }",
        "  - { type: trigger, id: done, when: { note-count: { min: 1 } }, do: [{ tell: 'done' }] }",
        "  - { type: runtime, id: thinker, description: Think., agent: Think carefully., writes: [note-count] }",
      ].join("\n"),
    });

    const lib = buildLibrary(
      [MIN_WORLD, quests, other, badParse, badCheck, badResolve, noCode],
      {
        code: new Map<string, PackageCode>([
          ["other", { extFn: () => 1 }],
          ["p-parse", { okFn: () => 1 }],
          ["p", { okFn: () => 1, okChk: () => undefined }],
        ]),
      },
    );

    // Pure-agent plugin without `code/` works cleanly and doesn't falsely flag stuck locked states!
    expect(lib.runtimes.get("pure-agent#thinker")?.agent).toBe(
      "Think carefully.",
    );
    expect(lib.problems.filter((x) => x.package === "pure-agent")).toEqual([]);
    // `p-check` stayed inactive because its broken file mentioned `check`.
    expect(lib.packages.some((x) => x.id === "p-check")).toBe(false);

    // Agent declared before its tool function succeeded and resolved tools/output.
    const valid = lib.runtimes.get("p#valid-agent");
    expect(valid?.agent).toBe("Help out.");
    expect(valid?.tools).toEqual(["p#ok-call-fn"]);
    expect(valid?.output).toEqual({
      summary: { spec: { kind: "text" }, optional: false },
      score: { spec: { kind: "number", min: 0, max: 10 }, optional: true },
    });

    const errFor = (pkgId: string, item: string) =>
      lib.problems.filter(
        (x) => x.level === "error" && x.package === pkgId && x.item === item,
      );

    expect(errFor("p-parse", "neither-impl")).toContainEqual(
      expect.objectContaining({
        field: "function",
        message: expect.stringMatching(/function.*agent/),
      }),
    );
    expect(errFor("p-parse", "both-impl")).toContainEqual(
      expect.objectContaining({
        field: "agent",
        message: expect.stringMatching(/both "function" and "agent"/),
      }),
    );
    expect(errFor("p-parse", "empty-agent")).toContainEqual(
      expect.objectContaining({
        field: "agent",
        message: expect.stringMatching(/empty/),
      }),
    );
    expect(errFor("p-parse", "player-agent")).toContainEqual(
      expect.objectContaining({
        field: "agent",
        message: expect.stringMatching(/at: call.*at: after/),
      }),
    );
    expect(errFor("p-check", "check-agent")).toContainEqual(
      expect.objectContaining({
        field: "agent",
        message: expect.stringMatching(/at: call.*at: after/),
      }),
    );
    expect(errFor("p-parse", "agent-asks")).toContainEqual(
      expect.objectContaining({
        field: "asks",
        message: expect.stringMatching(/function/),
      }),
    );
    expect(errFor("p-parse", "after-input")).toContainEqual(
      expect.objectContaining({
        field: "input",
        message: expect.stringMatching(/at: call/),
      }),
    );
    expect(errFor("p-parse", "fn-tools")).toContainEqual(
      expect.objectContaining({
        field: "tools",
        message: expect.stringMatching(/agent/),
      }),
    );
    expect(errFor("p-parse", "fn-output")).toContainEqual(
      expect.objectContaining({
        field: "output",
        message: expect.stringMatching(/agent/),
      }),
    );
    expect(errFor("p-parse", "bad-output")).toContainEqual(
      expect.objectContaining({
        field: "output.x",
        message: expect.stringMatching(/unknown kind "bogus"/),
      }),
    );

    // Every `tools` error disables the agent and tells the author what to fix.
    for (const [id, pattern] of [
      ["tool-is-agent", /agent runtime/],
      ["tool-is-self", /agent runtime/],
      ["tool-is-after", /at: after/],
      ["tool-is-player", /at: player/],
      ["tool-is-check", /at: check/],
      ["tool-foreign", /another package "other"/],
      ["tool-full-own", /full ref.*bare ID/],
      ["tool-missing", /unknown runtime "ok-call-f"/],
      ["tool-is-state", /is a state/],
      ["tool-broken-fn", /broken-fn.*failed to build/],
    ] as const) {
      expect(lib.runtimes.has(`p#${id}`), `${id} should be inactive`).toBe(
        false,
      );
      expect(errFor("p", id)).toContainEqual(
        expect.objectContaining({
          field: "tools",
          message: expect.stringMatching(pattern),
        }),
      );
    }
    expect(errFor("p", "tool-full-own")[0]?.hint).toContain("ok-call-fn");
    expect(errFor("p", "tool-missing")[0]?.hint).toContain("ok-call-fn");

    // Agent `writes` listing a type points the author to `tools` + `call` function.
    for (const id of ["writes-own-type", "writes-needs-type"]) {
      expect(lib.runtimes.has(`p#${id}`), `${id} should be inactive`).toBe(
        false,
      );
      expect(errFor("p", id)).toContainEqual(
        expect.objectContaining({
          field: "writes",
          message: expect.stringMatching(/tools/),
        }),
      );
    }
  });
});

describe("agent runtimes acceptance 11: rollback, answer-first stop, 6th-step completion, tool renaming & recentRuntimes", () => {
  it("rolls back tool writes and call records on failure so the host re-runs the same tool, and keeps agent tool calls out of recentRuntimes on success", async () => {
    let toolRuns = 0;
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: count, value: 0, by: owner }",
        "  - { type: state, id: hit, value: false }",
        "  - { type: trigger, id: on-hit, when: { count: { min: 1 } }, do: [{ set: { hit: true } }] }",
        // Name collides with built-in agent tool `change`!
        "  - { type: runtime, id: change, description: Bump count., function: bump, input: { tag: text }, writes: [count] }",
        "  - { type: runtime, id: peek, description: Read count., function: peek }",
        "  - { type: runtime, id: helper, description: Run helper agent., agent: Use the bump tool then submit answer., tools: [change, peek], writes: [count], output: { ok: flag, notice: { kind: text, optional: true }, tell: { kind: text, optional: true } } }",
      ].join("\n"),
      "code/index.js": "",
    });

    const seenRequests: ModelRequest[] = [];
    // Scripted host+agent sequence (they share `models.host`):
    // Turn 1 (opening): "Opening."
    // Turn 2:
    //   1. Host calls `helper`
    //   2. Agent step 1: calls renamed tool `p_change({ tag: "a" })` -> bumps count 0->1, triggers hit=true
    //   3. Agent steps 2..6: fails to submit valid `answer` (text only, then bad answer on step 6)
    //   4. Host receives error, then directly calls `change({ tag: "a" })` (must REALLY execute!)
    //   5. Host writes Turn 2 story.
    // Turn 3:
    //   1. Host calls `helper`
    //   2. Agent step 1: calls `p_change({ tag: "b" })`
    //   3. Agent step 2: calls `answer({ ok: true, notice: "完成", tell: "下回合记得说。" })`
    //   4. Host writes Turn 3 story.
    // Turn 4:
    //   1. Host writes Turn 4 story (must see `# Must happen` tell from Turn 3's `helper`!).
    const scripted = scriptedModel([
      "Opening.",
      // Turn 2: host calls helper
      { toolCalls: [{ name: "helper", input: {} }] },
      // Agent step 1: calls renamed tool p_change
      { toolCalls: [{ name: "p_change", input: { tag: "a" } }] },
      // Agent steps 2..5: speaks without calling answer (reminded each time)
      "Thinking 2.",
      "Thinking 3.",
      "Thinking 4.",
      "Thinking 5.",
      // Agent step 6 (forced answer): invalid field type -> fails!
      { toolCalls: [{ name: "answer", input: { ok: "not-a-flag" } }] },
      // Host sees helper failed; directly calls `p_change` (host kernel also has `change`, so host sees `p_change`!)
      { toolCalls: [{ name: "p_change", input: { tag: "a" } }] },
      "Turn 2 story.",
      // Turn 3: host calls helper -> succeeds via p_change + peek (never called by host) + answer(notice, tell)
      { toolCalls: [{ name: "helper", input: {} }] },
      {
        toolCalls: [
          { name: "p_change", input: { tag: "b" } },
          { name: "peek", input: {} },
        ],
      },
      {
        toolCalls: [
          {
            name: "answer",
            input: { ok: true, notice: "完成", tell: "下回合记得说。" },
          },
        ],
      },
      "Turn 3 story.",
      // Turn 4: check `# Must happen` receives `tell`
      "Turn 4 story.",
    ]);
    const hostModel: Model = async (req) => {
      seenRequests.push(req);
      return scripted(req);
    };

    const store = memoryStore();
    const game = await openGame({
      id: "agent-rollback",
      packages: [MIN_WORLD, plugin],
      code: new Map<string, PackageCode>([
        [
          "p",
          {
            bump(input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
              toolRuns++;
              ctx.change({
                state: "count",
                add: 1,
                why: `bump ${String(input.tag)}`,
              });
              return { ran: toolRuns };
            },
            peek(_input: Readonly<Record<string, Json>>, ctx: RuntimeContext) {
              return { count: ctx.get("count") };
            },
          },
        ],
      ]),
      store,
      models: {
        host: hostModel,
        keeper: scriptedModel([keep("T1"), keep("T2"), keep("T3"), keep("T4")]),
        judge: silentJudge,
      },
    });
    await game.agree(game.pending());

    await (
      await game.start()
    ).settled;

    // Turn 2: failed agent rolled back bump #1 and its call record, so host's direct call ran bump #2!
    const t2 = await (await game.play([{ text: "Try helper" }])).settled;
    expect(toolRuns).toBe(2);
    expect(game.view().values["p#count"]).toBe(1);
    expect(game.view().values["p#hit"]).toBe(true);
    // Author-visible failure problem was propagated.
    expect(t2.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        package: "p",
        item: "helper",
      }),
    );

    // Inspect the 6th step request of the failed agent: ONLY `answer` offered & forced!
    const agentStep6 = seenRequests.find(
      (r) =>
        typeof r.toolChoice === "object" &&
        r.toolChoice.tool === "answer" &&
        r.tools.length === 1 &&
        r.tools[0]?.name === "answer",
    );
    expect(agentStep6).toBeDefined();
    // Agent step 1 had renamed `p_change` alongside built-in `change` and `answer`!
    const agentStep1 = seenRequests.find(
      (r) =>
        r.tools.some((t) => t.name === "p_change") &&
        r.tools.some((t) => t.name === "answer"),
    );
    expect(agentStep1?.tools.map((t) => t.name).sort()).toEqual([
      "answer",
      "change",
      "p_change",
      "peek",
    ]);

    // Turn 3: agent succeeds, emits notice and next-turn tell, and its inner calls to
    // `p#change` and `p#peek` (never called directly by the host) must stay out of `recentRuntimes`.
    const t3 = await (await game.play([{ text: "Use helper" }])).settled;
    expect(t3.ok).toBe(true);
    expect(toolRuns).toBe(3);
    expect(game.view().values["p#count"]).toBe(2);
    expect(game.view().notices.some((n) => n.text === "完成")).toBe(true);

    const logEntries = (await store.read("agent-rollback")).entries;
    const logState = foldLog(logEntries);
    expect(logEntries.map((e) => e.event)).toContainEqual(
      expect.objectContaining({
        type: "call",
        by: { kind: "runtime", ref: "p#helper" },
        runtime: "p#peek",
      }),
    );
    expect(logState.recentRuntimes).toEqual(["p#helper", "p#change"]);
    expect(logState.recentRuntimes).not.toContain("p#peek");
    expect(
      selectInitialRuntimes(game.library, logState.recentRuntimes, 1),
    ).toEqual(["p#helper"]);

    // Turn 4: host sees the `tell` from Turn 3's agent output!
    const beforeT4 = seenRequests.length;
    await (
      await game.play([{ text: "Next" }])
    ).settled;
    expect(JSON.stringify(seenRequests[beforeT4]!.messages)).toContain(
      "下回合记得说。",
    );
  });

  it("stops immediately after a valid answer without running later calls in the same reply, and accepts a valid answer on the 6th model call", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: step-count, value: 0, by: owner }",
        "  - { type: runtime, id: stop-test, description: Stop test., agent: Answer then stop., writes: [step-count], output: { verdict: text } }",
        "  - { type: runtime, id: sixth-test, description: Sixth step test., agent: Submit on step 6., writes: [step-count], output: { verdict: text } }",
        "  - { type: runtime, id: free-text, description: Free text., agent: Free text., writes: [step-count] }",
      ].join("\n"),
    });
    const lib = buildLibrary([MIN_WORLD, plugin]);

    // 1. answer followed by change in the same reply -> change does NOT execute!
    const draft1 = new Draft(lib, foldLog([]), 1);
    const out1 = await invokeCallRuntime(
      draft1,
      lib.runtimes.get("p#stop-test")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: scriptedModel([
          {
            toolCalls: [
              { name: "answer", input: { verdict: "done" } },
              {
                name: "change",
                input: { state: "step-count", add: 99, why: "must not run" },
              },
            ],
          },
        ]),
      },
    );
    expect(out1).toEqual({ output: { verdict: "done" } });
    expect(draft1.value({ kind: "host" }, "p#step-count")).toBe(0);

    // 2. Valid answer on the 6th call succeeds (after 5 earlier calls: invalid answer + 4 changes).
    const draft2 = new Draft(lib, foldLog([]), 1);
    const reqs2: ModelRequest[] = [];
    const scripted2 = scriptedModel([
      // Step 1: invalid answer -> returns error, agent retries
      { toolCalls: [{ name: "answer", input: { verdict: 123 } }] },
      // Steps 2..5: 4 changes
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "s2" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "s3" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "s4" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "s5" } },
        ],
      },
      // Step 6: valid answer!
      { toolCalls: [{ name: "answer", input: { verdict: "sixth-ok" } }] },
    ]);
    const out2 = await invokeCallRuntime(
      draft2,
      lib.runtimes.get("p#sixth-test")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          reqs2.push(req);
          return scripted2(req);
        },
      },
    );
    expect(out2).toEqual({ output: { verdict: "sixth-ok" } });
    expect(draft2.value({ kind: "host" }, "p#step-count")).toBe(4);
    expect(reqs2).toHaveLength(6);
    expect(reqs2[5]!.tools.map((t) => t.name)).toEqual(["answer"]);
    expect(reqs2[5]!.toolChoice).toEqual({ tool: "answer" });

    // 3. Free-text agent (no `output`): 6th call keeps tool definitions with `toolChoice: "none"`,
    // ignores any stray tool calls returned by the model, and returns the reply text (even empty).
    const draft3 = new Draft(lib, foldLog([]), 1);
    const reqs3: ModelRequest[] = [];
    const scripted3 = scriptedModel([
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "1" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "2" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "3" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "4" } },
        ],
      },
      {
        toolCalls: [
          { name: "change", input: { state: "step-count", add: 1, why: "5" } },
        ],
      },
      {
        text: "",
        toolCalls: [
          {
            name: "change",
            input: { state: "step-count", add: 99, why: "must not run" },
          },
        ],
      },
    ]);
    const out3 = await invokeCallRuntime(
      draft3,
      lib.runtimes.get("p#free-text")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          reqs3.push(req);
          return scripted3(req);
        },
      },
    );
    expect(out3).toEqual({ output: "" });
    expect(draft3.value({ kind: "host" }, "p#step-count")).toBe(5);
    expect(reqs3).toHaveLength(6);
    expect(reqs3[5]!.tools.map((t) => t.name)).toEqual(["change"]);
    expect(reqs3[5]!.toolChoice).toBe("none");
  });
});

describe("agent runtimes acceptance 6: personal-story without prefilled quests, locked rewards, no secret leaks, undo", () => {
  it("creates a quest when the world has none, settles its step and redeems unlocked reward in the same turn, rejects locked rewards (world and own), leaks zero secrets, and cleans up on undo", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: harbor",
        "name: 雾港",
        "language: zh-CN",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: 码头, text: 石阶潮湿。 }",
        "  - { type: place, id: cellar, name: 密室, text: 地下密室。, secret: true }",
        "  - { type: character, id: mara, name: 玛拉, at: pier, text: 守灯人。 }",
        "  - { type: character, id: smuggler, name: 暗桩, at: cellar, text: 走私头目。, secret: true }",
        "  - { type: thing, id: coin, name: 铜币, weight: 5, stock: { mara: 20 }, by: owner }",
        "  - { type: thing, id: rope, name: 缆绳, weight: 100, stock: { mara: 3, smuggler: 2 } }",
        "  - { type: thing, id: pearl, name: 黑珠, weight: 50, stock: { mara: 1 }, secret: true }",
        "  - { type: note, id: truth, name: 真相, text: 绝密走私计划。, secret: true }",
        "  - { type: state, id: tide, name: 潮水, value: 落 }",
        "  - { type: state, id: plot-clock, name: 暗线计时, value: 9, secret: true }",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "name: 任务",
        "language: zh-CN",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ notice: '完成「{name}」' }, { apply: reward }] }",
        "  - { type: view, id: board, name: 任务, list: quest, show: [name, text, steps, reward] }",
      ].join("\n"),
    });
    const personal = pack({
      "package.yaml": [
        "kind: plugin",
        "id: personal-story",
        "name: 个人剧情",
        "language: zh-CN",
        "needs: [quests]",
        "items:",
        "  - { type: thing, id: own-lock, name: 封印徽章, stock: { 'harbor#mara': 1 }, by: owner }",
        "  - type: runtime",
        "    id: weave",
        "    description: 玩家手上没有个人任务，或刚做了重要选择时使用。",
        "    agent: |",
        "      根据玩家最近的选择、和人物的关系、世界现在的状态，写一条只属于他的任务。",
        "      要接着他在乎的人或没做完的事，不能和世界的关键剧情冲突。",
        "    read: [story, character, place, thing, state, note, 'quests#quest']",
        "    creates: ['quests#quest']",
        "    writes: [thing]",
      ].join("\n"),
    });

    const agentRequests: ModelRequest[] = [];
    const scripted = scriptedModel([
      // Turn 1: opening
      "雾气笼罩码头，玛拉站在灯塔下。",
      // Turn 2: host calls weave
      { toolCalls: [{ name: "weave", input: {} }] },
      // Weave step 1: tries world's locked coin -> refused!
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "quests#quest",
              id: "bad-coin",
              name: "讨铜币",
              text: "拿锁住的铜币。",
              steps: ["玩家帮玛拉修好缆绳"],
              reward: {
                do: [
                  {
                    give: {
                      thing: "harbor#coin",
                      from: "harbor#mara",
                      to: "player",
                      count: 2,
                    },
                  },
                ],
              },
            },
          },
        ],
      },
      // Weave step 2: tries own package's locked thing -> ALSO refused for agent!
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "quests#quest",
              id: "bad-own",
              name: "讨徽章",
              text: "拿自己包里锁住的徽章。",
              steps: ["玩家帮玛拉修好缆绳"],
              reward: {
                do: [
                  {
                    give: {
                      thing: "personal-story#own-lock",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  },
                ],
              },
            },
          },
        ],
      },
      // Weave step 3: creates quest with unlocked rope reward -> accepted!
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "quests#quest",
              id: "mend-rope",
              name: "修补断缆",
              text: "帮玛拉把断缆绳系牢。",
              steps: ["玩家帮玛拉把断缆绳系牢"],
              reward: {
                do: [
                  {
                    give: {
                      thing: "harbor#rope",
                      from: "harbor#mara",
                      to: "player",
                      count: 1,
                    },
                  },
                ],
              },
            },
          },
        ],
      },
      // Weave step 4: final text
      "已创建个人任务「修补断缆」。",
      // Host (SAME turn!): immediately settles the newly created quest step!
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [],
              events: [
                {
                  event: "session#mend-rope.steps.1",
                  because: "玩家当场帮玛拉把断缆绳系牢。",
                },
              ],
            },
          },
        ],
      },
      "你帮玛拉系牢缆绳，她递给你一捆备用缆绳。",
    ]);

    const hostModel: Model = async (req) => {
      // Capture every request sent to the agent runtime (its system prompt starts with plugin agent rules).
      const sys = req.messages[0]?.text ?? "";
      if (sys.startsWith("You are a plugin agent")) {
        agentRequests.push(req);
      }
      return scripted(req);
    };

    const game = await openGame({
      id: "personal-story-test",
      packages: [world, quests, personal],
      store: memoryStore(),
      models: {
        host: hostModel,
        keeper: scriptedModel([keep("开场。"), keep("玩家帮玛拉修好了缆绳。")]),
        judge: silentJudge,
      },
    });
    expect(await game.agree(game.pending())).toEqual({ ok: true });

    await (
      await game.start()
    ).settled;
    // Before Turn 2: zero quests in the panel.
    expect(game.view().panels[0]?.rows).toEqual([]);

    const t2 = await (
      await game.play([{ text: "我帮玛拉把码头上的断缆绳系牢。" }])
    ).settled;
    expect(t2.ok).toBe(true);

    // 1. Panel now shows the dynamic quest; reward redeemed in the same turn!
    const view = game.view();
    expect(view.panels[0]?.rows.map((r) => r.item)).toEqual([
      "session#mend-rope",
    ]);
    expect(view.things.find((t) => t.thing.ref === "harbor#rope")?.count).toBe(
      1,
    );
    expect(
      view.things.find((t) => t.thing.ref === "harbor#coin"),
    ).toBeUndefined();
    expect(view.notices.some((n) => n.text === "完成「修补断缆」")).toBe(true);

    // 2. Agent got refusal tool responses for BOTH locked coin and own locked medal!
    expect(agentRequests.length).toBe(4);
    const toolMsgs = agentRequests[3]!.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
    expect(toolMsgs[0]).toMatch(/Refused:.*locked/);
    expect(toolMsgs[1]).toMatch(/Refused:.*locked/);
    expect(toolMsgs[2]).toBe("Created session#mend-rope.");

    // 3. ZERO secrets appeared in ANY request sent to the agent!
    const allAgentDump = JSON.stringify(agentRequests);
    for (const secretWord of [
      "密室",
      "cellar",
      "暗桩",
      "smuggler",
      "黑珠",
      "pearl",
      "真相",
      "绝密走私计划",
      "暗线计时",
      "plot-clock",
    ]) {
      expect(allAgentDump, `leaked "${secretWord}"`).not.toContain(secretWord);
    }
    // And prompt must NOT expose a direct give tool!
    expect(agentRequests[0]!.tools.map((t) => t.name)).toEqual(["create"]);

    // 4. Undo removes the created quest and reverts the reward!
    await game.undo(1);
    expect(game.view().panels[0]?.rows).toEqual([]);
    expect(game.view().things).toEqual([]);
    expect(game.view().notices).toEqual([]);
  });

  it("re-checks agent unlocked-thing rule at redemption time, allows functions to use own locked things, and checks thing stock via on: give", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
      ].join("\n"),
    });
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], reward: effect } }",
        "  - { type: trigger, id: finish, each: quest, event: steps, do: [{ apply: reward }] }",
      ].join("\n"),
    });
    const bag = pack({
      "package.yaml": [
        "kind: plugin",
        "id: bag",
        "items:",
        "  - { type: runtime, id: limit, at: check, on: give, function: limit }",
      ].join("\n"),
      "code/index.js": "",
    });
    const makePlugin = (lockedToken: boolean) =>
      pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "needs: [quests]",
          "items:",
          `  - { type: thing, id: token, name: Token, weight: 10, stock: { 'w#mara': 5 }${lockedToken ? ", by: owner" : ""} }`,
          "  - { type: runtime, id: fn-make, description: Fn make., function: fnMake, creates: ['quests#quest'], writes: [thing] }",
          "  - { type: runtime, id: ag-make, description: Agent make., agent: Create items., creates: [thing, 'quests#quest'], writes: [thing] }",
        ].join("\n"),
        "code/index.js": "",
      });

    const code = new Map<string, PackageCode>([
      [
        "bag",
        {
          limit({
            after,
          }: {
            after: readonly { weight?: number; count: number }[];
          }) {
            const grams = after.reduce(
              (s, t) => s + (t.weight ?? 0) * t.count,
              0,
            );
            return grams > 500 ? `too heavy (${grams}g)` : undefined;
          },
        },
      ],
      [
        "p",
        {
          fnMake(_input: unknown, ctx: RuntimeContext) {
            return ctx.create({
              type: "quests#quest",
              id: "fn-q",
              name: "Fn Quest",
              steps: ["Player greets Mara"],
              reward: {
                do: [
                  { give: { thing: "p#token", from: "w#mara", to: "player" } },
                ],
              },
            });
          },
        },
      ],
    ]);

    // A: Function runtime CAN create a quest rewarding own locked thing (`by: owner`)!
    const libLocked = buildLibrary([world, quests, bag, makePlugin(true)], {
      code,
    });
    const fnDraft = new Draft(libLocked, foldLog([]), 1);
    const fnOut = await invokeCallRuntime(
      fnDraft,
      libLocked.runtimes.get("p#fn-make")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect(fnOut).toEqual({ output: "session#fn-q" });

    // B: Agent runtime creates a quest while `p#token` is unlocked, PLUS tries a heavy thing with stock (refused by `bag#limit`) and a light thing (accepted).
    const store = memoryStore();
    const g1 = await openGame({
      id: "recheck",
      packages: [world, quests, bag, makePlugin(false)],
      code,
      store,
      models: {
        host: scriptedModel([
          "Opening.",
          { toolCalls: [{ name: "ag-make", input: {} }] },
          // Heavy thing with stock -> refused by on: give check, ID stays free!
          {
            toolCalls: [
              {
                name: "create",
                input: {
                  type: "thing",
                  id: "stone",
                  name: "Stone",
                  weight: 900,
                  stock: { player: 1 },
                },
              },
            ],
          },
          // Same ID with light weight -> succeeds!
          {
            toolCalls: [
              {
                name: "create",
                input: {
                  type: "thing",
                  id: "stone",
                  name: "Stone",
                  weight: 100,
                  stock: { player: 1 },
                },
              },
            ],
          },
          // Quest with currently-unlocked p#token -> succeeds!
          {
            toolCalls: [
              {
                name: "create",
                input: {
                  type: "quests#quest",
                  id: "ag-q",
                  name: "Agent Quest",
                  steps: ["Player waves at Mara"],
                  reward: {
                    do: [
                      {
                        give: {
                          thing: "p#token",
                          from: "w#mara",
                          to: "player",
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
          "Done.",
          "Turn 2 story.",
        ]),
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: silentJudge,
      },
    });
    await g1.agree(g1.pending());
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "Prepare" }])
    ).settled;
    expect(
      g1.view().things.find((t) => t.thing.ref === "session#stone")?.count,
    ).toBe(1);

    // C: Reopen with `p#token` NOW locked (`by: owner`): settling the quest step must refuse the reward at redemption time!
    const g2 = await openGame({
      id: "recheck",
      packages: [world, quests, bag, makePlugin(true)],
      code,
      store,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  held: [],
                  events: [
                    { event: "session#ag-q.steps.1", because: "Waved." },
                  ],
                },
              },
            ],
          },
          "Turn 3 story.",
        ]),
        keeper: scriptedModel([keep("T3")]),
        judge: silentJudge,
      },
    });
    await (
      await g2.play([{ text: "Wave" }])
    ).settled;
    expect(
      g2.view().things.find((t) => t.thing.ref === "p#token"),
    ).toBeUndefined();
    const events = (await store.read("recheck")).entries.map((e) => e.event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "trigger",
        trigger: "session#ag-q.reward",
        status: "refused",
        reason: expect.stringMatching(/locked/),
      }),
    );
  });
});

describe("agent runtimes acceptance: ask quota survives failed agent in-turn and after reopen", () => {
  it("preserves asked logs and remaining per-turn ask quota when an agent fails after calling a tool that used ctx.ask, both in the same turn and after reopening", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: ear",
        "items:",
        "  - { type: runtime, id: probe, description: Ask judge once., function: probe, input: { tag: text }, asks: 2 }",
        "  - { type: runtime, id: call-ag, description: Agent using probe., agent: Call probe then answer., tools: [probe], output: { ok: flag } }",
        "  - { type: runtime, id: after-ag, at: after, agent: Call probe after story., tools: [probe] }",
      ].join("\n"),
      "code/index.js": "",
    });

    const probeResults: (boolean | string | number | null)[] = [];
    const code = new Map<string, PackageCode>([
      [
        "ear",
        {
          async probe(
            input: Readonly<Record<string, Json>>,
            ctx: RuntimeContext,
          ) {
            const ans = await ctx.ask({
              question: `Question ${String(input.tag)}?`,
              about: "I mean business.",
            });
            probeResults.push(ans);
            return { ans };
          },
        },
      ],
    ]);

    const alwaysYesJudge = scriptedDecisionModel([
      { answers: { q: { kind: "boolean", probability: 0.95 } } },
      { answers: { q: { kind: "boolean", probability: 0.95 } } },
      { answers: { q: { kind: "boolean", probability: 0.95 } } },
      { answers: { q: { kind: "boolean", probability: 0.95 } } },
    ]);

    // Part 1: Same turn — agent calls probe (uses 1 of 2 asks) then fails;
    // host directly calls probe twice in the same turn: first gets `true` (uses 2/2), second gets `null` (limit reached)!
    const store1 = memoryStore();
    const g1 = await openGame({
      id: "ask-same-turn",
      packages: [MIN_WORLD, plugin],
      code,
      store: store1,
      models: {
        host: scriptedModel([
          "Opening.",
          // Turn 1 after-ag (no tool call)
          "After 1 ok.",
          // Turn 2: host calls call-ag
          { toolCalls: [{ name: "call-ag", input: {} }] },
          // call-ag calls probe("a") -> spends 1/2 ask!
          { toolCalls: [{ name: "probe", input: { tag: "a" } }] },
          // call-ag fails to submit answer on steps 2..6
          "no1",
          "no2",
          "no3",
          "no4",
          "no5",
          // Host directly calls probe("a") (call was rolled back, so it really runs! Spends 2/2 ask)
          // and probe("b") (limit already reached -> returns null!).
          {
            toolCalls: [
              { name: "probe", input: { tag: "a" } },
              { name: "probe", input: { tag: "b" } },
            ],
          },
          "Turn 2 story.",
          // Turn 2 after-ag
          "After 2 ok.",
        ]),
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: alwaysYesJudge,
      },
    });
    await g1.agree(g1.pending());
    await (
      await g1.start()
    ).settled;
    await (
      await g1.play([{ text: "Talk" }])
    ).settled;
    expect(probeResults).toEqual([true, true, null]);

    // Part 2: Reopen — agent calls probe (1/2) then fails; Turn 2 story saves while keeper fails
    // (leaving Turn 2 unsettled); reopen the game from store so `ensureSettled()` settles Turn 2
    // and runs `after-ag`, which calls probe twice: only 1 ask remains (true, then null)!
    probeResults.length = 0;
    const store2 = memoryStore();
    const failingKeeper: Model = async () => {
      throw new Error("keeper crashed");
    };
    const g2a = await openGame({
      id: "ask-reopen",
      packages: [MIN_WORLD, plugin],
      code,
      store: store2,
      models: {
        host: scriptedModel([
          "Opening.",
          "After 1 ok.",
          // Turn 2: host calls call-ag -> calls probe("x") (spends 1/2) -> fails -> host writes story.
          { toolCalls: [{ name: "call-ag", input: {} }] },
          { toolCalls: [{ name: "probe", input: { tag: "x" } }] },
          "no1",
          "no2",
          "no3",
          "no4",
          "no5",
          "Turn 2 story.",
        ]),
        keeper: scriptedModel([
          keep("T1"),
          () => failingKeeper({} as ModelRequest),
        ]),
        judge: alwaysYesJudge,
      },
    });
    await g2a.agree(g2a.pending());
    await (
      await g2a.start()
    ).settled;
    const t2a = await (await g2a.play([{ text: "Crash settle" }])).settled;
    expect(t2a.ok).toBe(false);
    expect(probeResults).toEqual([true]);

    // Verify `asked` is already persisted in the store even though call-ag failed!
    const rawState = foldLog((await store2.read("ask-reopen")).entries);
    expect(rawState.asksByTurn.get(2)?.get("ear#probe")).toBe(1);

    // Reopen the game from the same store: Turn 2 settles via ensureSettled() before Turn 3 runs.
    // `after-ag` on Turn 2 calls probe("y") (uses 2/2 -> true) and probe("z") (over limit -> null)!
    const g2b = await openGame({
      id: "ask-reopen",
      packages: [MIN_WORLD, plugin],
      code,
      store: store2,
      models: {
        host: scriptedModel([
          // Turn 2 retry's after-ag: calls probe("y"), then probe("z"), then finishes.
          { toolCalls: [{ name: "probe", input: { tag: "y" } }] },
          { toolCalls: [{ name: "probe", input: { tag: "z" } }] },
          "After 2 settled.",
          // Turn 3 host story
          "Turn 3 story.",
          // Turn 3 after-ag
          "After 3 ok.",
        ]),
        keeper: scriptedModel([keep("T2 recovered"), keep("T3")]),
        judge: alwaysYesJudge,
      },
    });
    await (
      await g2b.play([{ text: "Continue after reopen" }])
    ).settled;
    expect(probeResults).toEqual([true, true, null]);
  });

  it("keeps asked (answer: null) in the log and spends quota when a tool starts ctx.ask without awaiting it and its agent then fails", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: ear",
        "items:",
        "  - type: runtime",
        "    id: probe",
        "    description: Ask the judge.",
        "    function: probe",
        "    asks: 1",
        "    input:",
        "      fire: { kind: flag }",
        "  - type: runtime",
        "    id: call-ag",
        "    description: Calls probe then fails.",
        "    agent: Call probe.",
        "    tools: [probe]",
        "    output:",
        "      ok: { kind: flag }",
      ].join("\n"),
      "code/index.js": "",
    });

    let releaseJudge!: () => void;
    const judgeGate = new Promise<void>((r) => {
      releaseJudge = r;
    });
    let judgeCalls = 0;
    const slowJudge = scriptedDecisionModel([
      async () => {
        judgeCalls++;
        await judgeGate;
        return { answers: { q: { kind: "boolean", probability: 0.95 } } };
      },
    ]);

    const awaitedResults: (boolean | string | number | null)[] = [];
    const code = new Map<string, PackageCode>([
      [
        "ear",
        {
          async probe(
            input: Readonly<Record<string, Json>>,
            ctx: RuntimeContext,
          ) {
            if (input.fire) {
              // Start ctx.ask without awaiting its promise, then return immediately.
              void ctx
                .ask({
                  question: "Did she flinch?",
                  about: "She blinked quickly.",
                })
                .catch(() => {});
              return { fired: true };
            }
            const ans = await ctx.ask({
              question: "Second question?",
              about: "Checking quota.",
            });
            awaitedResults.push(ans);
            return { ans };
          },
        },
      ],
    ]);

    const store = memoryStore();
    const game = await openGame({
      id: "ask-unawaited-fail",
      packages: [MIN_WORLD, plugin],
      code,
      store,
      models: {
        host: scriptedModel([
          "Opening.",
          // Turn 2: host calls call-ag -> calls probe(fire: true) without awaiting ctx.ask -> fails
          { toolCalls: [{ name: "call-ag", input: {} }] },
          { toolCalls: [{ name: "probe", input: { fire: true } }] },
          "no1",
          "no2",
          "no3",
          "no4",
          "no5",
          // Host then calls probe(fire: false) directly in the same turn: quota (1) is already spent.
          { toolCalls: [{ name: "probe", input: { fire: false } }] },
          "Turn 2 story.",
        ]),
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: slowJudge,
      },
    });
    await game.agree(game.pending());

    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "Watch her eyes" }])
    ).settled;

    // Release the pending judge call and let microtasks settle to verify no late duplicate entry.
    releaseJudge();
    await Promise.resolve();
    await Promise.resolve();

    expect(judgeCalls).toBe(1);
    expect(awaitedResults).toEqual([null]);

    const { entries } = await store.read("ask-unawaited-fail");
    const askedOnTurn2 = entries
      .filter((e) => e.turn === 2 && e.event.type === "asked")
      .map((e) => e.event);
    expect(askedOnTurn2).toEqual([
      {
        type: "asked",
        runtime: "ear#probe",
        question: "Did she flinch?",
        answer: null,
      },
    ]);
    expect(foldLog(entries).asksByTurn.get(2)?.get("ear#probe")).toBe(1);
  });
});

describe("agent runtimes acceptance: host budget exhaustion still yields a story", () => {
  it("fails the agent and rolls back its writes when hostCalls runs out, while the host still writes the story", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: count, value: 0, by: owner }",
        "  - { type: runtime, id: work, description: Multi-step agent., agent: Update count then finish., writes: [count] }",
      ].join("\n"),
    });

    // hostCalls = 2:
    // - Host step 0 invokes `work` (spends 1; 1 left)
    // - `work` step 0 spends 1 (0 left), calls `change` (sets count=5 inside sub-draft)
    // - `work` step 1 tries to spend 1 -> fails ("host call limit reached") -> rolls back count=0!
    // - Host step 1 sees budget.remaining() === 0 -> toolChoice: "none" -> writes story!
    const game = await openGame({
      id: "host-budget",
      packages: [MIN_WORLD, plugin],
      store: memoryStore(),
      limits: { hostCalls: 2 },
      models: {
        host: scriptedModel([
          "Opening.",
          { toolCalls: [{ name: "work", input: {} }] },
          {
            toolCalls: [
              {
                name: "change",
                input: { state: "count", set: 5, why: "partial" },
              },
            ],
          },
          "即使助手没完成，故事依然继续。",
        ]),
        keeper: scriptedModel([keep("T1"), keep("T2")]),
        judge: silentJudge,
      },
    });
    await game.agree(game.pending());

    await (
      await game.start()
    ).settled;
    const t2 = await game.play([{ text: "Run work" }]);
    const settled = await t2.settled;
    expect(t2.story).toBe("即使助手没完成，故事依然继续。");
    expect(game.view().values["p#count"]).toBe(0);
    expect(settled.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        package: "p",
        item: "work",
        message: expect.stringMatching(/host call limit reached/),
      }),
    );
  });
});

describe("agent runtimes acceptance: after agent redelivery on failure and isolation from keeper timeout", () => {
  it("redelivers step events on the next turn after an after-agent fails, and runs with its own timeout even when the keeper times out", async () => {
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event] } }",
      ].join("\n"),
    });
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: quest, id: q1, name: First Quest, steps: [Step one, Step two] }",
      ].join("\n"),
    });
    const watcher = pack({
      "package.yaml": [
        "kind: plugin",
        "id: watcher",
        "needs: [quests]",
        "items:",
        "  - { type: state, id: seen, value: 0, by: owner }",
        "  - { type: runtime, id: watch, at: after, agent: Record delivered steps., read: ['quests#quest'], writes: [seen], output: { ok: flag } }",
      ].join("\n"),
    });

    const afterUserMsgs: string[] = [];
    let watchAttempt = 0;
    const hostModel: Model = async (req) => {
      const sys = req.messages[0]?.text ?? "";
      if (sys.startsWith("You are a plugin agent")) {
        if (req.messages.length === 2) {
          watchAttempt++;
          afterUserMsgs.push(req.messages[1]!.text);
        }
        // Attempt 1 (Turn 1): ok.
        // Attempt 2 (Turn 2, when step 1 happened): fail! (throw)
        // Attempt 3 (Turn 3): must receive Turn 2's undelivered step 1, succeed and set seen=1!
        // Attempt 4 (Turn 4): must see `(none this turn)` (no duplicate)!
        if (watchAttempt === 2) throw new Error("transient model outage");
        if (watchAttempt === 3) {
          return {
            text: "",
            toolCalls: [
              {
                id: "c1",
                name: "change",
                input: { state: "seen", add: 1, why: "got step 1" },
              },
              { id: "c2", name: "answer", input: { ok: true } },
            ],
          };
        }
        return {
          text: "",
          toolCalls: [{ id: "a1", name: "answer", input: { ok: true } }],
        };
      }
      // Host turns
      const user = req.messages.at(-1)?.text ?? "";
      if (user.includes("Do step 1")) {
        return {
          text: "",
          toolCalls: [
            {
              id: "s1",
              name: "settle",
              input: {
                held: [],
                events: [{ event: "w#q1.steps.1", because: "Done." }],
              },
            },
          ],
        };
      }
      return { text: "Story.", toolCalls: [] };
    };

    const g1 = await openGame({
      id: "after-redeliver",
      packages: [world, quests, watcher],
      store: memoryStore(),
      models: {
        host: hostModel,
        keeper: scriptedModel([keep("T1"), keep("T2"), keep("T3"), keep("T4")]),
        judge: silentJudge,
      },
    });
    await g1.agree(g1.pending());
    await (
      await g1.start()
    ).settled;
    const t2 = await (await g1.play([{ text: "Do step 1" }])).settled;
    expect(t2.ok).toBe(false);
    expect(g1.view().values["watcher#seen"]).toBe(0);
    expect(afterUserMsgs[1]).toContain("w#q1");

    const t3 = await (await g1.play([{ text: "Wait" }])).settled;
    expect(t3.ok).toBe(true);
    expect(afterUserMsgs[2]).toContain("w#q1");
    expect(g1.view().values["watcher#seen"]).toBe(1);

    await (
      await g1.play([{ text: "After" }])
    ).settled;
    expect(afterUserMsgs[3]).toContain("(none this turn)");

    // Part 2: Keeper times out -> on retry (`lastTry`), after-agent STILL gets its own `settleMs` and commits!
    const slowKeeper: Model = (req) =>
      new Promise<ModelReply>((_, reject) => {
        const onAbort = () => reject(new Error("keeper timed out"));
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });
      });

    let afterRanAfterKeeperTimeout = false;
    const g2 = await openGame({
      id: "after-keeper-timeout",
      packages: [world, quests, watcher],
      store: memoryStore(),
      limits: { settleMs: 60 },
      models: {
        host: async (req) => {
          if (req.messages[0]?.text.startsWith("You are a plugin agent")) {
            afterRanAfterKeeperTimeout = true;
            return {
              text: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "change",
                  input: { state: "seen", set: 42, why: "ran independently" },
                },
                { id: "a1", name: "answer", input: { ok: true } },
              ],
            };
          }
          return { text: "Story.", toolCalls: [] };
        },
        keeper: slowKeeper,
        judge: silentJudge,
      },
    });
    await g2.agree(g2.pending());
    // Turn 1 settle times out in keeper -> stays unsettled.
    const s1 = await (await g2.start()).settled;
    expect(s1.ok).toBe(false);
    expect(afterRanAfterKeeperTimeout).toBe(false);
    // Turn 2 triggers ensureSettled (lastTry: true): keeper times out again, then after-agent runs with fresh settleMs!
    await (
      await g2.play([{ text: "Next" }])
    ).settled;
    expect(afterRanAfterKeeperTimeout).toBe(true);
    expect(g2.view().values["watcher#seen"]).toBe(42);
  });
});

describe("agent runtimes acceptance: materials truncation, writable states without read, own secrets, and create schema", () => {
  it("truncates oversized item categories and story summaries on whole-entry boundaries with exact omitted counts, always includes writable states, and marks named own secrets", async () => {
    const notesYaml = Array.from(
      { length: 40 },
      (_, i) =>
        `  - { type: note, id: n-${String(i).padStart(2, "0")}, name: Note ${i}, text: "${"A".repeat(300)}" }`,
    ).join("\n");
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: n-00",
        "items:",
        notesYaml,
      ].join("\n"),
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: mood, value: calm, rule: Reflects recent mood. }",
        "  - { type: state, id: hidden-gauge, value: 7, rule: Private gauge., secret: true }",
        "  - { type: note, id: own-secret, text: Only this agent knows., secret: true }",
        "  - { type: note, id: unmentioned-secret, text: Never shown., secret: true }",
        // Note: `read` does NOT include `state`, yet writable `mood` and `hidden-gauge` must appear!
        "  - { type: runtime, id: inspect, description: Inspect., agent: Inspect materials., read: [note, story, own-secret], writes: [mood, hidden-gauge] }",
      ].join("\n"),
    });

    const lib = buildLibrary([world, plugin]);
    // Build a 35-turn history with 300-char summaries (> 8,000 chars total) + latest turn story.
    const logEntries = [];
    let seq = 0;
    for (let t = 1; t <= 35; t++) {
      logEntries.push({
        seq: ++seq,
        turn: t,
        event: {
          type: "story" as const,
          actions: [{ text: `Player action on turn ${t}` }],
          text: `Story body for turn ${t}.`,
          choices: [],
        },
      });
      if (t < 35) {
        logEntries.push({
          seq: ++seq,
          turn: t,
          event: {
            type: "kept" as const,
            turn: t,
            summary: `Summary-${String(t).padStart(2, "0")} ${"S".repeat(300)}`,
          },
        });
      }
    }
    const draft = new Draft(lib, foldLog(logEntries), 36);

    let capturedUser = "";
    const out = await invokeCallRuntime(
      draft,
      lib.runtimes.get("p#inspect")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          capturedUser = req.messages[1]!.text;
          return { text: "ok", toolCalls: [] };
        },
      },
    );
    expect(out).toEqual({ output: "ok" });

    // 1. `# note` truncated on whole-entry boundaries (<= 8,000 chars), every JSON line valid, exact omitted count!
    const notesMatch = /# note\n([\s\S]*?)(?:\n\n# |$)/.exec(capturedUser);
    expect(notesMatch).not.toBeNull();
    const notesBody = notesMatch![1]!;
    expect(notesBody.length).toBeLessThanOrEqual(AGENT_CATEGORY_BUDGET);
    const noteLines = notesBody.split("\n");
    const lastLine = noteLines.pop()!;
    const omitMatch = /^\.\.\. \((\d+) more omitted\)$/.exec(lastLine);
    expect(omitMatch).not.toBeNull();
    // 40 world notes + 1 named own secret = 41 visible notes total.
    expect(noteLines.length + Number(omitMatch![1])).toBe(41);
    for (const line of noteLines) {
      const jsonPart = line.startsWith("[secret] ") ? line.slice(9) : line;
      expect(() => JSON.parse(jsonPart)).not.toThrow();
    }
    // Own named secret IS marked `[secret]`; unmentioned own secret is absent!
    expect(notesBody).toContain("[secret] ");
    expect(notesBody).toContain("own-secret");
    expect(capturedUser).not.toContain("unmentioned-secret");

    // 2. `# story` fits <= 8,000 chars, keeps latest turn + packs earlier summaries newest-first!
    const storyMatch = /# story\n([\s\S]*?)(?:\n\n# |$)/.exec(capturedUser);
    expect(storyMatch).not.toBeNull();
    const storyBody = storyMatch![1]!;
    expect(storyBody.length).toBeLessThanOrEqual(AGENT_CATEGORY_BUDGET);
    expect(storyBody).toContain("Story body for turn 35.");
    expect(storyBody).toContain("Player action on turn 35");
    expect(storyBody).toContain("## Earlier summaries (newest first)");
    expect(storyBody).toContain("Summary-34");
    expect(storyBody.indexOf("Summary-34")).toBeLessThan(
      storyBody.indexOf("Summary-33"),
    );
    expect(storyBody).not.toContain("Summary-01");
    const sumOmit = /\.\.\. \((\d+) more omitted\)/.exec(storyBody);
    expect(sumOmit).not.toBeNull();
    const keptSummaryLines = storyBody
      .split("\n")
      .filter((l) => l.startsWith("- Turn "));
    expect(keptSummaryLines.length + Number(sumOmit![1])).toBe(34);

    // 3. `# Writable states` present even though `read` omitted `state`, with current value and rule!
    const writableMatch = /# Writable states\n([\s\S]*?)(?:\n\n# |$)/.exec(
      capturedUser,
    );
    expect(writableMatch).not.toBeNull();
    const writableBody = writableMatch![1]!;
    expect(writableBody).toContain('"ref":"p#mood"');
    expect(writableBody).toContain('"value":"calm"');
    expect(writableBody).toContain('"rule":"Reflects recent mood."');
    expect(writableBody).toContain('[secret] {"ref":"p#hidden-gauge"');
    expect(writableBody).toContain('"value":7');
  });

  it("generates accurate YAML-shaped create parameter schemas from creates, type fields, and writes", () => {
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: quests",
        "items:",
        "  - type: type",
        "    id: quest",
        "    fields:",
        "      steps: [event]",
        "      reward: effect",
        "      rank: { kind: number, min: 1, max: 5, optional: true }",
      ].join("\n"),
    });
    const personal = pack({
      "package.yaml": [
        "kind: plugin",
        "id: personal",
        "needs: [quests]",
        "items:",
        "  - type: runtime",
        "    id: weave",
        "    description: Weave quest.",
        "    agent: Create a quest.",
        "    creates: ['quests#quest']",
        "    writes: [thing]",
      ].join("\n"),
    });
    const lib = buildLibrary([MIN_WORLD, quests, personal]);
    const tool = buildAgentCreateTool(lib.runtimes.get("personal#weave")!, lib);
    expect(tool.name).toBe("create");
    expect(tool.input.required).toEqual(["type", "name", "steps", "reward"]);
    expect(tool.input.additionalProperties).toBe(false);
    const props = tool.input.properties as Record<string, Record<string, Json>>;
    expect(props.type).toMatchObject({ enum: ["quests#quest"] });
    expect(props.steps).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 20,
    });
    expect(props.rank).toMatchObject({
      type: "number",
      minimum: 1,
      maximum: 5,
    });
    expect(props.reward).toMatchObject({
      type: "object",
      required: ["do"],
    });
    const rewardJson = JSON.stringify(props.reward);
    expect(rewardJson).toContain("give");
    expect(rewardJson).not.toContain('"set"');
    expect(rewardJson).not.toContain('"add"');
    expect(rewardJson).not.toContain("Not permitted");
    expect(rewardJson).toContain("by: owner");
    expect(rewardJson).toContain("<package>#<id>");

    // Also verify state-only writes exposes set/add (not give) and colliding fields across types collapse to `{}` when differing.
    const multi = pack({
      "package.yaml": [
        "kind: plugin",
        "id: multi",
        "needs: [quests]",
        "items:",
        "  - type: state",
        "    id: gold",
        "    name: Gold",
        "    kind: number",
        "    initial: 0",
        "  - type: type",
        "    id: task",
        "    fields:",
        "      rank: { kind: text }",
        "      reward: effect",
        "  - type: runtime",
        "    id: make",
        "    description: Make either.",
        "    agent: Create items.",
        "    creates: ['quests#quest', task]",
        "    writes: [gold]",
      ].join("\n"),
    });
    const lib2 = buildLibrary([MIN_WORLD, quests, multi]);
    const tool2 = buildAgentCreateTool(lib2.runtimes.get("multi#make")!, lib2);
    const props2 = tool2.input.properties as Record<
      string,
      Record<string, Json>
    >;
    // `rank` differs between quest (number) and task (text) -> unconstrained `{}`.
    expect(props2.rank).toEqual({});
    // `reward` is identical across both types -> keeps effect schema with set/add only (no give).
    const rewardJson2 = JSON.stringify(props2.reward);
    expect(rewardJson2).toContain('"set"');
    expect(rewardJson2).toContain('"add"');
    expect(rewardJson2).not.toContain('"give"');
  });
});

describe("agent runtimes audit-7 regressions", () => {
  it("refuses direct copies of visible secrets in answer.notice, create, and public change values while allowing secret states, tells, unmentioned secrets, and retries", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: note, id: hidden-text, name: DarkwaterCodename, text: DarkwaterTreasureMarker, secret: true }",
        "  - { type: note, id: unseen-note, name: UnseenWord, text: UnseenBody, secret: true }",
        "  - { type: state, id: pub, value: blank }",
        "  - { type: state, id: pub-list, value: [] }",
        "  - { type: state, id: sec-box, value: blank, secret: true }",
        "  - { type: runtime, id: leak-test, description: Task., agent: Write., read: [hidden-text], writes: [pub, pub-list, sec-box], creates: [character], output: { notice: text, tell: text } }",
      ].join("\n"),
    });
    const lib = buildLibrary([MIN_WORLD, plugin]);
    const rt = lib.runtimes.get("p#leak-test")!;

    // 1. Secret copies in create, public change (set & push), and answer.notice are all refused;
    // writing to secret state and using unmentioned secret word succeed; clean retry commits.
    const draft1 = new Draft(lib, foldLog([]), 1);
    const reqs1: ModelRequest[] = [];
    const model1 = scriptedModel([
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "character",
              id: "copy1",
              name: "DarkwaterCodename",
              text: "Safe.",
            },
          },
          {
            name: "create",
            input: {
              type: "character",
              id: "copy2",
              name: "Safe",
              text: "DarkwaterTreasureMarker",
            },
          },
          {
            name: "create",
            input: {
              type: "character",
              id: "hidden-text",
              name: "Safe",
              text: "Safe.",
            },
          },
          {
            name: "change",
            input: { state: "pub", set: "p#hidden-text", why: "x" },
          },
          {
            name: "change",
            input: { state: "pub-list", push: "DarkwaterCodename", why: "x" },
          },
          {
            name: "change",
            input: { state: "sec-box", set: "DarkwaterCodename", why: "x" },
          },
          {
            name: "create",
            input: {
              type: "character",
              id: "guessed",
              name: "UnseenWord",
              text: "Allowed guess.",
            },
          },
          {
            name: "answer",
            input: {
              notice:
                "Found DarkwaterCodename p#hidden-text DarkwaterTreasureMarker",
              tell: "DarkwaterCodename",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "answer",
            input: {
              notice: "All clear at the harbor.",
              tell: "DarkwaterCodename",
            },
          },
        ],
      },
    ]);
    const out1 = await invokeCallRuntime(
      draft1,
      rt,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          reqs1.push(req);
          return model1(req);
        },
      },
    );
    expect(out1).toEqual({
      output: { notice: "All clear at the harbor.", tell: "DarkwaterCodename" },
    });
    const replies1 = reqs1[1]!.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
    expect(replies1[0]).toMatch(/Refused:.*\[secret\]/);
    expect(replies1[1]).toMatch(/Refused:.*\[secret\]/);
    // An ID alone is a short word the author picked, not the secret.
    expect(replies1[2]).toBe("Created session#hidden-text.");
    expect(replies1[3]).toMatch(/Refused:.*\[secret\]/);
    expect(replies1[4]).toMatch(/Refused:.*\[secret\]/);
    expect(replies1[5]).toMatch(/^Changed p#sec-box:/);
    expect(replies1[6]).toBe("Created session#guessed.");
    expect(replies1[7]).toMatch(/Refused:.*\[secret\]/);
    expect(draft1.value({ kind: "host" }, "p#pub")).toBe("blank");
    expect(draft1.value({ kind: "host" }, "p#pub-list")).toEqual([]);
    expect(draft1.value({ kind: "host" }, "p#sec-box")).toBe(
      "DarkwaterCodename",
    );
    expect(draft1.state.created.has("session#copy1")).toBe(false);
    expect(draft1.state.created.has("session#copy2")).toBe(false);
    expect(draft1.state.created.has("session#guessed")).toBe(true);
    expect(draft1.state.notices.map((n) => n.text)).toEqual([
      "All clear at the harbor.",
    ]);
  });

  it("marks only events packed into # Events as delivered, and shrinks individually oversized events so they never block later ones", async () => {
    const quests = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: type, id: quest, fields: { steps: [event], extra: { kind: list, optional: true } } }",
        "  - { type: runtime, id: watch, at: after, agent: Watch., read: [quest], output: { ok: flag } }",
      ].join("\n"),
    });

    // Part A: three 3,200-char quests complete in Turn 1 -> Turn 1 delivers a & b, Turn 2 delivers c, Turn 3 gets (none).
    const worldA = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        ...["a", "b", "c"].map(
          (k) =>
            `  - { type: quest, id: ${k}, name: Quest ${k}, steps: [Do ${k}], text: "${k.repeat(3_200)}" }`,
        ),
      ].join("\n"),
    });
    const agentPromptsA: string[] = [];
    const storeA = memoryStore();
    const scriptedA = scriptedModel([
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [],
              events: ["a", "b", "c"].map((k) => ({
                event: `w#${k}.steps.1`,
                because: "Done.",
              })),
            },
          },
        ],
      },
      "Turn 1 story.",
      { toolCalls: [{ name: "answer", input: { ok: true } }] },
      "Turn 2 story.",
      { toolCalls: [{ name: "answer", input: { ok: true } }] },
      "Turn 3 story.",
      { toolCalls: [{ name: "answer", input: { ok: true } }] },
    ]);
    const gameA = await openGame({
      id: "partial-deliver",
      packages: [worldA, quests],
      store: storeA,
      models: {
        host: async (req) => {
          if (req.messages[0]?.text.startsWith("You are a plugin agent")) {
            agentPromptsA.push(req.messages[1]!.text);
          }
          return scriptedA(req);
        },
        keeper: scriptedModel([keep("T1"), keep("T2"), keep("T3")]),
        judge: silentJudge,
      },
    });
    await gameA.agree(gameA.pending());
    await (
      await gameA.start()
    ).settled;
    await (
      await gameA.play([{ text: "Next" }])
    ).settled;
    await (
      await gameA.play([{ text: "More" }])
    ).settled;

    const deliveredA = (await storeA.read("partial-deliver")).entries
      .map((e) => e.event)
      .filter((e) => e.type === "delivered");
    expect(deliveredA).toEqual([
      {
        type: "delivered",
        runtime: "p#watch",
        steps: ["w#a.steps.1", "w#b.steps.1"],
      },
      { type: "delivered", runtime: "p#watch", steps: ["w#c.steps.1"] },
    ]);
    expect(agentPromptsA[0]!.split("\n\n")[0]).toContain(
      "... (1 more omitted)",
    );
    expect(agentPromptsA[1]!.split("\n\n")[0]).toContain('"ref":"w#c"');
    expect(agentPromptsA[2]!.split("\n\n")[0]).toBe(
      "# Events\n(none this turn)",
    );

    // Part B: individually oversized events shrink to item ref/name & step and
    // still deliver cleanly without malformed JSON and without blocking a normal event after them.
    const worldB = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        `  - { type: quest, id: big-text, name: Big Text, steps: [Step text], text: "${"T".repeat(8_500)}" }`,
        `  - { type: quest, id: big-extra, name: Big Extra, steps: [Step extra], extra: [${["E", "F", "G"].map((c) => `"${c.repeat(3_100)}"`).join(", ")}] }`,
        "  - { type: quest, id: small, name: Small, steps: [Step small], text: Short. }",
      ].join("\n"),
    });
    const agentPromptsB: string[] = [];
    const storeB = memoryStore();
    const scriptedB = scriptedModel([
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [],
              events: ["big-text", "big-extra", "small"].map((k) => ({
                event: `w#${k}.steps.1`,
                because: "Done.",
              })),
            },
          },
        ],
      },
      "Turn 1 story.",
      { toolCalls: [{ name: "answer", input: { ok: true } }] },
    ]);
    const gameB = await openGame({
      id: "shrink-deliver",
      packages: [worldB, quests],
      store: storeB,
      models: {
        host: async (req) => {
          if (req.messages[0]?.text.startsWith("You are a plugin agent")) {
            agentPromptsB.push(req.messages[1]!.text);
          }
          return scriptedB(req);
        },
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    await gameB.agree(gameB.pending());
    await (
      await gameB.start()
    ).settled;
    const eventsBlock = agentPromptsB[0]!.split("\n\n")[0]!;
    const eventJsonLines = eventsBlock.split("\n").slice(1);
    expect(eventJsonLines).toHaveLength(3);
    const parsed = eventJsonLines.map(
      (l) => JSON.parse(l) as Record<string, unknown>,
    );
    expect(parsed.map((x) => (x.item as Record<string, unknown>).ref)).toEqual([
      "w#big-text",
      "w#big-extra",
      "w#small",
    ]);
    // Both big ones fell back to ref/name + step/event.
    expect(parsed[0]).toEqual({
      item: { ref: "w#big-text", name: "Big Text" },
      step: "w#big-text.steps.1",
      event: "Step text",
      left: 0,
    });
    expect(parsed[1]!.step).toBe("w#big-extra.steps.1");
    expect(parsed[1]!.event).toBe("Step extra");
    expect((parsed[2]!.item as Record<string, unknown>).text).toBe("Short.");
    const deliveredB = (await storeB.read("shrink-deliver")).entries
      .map((e) => e.event)
      .filter((e) => e.type === "delivered");
    expect(deliveredB).toEqual([
      {
        type: "delivered",
        runtime: "p#watch",
        steps: ["w#big-text.steps.1", "w#big-extra.steps.1", "w#small.steps.1"],
      },
    ]);
  });

  it("runs mixed function and agent after runtimes in authored package order while preserving forward tool references", async () => {
    const order1 = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: n, value: 0, by: owner }",
        "  - { type: runtime, id: first, at: after, agent: Call helper., tools: [helper], output: { ok: flag } }",
        "  - { type: runtime, id: second, at: after, function: second, writes: [n] }",
        "  - { type: runtime, id: helper, description: Set 4., function: helper, writes: [n] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const order2 = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: n, value: 0, by: owner }",
        "  - { type: runtime, id: first, at: after, function: firstFn, writes: [n] }",
        "  - { type: runtime, id: second, at: after, agent: Add., writes: [n], output: { ok: flag } }",
      ].join("\n"),
      "code/index.js": "",
    });

    const store1 = memoryStore();
    const g1 = await openGame({
      id: "after-order-1",
      packages: [MIN_WORLD, order1],
      code: new Map<string, PackageCode>([
        [
          "p",
          {
            helper(_i: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "n", set: 4, why: "from helper" });
              return { ok: true };
            },
            second(_i: unknown, ctx: RuntimeContext) {
              const seen = ctx.get("n");
              ctx.change({ state: "n", add: 1, why: "inc" });
              return { notice: `saw ${String(seen)}` };
            },
          },
        ],
      ]),
      store: store1,
      models: {
        host: scriptedModel([
          "Story.",
          {
            toolCalls: [
              { name: "helper", input: {} },
              { name: "answer", input: { ok: true } },
            ],
          },
        ]),
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    await g1.agree(g1.pending());
    await (
      await g1.start()
    ).settled;
    expect([...g1.library.runtimes.keys()]).toEqual([
      "p#first",
      "p#second",
      "p#helper",
    ]);
    expect(g1.view().values["p#n"]).toBe(5);
    expect(g1.view().notices.map((n) => n.text)).toEqual(["saw 4"]);
    // Also verifies `after` agent calling a tool function leaves `recentRuntimes` empty (item 11).
    const log1 = (await store1.read("after-order-1")).entries;
    expect(log1.map((e) => e.event)).toContainEqual(
      expect.objectContaining({
        type: "call",
        by: { kind: "runtime", ref: "p#first" },
        runtime: "p#helper",
      }),
    );
    expect(foldLog(log1).recentRuntimes).toEqual([]);

    const g2 = await openGame({
      id: "after-order-2",
      packages: [MIN_WORLD, order2],
      code: new Map<string, PackageCode>([
        [
          "p",
          {
            firstFn(_i: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "n", set: 10, why: "first" });
            },
          },
        ],
      ]),
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "Story.",
          {
            toolCalls: [
              { name: "change", input: { state: "n", add: 2, why: "second" } },
              { name: "answer", input: { ok: true } },
            ],
          },
        ]),
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    await g2.agree(g2.pending());
    await (
      await g2.start()
    ).settled;
    expect(g2.view().values["p#n"]).toBe(12);
  });

  it("enforces wall-clock settleMs on both call and after agents even when a synchronous tool blocks past the deadline", async () => {
    for (const at of ["call", "after"] as const) {
      const plugin = pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - { type: state, id: n, value: 0, by: owner }",
          `  - { type: runtime, id: dojob, at: ${at}, description: Work., agent: Work., tools: [slow], output: { ok: flag } }`,
          "  - { type: runtime, id: slow, description: Slow., function: slow, writes: [n] }",
        ].join("\n"),
        "code/index.js": "",
      });
      const store = memoryStore();
      const agentReply = {
        toolCalls: [
          { name: "slow", input: {} },
          { name: "answer", input: { ok: true } },
        ],
      };
      const game = await openGame({
        id: `sync-timeout-${at}`,
        packages: [MIN_WORLD, plugin],
        code: new Map<string, PackageCode>([
          [
            "p",
            {
              slow(_i: unknown, ctx: RuntimeContext) {
                const start = performance.now();
                while (performance.now() - start < 60) {
                  // Busy-wait synchronously past settleMs while codeMs is large.
                }
                ctx.change({ state: "n", set: 23, why: "slowly" });
                return { notice: "slowly" };
              },
            },
          ],
        ]),
        store,
        limits: { settleMs: 15, codeMs: 1_000 },
        models: {
          host: scriptedModel(
            at === "call"
              ? [
                  { toolCalls: [{ name: "dojob", input: {} }] },
                  agentReply,
                  "Story.",
                ]
              : ["Story.", agentReply],
          ),
          keeper: scriptedModel([keep("T1")]),
          judge: silentJudge,
        },
      });
      await game.agree(game.pending());
      const settled = await (await game.start()).settled;
      expect(settled.ok).toBe(false);
      expect(settled.problems).toContainEqual(
        expect.objectContaining({
          level: "error",
          package: "p",
          item: "dojob",
          message: expect.stringMatching(/timed out/),
        }),
      );
      expect(game.view().values["p#n"]).toBe(0);
      expect(game.view().notices).toEqual([]);
      const calls = (await store.read(`sync-timeout-${at}`)).entries
        .map((e) => e.event)
        .filter((e) => e.type === "call");
      expect(calls).toEqual([]);
    }
  });

  it("never caches failed runtime calls within one reply in agents or the host, while preserving agent sequential state changes", async () => {
    // Part A: agent same-reply `finish(), change(n=1), finish()` and `toggle` (1 -> 0 -> 1).
    const pluginA = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: n, value: 0, by: owner }",
        "  - { type: state, id: done, value: false, by: owner }",
        "  - { type: runtime, id: runit, description: Work., agent: Work., tools: [finish], writes: [n], output: { ok: flag } }",
        "  - { type: runtime, id: finish, description: Finish., function: finish, writes: [done] }",
      ].join("\n"),
      "code/index.js": "",
    });
    let finishRuns = 0;
    const libA = buildLibrary([MIN_WORLD, pluginA], {
      code: new Map<string, PackageCode>([
        [
          "p",
          {
            finish(_i: unknown, ctx: RuntimeContext) {
              finishRuns++;
              if (ctx.get("n") !== 1) throw new Error("not ready");
              ctx.change({ state: "done", set: true, why: "ready" });
              return "done";
            },
          },
        ],
      ]),
    });

    const draftSame = new Draft(libA, foldLog([]), 1);
    const outSame = await invokeCallRuntime(
      draftSame,
      libA.runtimes.get("p#runit")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: scriptedModel([
          {
            toolCalls: [
              { name: "finish", input: {} },
              { name: "change", input: { state: "n", set: 1, why: "prep" } },
              { name: "finish", input: {} },
            ],
          },
          { toolCalls: [{ name: "answer", input: { ok: true } }] },
        ]),
      },
    );
    expect(outSame).toEqual({ output: { ok: true } });
    expect(finishRuns).toBe(2);
    expect(draftSame.value({ kind: "host" }, "p#done")).toBe(true);

    const draftToggle = new Draft(libA, foldLog([]), 1);
    const outToggle = await invokeCallRuntime(
      draftToggle,
      libA.runtimes.get("p#runit")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: scriptedModel([
          {
            toolCalls: [
              { name: "change", input: { state: "n", set: 1, why: "step" } },
              { name: "change", input: { state: "n", set: 0, why: "step" } },
              { name: "change", input: { state: "n", set: 1, why: "step" } },
            ],
          },
          { toolCalls: [{ name: "answer", input: { ok: true } }] },
        ]),
      },
    );
    expect(outToggle).toEqual({ output: { ok: true } });
    expect(draftToggle.value({ kind: "host" }, "p#n")).toBe(1);
    expect(draftToggle.events.filter((e) => e.type === "change")).toHaveLength(
      3,
    );

    // Part B: host calling a failing agent twice in the same reply re-runs it instead of reusing the error.
    const pluginB = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: runtime, id: flaky, description: Flaky., agent: Work., output: { ok: flag } }",
      ].join("\n"),
    });
    let agentCalls = 0;
    const storeB = memoryStore();
    const gB = await openGame({
      id: "host-same-reply-fail",
      packages: [MIN_WORLD, pluginB],
      store: storeB,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              { name: "flaky", input: {} },
              { name: "flaky", input: {} },
            ],
          },
          () => {
            agentCalls++;
            throw new Error("transient failure");
          },
          () => {
            agentCalls++;
            return { toolCalls: [{ name: "answer", input: { ok: true } }] };
          },
          "Story.",
        ]),
        keeper: scriptedModel([keep("T1")]),
        judge: silentJudge,
      },
    });
    await gB.agree(gB.pending());
    await (
      await gB.start()
    ).settled;
    expect(agentCalls).toBe(2);
    const loggedCalls = (await storeB.read("host-same-reply-fail")).entries
      .map((e) => e.event)
      .filter((e) => e.type === "call");
    expect(loggedCalls).toHaveLength(1);
  });

  it("rejects oversized agent input without running and emits no partial lines for oversized notes, writable states, or squeezed summaries", async () => {
    const world = pack({
      "package.yaml": [
        "kind: world",
        "id: w",
        "start: pier",
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        `  - { type: note, id: a, text: "${"A".repeat(9_000)}" }`,
        "  - { type: note, id: b, text: Short. }",
      ].join("\n"),
    });
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        `  - { type: state, id: n, value: [${["X", "Y", "Z"].map((c) => `"${c.repeat(3_100)}"`).join(", ")}], rule: Keep items. }`,
        "  - { type: runtime, id: worker, description: Work., agent: Work., read: [story, note], writes: [n], input: { a: text, b: text, c: text } }",
      ].join("\n"),
    });
    const lib = buildLibrary([world, plugin]);
    const rt = lib.runtimes.get("p#worker")!;
    const logEntries = [
      {
        seq: 1,
        turn: 1,
        event: {
          type: "story" as const,
          actions: [],
          text: "Old.",
          choices: [],
        },
      },
      {
        seq: 2,
        turn: 1,
        event: {
          type: "kept" as const,
          turn: 1,
          summary: `First ${"L".repeat(290)}`,
        },
      },
      {
        seq: 3,
        turn: 2,
        event: {
          type: "story" as const,
          actions: [{ text: "hello" }],
          text: "S".repeat(8_100),
          choices: [],
        },
      },
    ];

    // 1. Oversized input JSON (> 8,000 chars) is rejected immediately without invoking the model.
    const model1 = scriptedModel(["Should not run."]);
    const res1 = await invokeCallRuntime(
      new Draft(lib, foldLog(logEntries), 3),
      rt,
      { kind: "host" },
      { a: "A".repeat(4_000), b: "B".repeat(4_000), c: "C" },
      { model: model1, random: () => 0.5, codeMs: 500, settleMs: 500 },
    );
    expect(res1).toEqual({ error: expect.stringMatching(/too long/i) });
    expect(model1.requests).toHaveLength(0);

    // 2. Normal input runs; oversized first note, oversized writable list, and squeezed earlier summary
    // all emit only `... (N more omitted)` with zero partial lines.
    const model2 = scriptedModel(["Done."]);
    const res2 = await invokeCallRuntime(
      new Draft(lib, foldLog(logEntries), 3),
      rt,
      { kind: "host" },
      { a: "short", b: "short", c: "C" },
      { model: model2, random: () => 0.5, codeMs: 500, settleMs: 500 },
    );
    expect(res2).toEqual({ output: "Done." });
    const prompt = model2.requests[0]!.messages[1]!.text;
    expect(prompt).toContain("# Writable states\n... (1 more omitted)");
    expect(prompt).toContain("# note\n... (2 more omitted)");
    expect(prompt).toContain(
      "## Earlier summaries (newest first)\n... (1 more omitted)",
    );
    expect(prompt).not.toContain("- Turn 1:");
    for (const line of prompt.split("\n")) {
      if (line.startsWith("{")) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("gives agents identical unknown-state refusals for unmentioned secret items and missing names in change and create while keeping function diagnostics intact", async () => {
    const plugin = pack({
      "package.yaml": [
        "kind: plugin",
        "id: p",
        "items:",
        "  - { type: state, id: n, value: 0, by: owner }",
        "  - { type: state, id: m, value: 0, by: owner }",
        "  - { type: state, id: hidden, value: SECRET, secret: true }",
        "  - { type: thing, id: ownconcealed, secret: true }",
        "  - { type: type, id: quest, fields: { prize: effect } }",
        "  - { type: runtime, id: task, description: Work., agent: Work., read: [state], writes: [n], creates: [quest], output: { ok: flag } }",
        "  - { type: runtime, id: fn, description: Fn., function: fn, writes: [n] }",
      ].join("\n"),
      "code/index.js": "",
    });
    const lib = buildLibrary([MIN_WORLD, plugin], {
      code: new Map<string, PackageCode>([
        [
          "p",
          {
            fn(_i: unknown, ctx: RuntimeContext) {
              ctx.change({ state: "hidden", set: "x", why: "fn attempt" });
            },
          },
        ],
      ]),
    });

    // 1. Agent: hidden state, hidden non-state, and missing state all return identical `unknown state`
    // in both `change` and `create`, while public `m` still names `writes` and author notices are logged.
    const draftA = new Draft(lib, foldLog([]), 1);
    const reqsA: ModelRequest[] = [];
    const modelA = scriptedModel([
      {
        toolCalls: [
          { name: "change", input: { state: "hidden", set: "x", why: "try" } },
          {
            name: "change",
            input: { state: "ownconcealed", set: "x", why: "try" },
          },
          { name: "change", input: { state: "missing", set: "x", why: "try" } },
          { name: "change", input: { state: "m", set: 1, why: "try" } },
          {
            name: "create",
            input: {
              type: "quest",
              id: "q1",
              name: "Q1",
              prize: { do: [{ set: { hidden: "x" } }] },
            },
          },
          {
            name: "create",
            input: {
              type: "quest",
              id: "q2",
              name: "Q2",
              prize: { do: [{ set: { missing: "x" } }] },
            },
          },
        ],
      },
      { toolCalls: [{ name: "answer", input: { ok: true } }] },
    ]);
    const outA = await invokeCallRuntime(
      draftA,
      lib.runtimes.get("p#task")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          reqsA.push(req);
          return modelA(req);
        },
      },
    );
    expect(outA).toEqual({ output: { ok: true } });
    const repliesA = reqsA[1]!.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.text);
    expect(repliesA[0]).toBe('Refused hidden: unknown state "hidden"');
    expect(repliesA[1]).toBe(
      'Refused ownconcealed: unknown state "ownconcealed"',
    );
    expect(repliesA[2]).toBe('Refused missing: unknown state "missing"');
    expect(repliesA[3]).toContain('add "m" to "writes"');
    expect(repliesA[4]).toBe('Refused: unknown state "hidden"');
    expect(repliesA[5]).toBe('Refused: unknown state "missing"');
    expect(
      draftA.problems.filter(
        (p) =>
          p.level === "notice" &&
          p.message.includes('add "hidden" to "writes"'),
      ),
    ).toHaveLength(2);

    // 2. Function runtime still reports the author-facing `writes` suggestion.
    const draftF = new Draft(lib, foldLog([]), 1);
    const outF = await invokeCallRuntime(
      draftF,
      lib.runtimes.get("p#fn")!,
      { kind: "host" },
      {},
      { random: () => 0.5, codeMs: 5_000 },
    );
    expect(outF).toEqual({ error: "the runtime failed" });
    expect(draftF.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "fn",
        message: expect.stringMatching(/add "hidden" to "writes"/),
      }),
    );
  });

  it("stops a secret the agent typed from reaching players by any way out, says which words, and leaves everyday words and the author's own alone", async () => {
    const plugin = pack({
      "package.yaml": JSON.stringify({
        kind: "plugin",
        id: "p",
        items: [
          {
            type: "note",
            id: "lamp",
            name: "灯",
            text: 'The duke hired smugglers. The **prince** is the assassin.\n- 王子是刺客。\nMara said, "The baker isn\'t to blame. Ask the duke." Then she left.\n## Background\nThey call it an "accident".\nほんとうはかれがやった。',
            clue: "He limps on the left.",
            secret: true,
          },
          {
            type: "note",
            id: "letter",
            name: "密信",
            text: "Sign with <b>raven</b>.",
            secret: true,
          },
          // Far too long for a pattern; it must not break any call below
          {
            type: "note",
            id: "tome",
            name: "长卷",
            text: "秘史".repeat(33_000),
            secret: true,
          },
          // Every way of setting a sentence apart that a copy leaves out
          {
            type: "note",
            id: "marks",
            name: "Night plan",
            text: [
              "> The duke lied.\n+ Mara burned the map.\n~~The baker was framed.~~ The miller hid it.",
              "| Who | What |\n| Mara | The ferryman forged it. |",
              "1) The watchman took a bribe.\n2、没人看守大门。\n三、仓库里藏了人。\n3.老管家调换了钥匙。\n- [x] The oil was drained.",
              "«The abbot hid it.» Then he vanished. {The rope was cut.} The sexton fled.[1] The cargo sank.(Only Ann knew.)",
              "Truth: The clerk did it.\n真相：老医师换了药。\nIt was quiet. Tom\nlied. 他是\n凶手。",
              "هل هو؟ الأمير هو القاتل.\nនេះជាការកុហក។ ព្រះអង្គម្ចាស់គឺជាឃាតករ។\nそれは嘘です．彼がやった．",
              "**Fact:** The abbess forged the will.\n- **The Prince** — He hired two smugglers.\n[Aside] The clock was stopped.",
              "**线索:** 井水被人下了药。\n（一）钟楼的绳子断了。\n① 公爵雇了走私犯。\n【内情】港口并没有断油。\n- **船夫**——他故意放走了人。",
              "Ask [the old keeper](keeper.md) about the lens. | The bell rang.<br>He burned the harbor map. |",
              "「綱を切った」そう言って彼女は消えた。玛拉说“那个「药」是假的货色。”",
              "【秘密】彼は、犯人だ。\nマラは「あの『鍵』は偽物だ。」と言った。",
              "【真相】小满把[镜片](l.md)藏在[地窖](c.md)里。\nElle a dit : « Le “chef” est ici. »",
            ].join("\n"),
            secret: true,
          },
          {
            type: "playbook",
            id: "ambush",
            name: "Chapel scene",
            summary: "They wait behind the chapel.",
            text: "Slowly.",
            secret: true,
          },
          { type: "note", id: "status-note", name: "status", secret: true },
          { type: "state", id: "ledger", value: { status: "open" } },
          { type: "state", id: "gold", name: "gold", value: 5, secret: true },
          {
            type: "state",
            id: "culprit",
            name: "progress",
            value: "the old ferryman",
            secret: true,
          },
          { type: "state", id: "helper", value: "玛拉", secret: true },
          { type: "state", id: "mood", value: "是", secret: true },
          { type: "state", id: "safe", value: "8350", secret: true },
          {
            type: "note",
            id: "ferry",
            name: "老船工",
            text: "他在码头撑船。其实他是凶手。",
            secret: true,
          },
          { type: "note", id: "pier", name: "码头", text: "他在码头撑船。" },
          { type: "state", id: "set", value: 0, secret: true },
          { type: "state", id: "journal", value: "" },
          {
            type: "state",
            id: "report",
            kind: "record",
            fields: { status: "text" },
          },
          {
            type: "type",
            id: "status-card",
            fields: { status: "text", more: "record" },
          },
          { type: "type", id: "bounty", fields: { reward: "effect" } },
          { type: "place", id: "status", name: "Status House" },
          { type: "state", id: "count", value: 0 },
          {
            type: "trigger",
            id: "found",
            when: { count: { min: 3 } },
            do: [{ notice: "灯亮了：The prince is the assassin." }],
          },
          {
            type: "runtime",
            id: "jot",
            description: "Write a line.",
            function: "jot",
            input: { line: "text" },
            writes: ["journal"],
          },
          {
            type: "runtime",
            id: "hint",
            description: "Give the author's hint.",
            function: "hint",
            input: { about: "text", status: { kind: "text", optional: true } },
          },
          {
            type: "runtime",
            id: "task",
            description: "Task.",
            agent: "Work.",
            read: [
              "lamp",
              "letter",
              "tome",
              "ferry",
              "marks",
              "ambush",
              "status-note",
            ],
            writes: [
              "journal",
              "ledger",
              "report",
              "count",
              "gold",
              "culprit",
              "helper",
              "mood",
              "safe",
              "set",
            ],
            creates: ["note", "character", "status-card", "bounty"],
            tools: ["jot", "hint"],
            output: { notice: "text" },
          },
        ],
      }),
      "code/index.js": "",
    });
    const code: PackageCode = {
      jot({ line }: { line: string }, ctx: RuntimeContext) {
        ctx.change({ state: "journal", set: line, why: "Noted." });
        return { notice: `Journal: ${line}` };
      },
      hint: () => ({
        notice: "Remember the status: the prince is the assassin.",
      }),
    };
    const lib = buildLibrary([MIN_WORLD, plugin], {
      code: new Map([["p", code]]),
    });
    type Call = readonly [name: string, input: Record<string, Json>];
    const run = async (...calls: readonly Call[]) => {
      const draft = new Draft(lib, foldLog([]), 1);
      let reply: string | undefined;
      let step = 0;
      const out = await invokeCallRuntime(
        draft,
        lib.runtimes.get("p#task")!,
        { kind: "host" },
        {},
        {
          random: () => 0.5,
          codeMs: 5_000,
          settleMs: 5_000,
          model: async (req) => {
            if (step === calls.length) reply = req.messages.at(-1)!.text;
            const [name, input] = calls[step] ?? [
              "answer",
              { notice: "Done." },
            ];
            step += 1;
            return { text: "", toolCalls: [{ id: `c${step}`, name, input }] };
          },
        },
      );
      return { draft, reply, out };
    };
    const change = (state: string, set: Json, why = "x") =>
      ["change", { state, set, why }] as const;

    const refused = [
      [["jot", { line: "the prince is  THE assassin." }], "p#lamp"],
      [["answer", { notice: "Rumor: the prince is the assassin!" }], "p#lamp"],
      [change("journal", "The prince is the assassin, they say"), "p#lamp"],
      [["answer", { notice: "原来王子是刺客" }], "p#lamp"],
      [["answer", { notice: "The baker isn’t to blame!" }], "p#lamp"],
      [["answer", { notice: "Then she left." }], "p#lamp"],
      [["answer", { notice: "ほんとうはかれがやった" }], "p#lamp"],
      [["answer", { notice: "He limps on the left." }], "p#lamp"],
      [["answer", { notice: "看见一盏灯。" }], "p#lamp"],
      [["answer", { notice: "Sign with &lt;b>raven&lt;/b>." }], "p#letter"],
      [change("journal", "It is the old ferryman’s boat."), "p#culprit"],
      [["answer", { notice: "Try 8350." }], "p#safe"],
      [change("count", 1, "It was **the old ferryman**(again)."), "p#culprit"],
      [
        ["create", { type: "note", name: "n", text: "p#gold is low" }],
        "p#gold",
      ],
      [["answer", { notice: "They wait behind the chapel" }], "p#ambush"],
      [change("ledger", { "Night plan": "x" }), "p#marks"],
      [
        [
          "create",
          {
            type: "status-card",
            name: "n",
            status: "fine",
            more: { "The rope was cut": 1 },
          },
        ],
        "p#marks",
      ],
      // What an effect will write, and a field that the agent made up
      [
        [
          "create",
          {
            type: "bounty",
            name: "n",
            reward: {
              do: [{ set: { journal: "The prince is the assassin." } }],
            },
          },
        ],
        "p#lamp",
      ],
      [
        ["create", { type: "character", name: "n", "The rope was cut": 1 }],
        "p#marks",
      ],
      // Marks around a copy hide nothing
      [["answer", { notice: "<The rope was cut>" }], "p#marks"],
      ...[
        "The duke lied.",
        "| _Mara_ burned the map |",
        "The baker was framed.",
        "The miller\nhid it.",
        "The ferryman forged it.",
        "The watchman took a bribe.",
        "没人看守大门",
        "仓库里藏了人",
        "**老管家**调换了「钥匙」",
        "The oil was drained.",
        "The abbot hid it.",
        "Then he vanished.",
        "The rope was cut.",
        "The sexton fled.",
        "The cargo sank.",
        "Only Ann knew.",
        "The clerk did it.",
        "老医师换了药。",
        "Tom lied.",
        "他是凶手。",
        "الأمير هو القاتل.",
        "ព្រះអង្គម្ចាស់គឺជាឃាតករ",
        "彼がやった",
        "The abbess forged the will.",
        "He hired two smugglers.",
        "The clock was stopped.",
        "井水被人下了药",
        "钟楼的绳子断了",
        "公爵雇了走私犯",
        "港口并没有断油",
        "他故意放走了人",
        "Ask the old keeper about the lens.",
        "He burned the harbor map.",
        "そう言って彼女は消えた",
        "那个药是假的货色",
        "彼は、犯人だ",
        "あの『鍵』は偽物だ",
        "小满把镜片藏在地窖里",
        "Le chef est ici.",
      ].map((notice) => [["answer", { notice }], "p#marks"] as const),
    ] as const;
    for (const [[name, input], ref] of refused) {
      const { draft, reply, out } = await run([name, { ...input }]);
      expect(reply, ref).toMatch(/^Refused: players would read ".+\[secret\]/s);
      expect(out).toEqual({ output: { notice: "Done." } });
      expect(draft.state.notices.map((n) => n.text)).toEqual(["Done."]);
      expect(draft.events.map((e) => e.type)).toEqual(["notice", "call"]);
      expect(draft.problems.map((p) => p.message)).toEqual([
        `Agent "p#task" was stopped from showing players something of secret "${ref}"`,
      ]);
    }

    const allowed = [
      // IDs and names of states, a public name, and a field called like a secret
      ["answer", { notice: "Gold and lamp oil show progress." }],
      change("journal", "玛拉来了。"),
      // One word of a secret text
      change("journal", "accident", "In the background, an accident."),
      // A value that is an everyday word, and a sentence the author also wrote in public
      ["answer", { notice: "是的，他在码头撑船。" }],
      ["create", { type: "note", name: "set", text: "A set of cups." }],
      // A name that the state's own field has
      change("ledger", { status: "closed" }),
      // Only the secret state itself holds it
      change("culprit", "the old ferryman's son", "The old plan changed."),
      // The author's own words, set off by the agent
      change("count", 3),
      ["hint", { about: "p#lamp" }],
      // Fields and parameters that somebody called like a secret, and where a new one is
      change("report", { status: "open" }),
      ["hint", { about: "x", status: "calm" }],
      ["create", { type: "status-card", name: "n", status: "fine", more: {} }],
      ["create", { type: "character", name: "Bo", at: "p#status" }],
      [
        "create",
        { type: "bounty", name: "n", reward: { do: [{ set: { count: 1 } }] } },
      ],
    ] as const;
    for (const [name, input] of allowed) {
      const { draft, reply } = await run([name, { ...input }]);
      expect(reply ?? "", name).not.toContain("[secret]");
      expect(draft.problems).toEqual([]);
    }

    // What the agent was shown stays a secret after it has changed the state itself
    const later = await run(change("culprit", "caught"), [
      "answer",
      { notice: "It was the old ferryman." },
    ]);
    expect(later.reply).toMatch(
      /^Refused: players would read "the old ferryman"/,
    );
  });

  it("answers the same about a hidden state and a missing one when a character is named", async () => {
    const lib = buildLibrary([
      MIN_WORLD,
      pack({
        "package.yaml": [
          "kind: plugin",
          "id: p",
          "items:",
          "  - { type: state, id: n, value: 0 }",
          "  - { type: state, id: hidden, value: 0, secret: true }",
          "  - { type: runtime, id: task, description: Work., agent: Work., writes: [n], output: { ok: flag } }",
        ].join("\n"),
      }),
    ]);
    const replies: string[] = [];
    let step = 0;
    await invokeCallRuntime(
      new Draft(lib, foldLog([]), 1),
      lib.runtimes.get("p#task")!,
      { kind: "host" },
      {},
      {
        random: () => 0.5,
        codeMs: 5_000,
        settleMs: 5_000,
        model: async (req) => {
          if (step++ > 0) {
            replies.push(
              ...req.messages
                .filter((m) => m.role === "tool")
                .map((m) => m.text),
            );
            return {
              text: "",
              toolCalls: [{ id: "a", name: "answer", input: { ok: true } }],
            };
          }
          return {
            text: "",
            toolCalls: ["hidden", "missing"].map((state) => ({
              id: state,
              name: "change",
              input: { state, character: "w#mara", add: 1, why: "x" },
            })),
          };
        },
      },
    );
    expect(replies).toEqual([
      'Refused hidden: unknown state "hidden"',
      'Refused missing: unknown state "missing"',
    ]);
  });

  it("uses bound agent writable states per state consistently across buildLibrary and inspectRuleLock", () => {
    const sentence = "Tell the player about the signal.";
    const makeFiles = (extraRuntime: string) =>
      new Map([
        [
          "package.yaml",
          [
            "kind: plugin",
            "id: p",
            "items:",
            "  - { type: state, id: n, value: 0, by: owner }",
            "  - { type: state, id: other, value: 0, by: owner }",
            `  - ${extraRuntime}`,
          ].join("\n"),
        ],
        ["rules.md", `---\ntype: rule\n---\n- ${sentence}\n`],
        [
          "covel.lock.yaml",
          formatRuleLock({
            rules: [
              {
                sentence,
                confirmed: true,
                items: [
                  {
                    type: "trigger",
                    id: "done",
                    when: { n: { min: 1 } },
                    do: [{ notice: "Triggered." }],
                  },
                ],
              },
            ],
            effects: [],
          }),
        ],
      ]);

    // 1. Agent writes `n`: neither buildLibrary nor inspectRuleLock flags `n` as stuck.
    const filesN = makeFiles(
      "{ type: runtime, id: writer, description: W., agent: Work., writes: [n] }",
    );
    const libN = buildLibrary([MIN_WORLD, loadPackage(filesN)]);
    expect(libN.problems).toEqual([]);
    expect([...inspectRuleLock(filesN).findings.values()]).toEqual([]);

    // 2. Agent writes only `other`: BOTH buildLibrary and inspectRuleLock flag `n` as stuck.
    const filesOther = makeFiles(
      "{ type: runtime, id: writer, description: W., agent: Work., writes: [other] }",
    );
    const libOther = buildLibrary([MIN_WORLD, loadPackage(filesOther)]);
    expect(libOther.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "done",
        message: expect.stringMatching(/p#n/),
      }),
    );
    expect([...inspectRuleLock(filesOther).findings.values()]).toContainEqual(
      expect.objectContaining({
        stuck: { partly: false, states: ["p#n"] },
      }),
    );

    // 3. Broken agent declaring `writes: [n]` (bad tools) is not bound: BOTH still flag `n` as stuck.
    const filesBroken = makeFiles(
      "{ type: runtime, id: writer, description: W., agent: Work., writes: [n], tools: [missing] }",
    );
    const libBroken = buildLibrary([MIN_WORLD, loadPackage(filesBroken)]);
    expect(libBroken.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "done",
        message: expect.stringMatching(/p#n/),
      }),
    );
    expect([...inspectRuleLock(filesBroken).findings.values()]).toContainEqual(
      expect.objectContaining({
        stuck: { partly: false, states: ["p#n"] },
      }),
    );
  });
});
