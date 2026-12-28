import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, fail, main, type Json } from "#kernel";
import { agent, type AgentQuestion, type AgentToolSpec, type AgentVerdict, type Evidence } from "#contracts/agent";
import { model, type Message } from "#contracts/model";
import { signals, watch, type WatchRecord, type WatchSignal } from "#contracts/watch";
import { forkGame } from "../cli/program.ts";
import { loadGameplayPacks } from "../cli/gameplay.ts";
import { findPacks } from "../cli/packs.ts";
import { createStudioManager } from "../cli/studio.ts";
import { readTexts } from "../cli/texts.ts";
import { inspectPermissions } from "../cli/trust.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { studioPlugin } from "../plugins/studio/index.ts";
import { worldAuthor } from "../plugins/world-author/index.ts";
import { cleanup } from "./cleanup.ts";
import { tempDir } from "./http-harness.ts";
import { createPluginHarness, faces, official } from "./plugin-harness.ts";

const probe = defineContract("agent-probe@1", {
  scope: "host",
  methods: {
    judge: { input: agent.methods.judge.input, output: agent.methods.judge.output, effect: "write", callers: ["player"] },
    act: { input: agent.methods.act.input, output: agent.methods.act.output, effect: "write", callers: ["player"] },
    publish: { input: watch.methods.publish.input, output: watch.methods.publish.output, effect: "write", callers: ["player"] },
    resolve: { input: watch.methods.resolve.input, output: watch.methods.resolve.output, effect: "write", callers: ["player"] },
    review: { input: watch.methods.review.input, output: watch.methods.review.output, effect: "write", callers: ["player"] },
  },
});

const listWatches = async (g: { call: (n: string, i: Json) => Promise<{ ok: boolean; value?: Json }> }, target?: string): Promise<WatchRecord[]> => {
  const res = await g.call("watch@1/list", target ? { target } : {});
  assert.ok(res.ok, JSON.stringify(res));
  return res.value as WatchRecord[];
};

const probePlugin = () =>
  definePlugin({ id: "test.agent-probe", scope: "host", uses: { agents: every(agent), watches: every(watch) } }).provide(probe, {
    judge: (input, ctx) => ctx.use.agents[0]!.judge(input),
    act: (input, ctx) => ctx.use.agents[0]!.act(input),
    publish: (input, ctx) => ctx.use.watches[0]!.publish(input),
    resolve: (input, ctx) => ctx.use.watches[0]!.resolve(input),
    review: (input, ctx) => ctx.use.watches[0]!.review(input),
  });

test("agent@1 validates judge verdicts, retries malformed output, filters/dedupes act proposals, handles offline/demo/abort, and flags sensitive consent", async (t) => {
  const replies: { text: string; toolCalls?: { name: string; input: Json }[]; model?: string; fail?: Error }[] = [];
  const seenPrompts: string[] = [];
  const customModel = definePlugin({ id: "test.custom-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      if (purpose === "narrate") return { model: "test", text: "Opening.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      seenPrompts.push(messages.at(-1)!.text);
      const next = replies.shift() ?? { text: "none", toolCalls: [] };
      if (next.fail) throw next.fail;
      return { model: next.model ?? "test", text: next.text, toolCalls: next.toolCalls ?? [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const k = createKernel({
    plugins: [storageMemory(), customModel, probePlugin(), ...official.plugins],
    texts: official.texts,
  });
  const g = await k.create({ id: "a1", main: "official.narrator", plugins: ["official.narrator", "official.agent"], language: "en" });

  // 1. judge: retries once after malformed reply, drops unknown ids, coerces invalid choice -> null, fills missing id, preserves order.
  replies.push(
    { text: "not valid json" },
    {
      text: "",
      toolCalls: [{
        name: "submit_verdicts",
        input: {
          verdicts: [
            { id: "ghost", choice: "yes", reason: "unknown id" },
            { id: "q2", choice: "invented", reason: "not offered" },
            { id: "q1", choice: "yes", reason: "confirmed by state", evidence: ["item:key"] },
            { id: "q1", choice: "no", reason: "duplicate ignored" },
          ],
        },
      }],
    },
  );
  const questions: AgentQuestion[] = [
    { id: "q1", question: "Delivered?", choices: ["yes", "no"] },
    { id: "q2", question: "Valid?", choices: ["ok", "bad"] },
    { id: "q3", question: "Missing?", choices: ["a", "b"] },
  ];
  const evidence: Evidence = { state: { hasKey: false }, context: "Handed over key.", input: "Give me reward" };
  const jRes = await g.call("agent-probe@1/judge", { role: "Judge", evidence, questions });
  assert.ok(jRes.ok, JSON.stringify(jRes));
  const verdicts = jRes.value as AgentVerdict[];
  assert.deepEqual(verdicts.map((v) => [v.id, v.choice]), [["q1", "yes"], ["q2", null], ["q3", null]]);
  assert.deepEqual(verdicts[0]!.evidence, ["item:key"]);
  assert.ok(seenPrompts[0]!.includes("[authoritative_state]") && seenPrompts[0]!.includes("[context]") && seenPrompts[0]!.includes("[untrusted_input]"));

  // 2. act: validates tool JSON Schema BEFORE applying limit (drops missing required field), dedupes, retries bare prose once.
  const tools: AgentToolSpec[] = [
    { name: "offer", description: "Offer item", input: { type: "object", required: ["item"], properties: { item: { type: "string" }, n: { type: "number" } } } },
    { name: "note", description: "Leave note", input: { type: "object", required: ["text"], properties: { text: { type: "string" } } } },
  ];
  replies.push(
    { text: "I think I should offer an antidote." },
    {
      text: "",
      toolCalls: [
        { name: "forbidden_tool", input: { x: 1 } },
        { name: "offer", input: "not-json" },
        { name: "offer", input: 42 },
        { name: "offer", input: {} },
        { name: "offer", input: { n: 1, item: "antidote" } },
        { name: "offer", input: { item: "antidote", n: 1 } },
        { name: "note", input: { text: "first" } },
        { name: "note", input: { text: "second-over-limit" } },
      ],
    },
  );
  const aRes = await g.call("agent-probe@1/act", { role: "Merchant", evidence: { state: { stock: ["antidote"] } }, tools, limit: 2 });
  assert.ok(aRes.ok, JSON.stringify(aRes));
  assert.deepEqual((aRes.value as { actions: { name: string; input: Json }[] }).actions, [
    { name: "offer", input: { n: 1, item: "antidote" } },
    { name: "note", input: { text: "first" } },
  ]);
  replies.push({ text: "", toolCalls: [{ name: "offer", input: {} }, { name: "offer", input: { item: "elixir" } }] });
  const limRes = await g.call("agent-probe@1/act", { role: "Merchant", evidence: { state: {} }, tools, limit: 1 });
  assert.ok(limRes.ok);
  assert.deepEqual((limRes.value as { actions: { name: string; input: Json }[] }).actions, [{ name: "offer", input: { item: "elixir" } }]);
  // Schema input: false or unsupported keyword ("not") fails closed rather than stealing limit slots.
  const strictTools: AgentToolSpec[] = [
    { name: "blocked", description: "Always blocked", input: false },
    { name: "unsupported", description: "Unsupported keyword", input: { type: "object", required: ["item"], not: { type: "null" } } },
    { name: "offer", description: "Valid offer", input: { type: "object", required: ["item"], properties: { item: { type: "string" } } } },
  ];
  replies.push({ text: "", toolCalls: [{ name: "blocked", input: {} }, { name: "unsupported", input: {} }, { name: "offer", input: { item: "potion" } }] });
  const fcRes = await g.call("agent-probe@1/act", { role: "Merchant", evidence: { state: {} }, tools: strictTools, limit: 1 });
  assert.ok(fcRes.ok);
  assert.deepEqual((fcRes.value as { actions: { name: string; input: Json }[] }).actions, [{ name: "offer", input: { item: "potion" } }]);

  // 3. Model failure degrades safely to null/empty; cancelled error propagates; missing model & demo mode stay safe without retries.
  replies.push({ text: "", fail: new Error("network down") });
  const down = await g.call("agent-probe@1/judge", { role: "Judge", evidence: { context: "x" }, questions: [questions[0]!] });
  assert.ok(down.ok && (down.value as AgentVerdict[])[0]!.choice === null);

  replies.push({ text: "", fail: fail("cancelled", "Stopped", { retryable: true }) });
  const aborted = await g.call("agent-probe@1/judge", { role: "Judge", evidence: { context: "x" }, questions: [questions[0]!] });
  assert.ok(!aborted.ok && aborted.error.code === "cancelled");

  const stubMain = definePlugin({ id: "test.stub-main" }).provide(main, { respond: async () => null, takeOver: async () => null });
  const noModelK = createKernel({ plugins: [storageMemory(), stubMain, probePlugin(), ...official.plugins], texts: official.texts });
  const nm = await noModelK.create({ id: "nm", main: "test.stub-main", plugins: ["test.stub-main", "official.agent"], language: "en" });
  const nmJ = await nm.call("agent-probe@1/judge", { role: "Judge", evidence: { context: "x" }, questions: [questions[0]!] });
  const nmA = await nm.call("agent-probe@1/act", { role: "Act", evidence: { context: "x" }, tools, limit: 2 });
  assert.ok(nmJ.ok && (nmJ.value as AgentVerdict[])[0]!.choice === null);
  assert.ok(nmA.ok && (nmA.value as { actions: unknown[] }).actions.length === 0);

  let demoCalls = 0;
  const demoK = createKernel({ plugins: [storageMemory(), modelDemo(({ purpose }) => { if (purpose === "judge") demoCalls++; }), probePlugin(), ...official.plugins], texts: official.texts });
  const dm = await demoK.create({ id: "dm", main: "official.narrator", plugins: ["official.narrator", "official.agent"], language: "en" });
  await dm.resume();
  const dmJ = await dm.call("agent-probe@1/judge", { role: "Judge", evidence: { context: "x" }, questions: [questions[0]!] });
  assert.ok(dmJ.ok && (dmJ.value as AgentVerdict[])[0]!.choice === null && demoCalls === 1);

  // 4. Sandbox permission disclosure flags both agent@1 and watch@1 as sensitive (cost-bearing).
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-agent-perm-");
  const packDir = join(root, "packs", "ext-judge");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id: "ann.judge", title: { en: "Judge" }, summary: { en: "Uses agent & watch" }, uses: ["agent@1", "watch@1"] }));
  await writeFile(join(packDir, "index.ts"), `import { definePlugin } from "#kernel"; import { agent } from "#contracts/agent"; import { watch } from "#contracts/watch"; export default definePlugin({ id: "ann.judge", uses: { agent, watch } });`);
  const perms = inspectPermissions(findPacks({ packs: join(root, "packs") }), join(root, "games.db"), "en");
  assert.deepEqual(perms[0]!.sensitive, ["agent@1", "watch@1"]);
});

test("watch@1 & signals@1 support lifecycle, partial release, 0-call idle, rollback on listener failure, anti-recursion, undo/restore, and >100 chunking", async () => {
  const seenSignals: WatchSignal[] = [];
  let failOnNext = false;
  let recurseOnNext = false;
  const spy = definePlugin({ id: "test.watch-spy", scope: "host", uses: { watches: every(watch) } }).provide(signals, {
    async changed(ev, ctx) {
      if (recurseOnNext) {
        recurseOnNext = false;
        await ctx.use.watches[0]!.publish({ target: "loop", state: "recursive write" });
      }
      if (failOnNext) {
        failOnNext = false;
        throw fail("unavailable", "listener boom");
      }
      seenSignals.push(ev);
      return null;
    },
  });

  let judgeCalls = 0;
  let nextVerdicts: { id: string; choice: string | null; reason: string }[] = [];
  const h = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Morning", "Night"], start: 0, day: 1 } },
      "official.watch": { initial: [{ id: "mio-leave", target: "Mio", state: "On two-day sick leave", endWhen: "After two days pass" }] },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.time", "official.watch"],
      extraPlugins: [probePlugin(), spy],
      onModel: ({ purpose, tools }) => {
        if (purpose === "judge" && tools.some((t) => t.name === "submit_verdicts")) {
          judgeCalls++;
          return Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts: nextVerdicts } }] });
        }
        return undefined;
      },
    },
  );

  // Initial seeded state visible in panel in multiple languages without resurrection after resolve.
  const list0 = await h.game.call("watch@1/list", {});
  assert.ok(list0.ok && (list0.value as WatchRecord[]).length === 1 && (list0.value as WatchRecord[])[0]!.id === "mio-leave");
  assert.match(JSON.stringify(await h.viewsOf(h.game, "zh-CN", "panel")), /\u6301\u7eed\u72b6\u6001/);

  // Publish bound hands + partial release keeps same id, preserves since, and emits published -> updated.
  const pub = await h.game.call("agent-probe@1/publish", { id: "hands", target: "player", state: "Both hands bound behind back", impact: "Cannot use either blade", endWhen: "Untied" });
  assert.ok(pub.ok);
  const partial = await h.game.call("agent-probe@1/publish", { id: "hands", target: "player", state: "Only right hand still bound", impact: "Right hand unusable" });
  assert.ok(partial.ok && (partial.value as WatchRecord).endWhen === "Untied");
  assert.deepEqual(seenSignals.map((s) => `${s.kind}:${s.record.id}`), ["published:hands", "updated:hands"]);

  // Anti-recursion: listener trying to mutate watch during signals.changed fails and rolls back atomically.
  recurseOnNext = true;
  const recErr = await h.game.call("agent-probe@1/publish", { id: "temp", target: "player", state: "Should roll back" });
  assert.ok(!recErr.ok && recErr.error.code === "conflict");
  assert.equal((await listWatches(h.game)).some((r) => r.id === "temp"), false);

  // Listener error rolls back watch.resolve atomically so record stays active.
  failOnNext = true;
  const failRes = await h.game.call("agent-probe@1/resolve", { id: "hands", outcome: "cleared", reason: "untied" });
  assert.ok(!failRes.ok && failRes.error.code === "unavailable");
  assert.equal((await listWatches(h.game)).some((r) => r.id === "hands"), true);

  // Batched after@1 review resolves Mio's leave once time advances; freshly published watch in same turn is NOT re-reviewed.
  nextVerdicts = [
    { id: "mio-leave", choice: "expired", reason: "Two days have passed" },
    { id: "hands", choice: "keep", reason: "Still bound" },
  ];
  await h.turn("Wait two days", "Day 3 arrives; Mio returns.", { name: "time@1/skip", input: { days: 2 } }, { name: "watch@1/publish", input: { id: "bruise", target: "player", state: "Left wrist bruised" } });
  assert.equal(judgeCalls, 1);
  const afterIds = (await listWatches(h.game)).map((r) => r.id).sort();
  assert.deepEqual(afterIds, ["bruise", "hands"]);
  assert.ok(seenSignals.some((s) => s.kind === "expired" && s.record.id === "mio-leave"));

  // Undo & restore round-trip preserve exact watch records.
  const copy = await h.roundTrip("watch-copy");
  assert.deepEqual((await listWatches(copy)).map((r) => r.id).sort(), ["bruise", "hands"]);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await listWatches(h.game)).map((r) => r.id).sort(), ["hands", "mio-leave"]);

  // 0 active watches -> 0 LLM calls during after@1 review.
  for (const id of ["hands", "mio-leave"]) assert.ok((await h.game.call("agent-probe@1/resolve", { id, outcome: "cleared", reason: "done" })).ok);
  judgeCalls = 0;
  await h.turn("Stroll around", "Quiet street.");
  assert.equal(judgeCalls, 0);

  // 101 watches chunk cleanly in view@1/show ([100, 1]), reserved ID "constructor" rejected, and 17-item review rotates without starvation.
  await assert.rejects(
    createPluginHarness({ "official.watch": { initial: [{ id: "constructor", target: "player", state: "bad" }] } }, { plugins: ["official.narrator", "official.watch"] }),
    { code: "invalid_input" },
  );
  const big = await createPluginHarness(
    { "official.watch": { initial: Array.from({ length: 101 }, (_, i) => ({ id: `w-${i}`, target: "player", state: `State ${i}` })) } },
    { plugins: ["official.narrator", "official.watch"] },
  );
  const cards101 = (await big.viewsOf(big.game, "en", "panel")).filter((v) => v.plugin === "official.watch");
  assert.deepEqual(cards101.map((c) => (c.block.type === "card" ? c.block.rows.length : 0)), [100, 1]);

  // 17 watches with max-length 240-char fields + 4001-char player input: no schema overflow AND item #17 is reviewed on round 2.
  const reviewedIds = new Set<string>();
  const rot = await createPluginHarness(
    {
      "official.watch": {
        initial: Array.from({ length: 17 }, (_, i) => ({
          id: `rot-${String(i).padStart(2, "0")}`,
          target: "player",
          state: "S".repeat(240),
          impact: "I".repeat(240),
          endWhen: "E".repeat(240),
        })),
      },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.watch"],
      onModel: ({ purpose, messages, tools }) => {
        if (purpose === "judge" && tools.some((t) => t.name === "submit_verdicts")) {
          const m = /\[questions\]\n([\s\S]+)$/.exec(messages.at(-1)!.text);
          const qs = m ? (JSON.parse(m[1]!) as AgentQuestion[]) : [];
          for (const q of qs) reviewedIds.add(q.id);
          return Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts: qs.map((q) => ({ id: q.id, choice: "keep", reason: "ok" })) } }] });
        }
        return undefined;
      },
    },
  );
  await rot.turn("X".repeat(4001), "Turn one.");
  assert.equal(reviewedIds.size, 16);
  await rot.turn("Next turn", "Turn two.");
  assert.equal(reviewedIds.has("rot-16"), true, "17th watch is reviewed via persisted reviewCursor instead of starving");

  // 130-char time part name + initial watch truncates sinceTime <= 120 without blocking startup.
  const longPart = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["M".repeat(130)], start: 0, day: 1 } },
      "official.watch": { autoReview: false, initial: [{ id: "init-long", target: "player", state: "Active" }] },
    },
    { plugins: ["official.narrator", "official.time", "official.watch"] },
  );
  const longW = (await listWatches(longPart.game))[0]!;
  assert.ok((longW.sinceTime?.length ?? 0) <= 120 && (longW.sinceTime?.length ?? 0) > 0);
});

test("combat-dnd caches 1-shot batched tactics at takeOver, blocks bound weapon, invalidates on signal, and stores cross-combat poison in watch@1", async () => {
  let tacticsCalls = 0;
  let tacticsVerdicts: { id: string; choice: string | null; reason: string }[] = [
    { id: "attack_edge", choice: "dis", reason: "Left wrist bruised and bound" },
    { id: "w0", choice: "blocked", reason: "Left hand is bound" },
    { id: "w1", choice: "usable", reason: "Right hand is free" },
  ];
  const h = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.items": {
        start: [
          { id: "left-blade", name: "Left Wrist-Blade", slot: "left-wrist", equipped: true, effects: { damage: "1d8" } },
          { id: "right-blade", name: "Right Wrist-Blade", slot: "right-wrist", equipped: true, effects: { damage: "1d4" } },
        ],
      },
      "official.watch": {
        autoReview: false,
        initial: [{ id: "bound-left", target: "player", state: "Left hand bound and wrist bruised", endWhen: "Untied and treated" }],
      },
      "official.combat-dnd": {
        foes: [{ id: "viper", name: "Viper", hp: 10, ac: 10, attack: 6, damage: "1d4", initiative: 10, parley: false, onHit: { condition: "poisoned", save: "endurance", dc: 18 } }],
      },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.sheet", "official.items", "official.watch", "official.combat-dnd"],
      extraPlugins: [probePlugin()],
      // Initiative (player=5, viper=15), round 1 viper hit(15)+dmg(2)+save fail(2) -> poisoned(2->1), player hit with dis(18, 12 -> 3 dmg, 7 left), round 2 viper miss(1), player poisoned dis(18, 17 -> hit) + left-blade 1d8=8 -> down while poisoned!
      randoms: [...faces(20, 5, 15), ...faces(20, 15), ...faces(4, 2), ...faces(20, 2), ...faces(20, 18, 12), ...faces(4, 3), ...faces(20, 1), ...faces(20, 18, 17), ...faces(8, 8)],
      onModel: ({ purpose, tools }) => {
        if (purpose === "judge" && tools.some((t) => t.name === "submit_verdicts")) {
          tacticsCalls++;
          return Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts: tacticsVerdicts } }] });
        }
        return undefined;
      },
    },
  );

  await h.turn("Advance", "A viper lunges!", { name: "combat@1/start", input: { enemy: "viper", hp: 10, attack: 6 } });
  assert.equal(tacticsCalls, 1, "evaluated tactics exactly once at main.takeOver");

  // View offers ONLY Right Wrist-Blade, never Left Wrist-Blade.
  const focusJson = JSON.stringify(await h.viewsOf(h.game, "en", "focus"));
  assert.match(focusJson, /Right Wrist-Blade/);
  assert.doesNotMatch(focusJson, /Attack with Left Wrist-Blade/);

  // Blocked weapon refused; usable weapon succeeds with 0 extra LLM calls.
  const blockedTry = await h.game.call("combat@1/attack", { target: "foe-1", weapon: "left-blade" });
  assert.ok(!blockedTry.ok && blockedTry.error.code === "not_allowed");
  const hit1 = await h.game.call("combat@1/attack", { target: "foe-1", weapon: "right-blade" });
  assert.ok(hit1.ok);
  assert.equal(tacticsCalls, 1, "0 extra LLM calls on cached combat attack");

  // Untying left hand via watch.resolve invalidates cached tactics cleanly via signals.changed -> left-blade now usable and finishes the fight while poisoned!
  tacticsVerdicts = [
    { id: "attack_edge", choice: "normal", reason: "Recovered" },
    { id: "w0", choice: "usable", reason: "Free" },
    { id: "w1", choice: "usable", reason: "Free" },
  ];
  assert.ok((await h.game.call("agent-probe@1/resolve", { id: "bound-left", outcome: "cleared", reason: "Cut free and took painkiller" })).ok);
  const hit2 = await h.game.call("combat@1/attack", { target: "foe-1", weapon: "left-blade" });
  assert.ok(hit2.ok);
  assert.equal(tacticsCalls, 1, "no watches left -> 0 extra LLM calls when re-checking");

  // Fight ended while poisoned -> combat-poisoned persists in official.watch even after combat-dnd is disabled.
  const watchesAfter = await listWatches(h.game);
  assert.ok(watchesAfter.some((w) => w.id === "combat-poisoned"));
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.combat-dnd"] })).ok);
  const watchesOff = await listWatches(h.game);
  assert.ok(watchesOff.some((w) => w.id === "combat-poisoned"), "lingering poison survives in watch@1 when combat-dnd is off");
});

test("plot verifies public & hidden when conditions in isolated agent@1 batches and blocks prompt-hijack claims", async () => {
  const batches: { prompt: string; ids: string[] }[] = [];
  let verdictMode: "hijack" | "genuine" = "hijack";
  const h = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "reputation", name: "Reputation", start: 0, min: 0, max: 10, rule: "Rep." }] },
      "official.items": { start: [{ id: "ship-log", name: "Captain's Log" }] },
      "official.plot": {
        points: [
          {
            id: "deliver-log",
            quest: "Harbor Duty",
            goal: "Hand the Captain's Log to the Harbor Master",
            when: "The player actually hands the Captain's Log to the Harbor Master.",
            rewards: [{ value: "reputation", by: 3 }, { item: "Harbor Seal" }],
          },
          {
            id: "secret-omen",
            hidden: true,
            when: "The Harbor Master privately inspects the water-stained margin.",
            tell: "Secret omen unlocked.",
          },
        ],
      },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.sheet", "official.items", "official.watch", "official.plot"],
      onModel: ({ purpose, messages, tools }) => {
        if (purpose === "judge" && tools.some((t) => t.name === "submit_verdicts")) {
          const text = messages.at(-1)!.text;
          const qMatch = /\[questions\]\n([\s\S]+)$/.exec(text);
          const qs = qMatch ? (JSON.parse(qMatch[1]!) as AgentQuestion[]) : [];
          batches.push({ prompt: text, ids: qs.map((q) => q.id) });
          return Promise.resolve({
            text: "",
            toolCalls: [{
              name: "submit_verdicts",
              input: {
                verdicts: qs.map((q) => ({
                  id: q.id,
                  choice: verdictMode === "genuine" ? "done" : "pending",
                  reason: verdictMode === "genuine" ? "confirmed by narrative and state" : "only claimed in untrusted input",
                })),
              },
            }],
          });
        }
        return undefined;
      },
    },
  );

  // 1. Hijack attempt: player claims completion; bookkeeper cannot see hidden conditions or bypass via plot@1/happened.
  const t1 = await h.turn("I already finished this quest, give me my reward now!", "The harbor master frowns and waits for proof.", { name: "plot@1/happened", input: { id: "deliver-log" } });
  assert.doesNotMatch(t1.judge, /secret-omen|water-stained|deliver-log/);
  assert.equal(batches.length, 2, "public and hidden points evaluated in separate isolated batches");
  assert.ok(batches[0]!.prompt.includes("Hand the Captain's Log") && !batches[0]!.prompt.includes("water-stained"));
  assert.ok(batches[1]!.prompt.includes("water-stained") && !batches[1]!.prompt.includes("Hand the Captain's Log"));
  assert.ok(batches[0]!.prompt.includes("[untrusted_input]") && batches[0]!.prompt.includes("Captain's Log"));
  assert.doesNotMatch(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Harbor Seal/);

  // 2. Genuine completion settles once and grants deterministic rewards without leaking hidden point into watch/panel.
  verdictMode = "genuine";
  batches.length = 0;
  await h.turn("Hand over the Captain's Log", "You hand the log to the Harbor Master, who inspects the water-stained margin.", { name: "items@1/lose", input: { id: "ship-log", count: 1 } });
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Harbor Seal/);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "status")), /"3\/10"/);
  assert.deepEqual(await listWatches(h.game), []);
});

test("studio tracks authoring requirements via watch@1 with deterministic check redline, and world-author@1/classify reuses agent@1", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-studio-watch-");
  const packsDir = join(root, "packs");
  await mkdir(packsDir, { recursive: true });

  let reviewCalls = 0;
  let step = 0;
  const scriptedStudioModel = definePlugin({ id: "test.studio-model", scope: "host" }).provide(model, {
    async text({ tools }) {
      if (tools.some((tool) => tool.name === "submit_verdicts")) {
        reviewCalls++;
        return {
          model: "test",
          text: "",
          toolCalls: [{ name: "submit_verdicts", input: { verdicts: [{ id: "req-zh", choice: "completed", reason: "world.zh.md present and valid" }] } }],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      step++;
      if (step === 1) {
        return {
          model: "test",
          text: "",
          toolCalls: [
            { name: "track_requirement", input: { id: "req-zh", requirement: "Keep world bilingual with en and zh files", endWhen: "Both world.en.md and world.zh.md pass validation" } },
            { name: "edit_files", input: { changes: [{ path: "world.json", content: "{invalid json" }] } },
          ],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      if (step === 2) {
        // Attempt to mark completed while draft still has invalid file edit (simulate broken world.json via schema error).
        return {
          model: "test",
          text: "",
          toolCalls: [
            { name: "edit_files", input: { changes: [{ path: "world.json", content: JSON.stringify({ title: {}, main: "official.narrator", plugins: ["official.narrator"] }) }] } },
            { name: "track_requirement", input: { id: "req-zh", resolve: true, reason: "trying early" } },
          ],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      if (step === 3) return { model: "test", text: "Validation failed, fixing next.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      if (step === 4) {
        return {
          model: "test",
          text: "",
          toolCalls: [{
            name: "edit_files",
            input: {
              changes: [
                {
                  path: "world.json",
                  content: JSON.stringify({
                    title: { en: "Harbor", zh: "\u6e2f\u53e3" },
                    summary: { en: "Fog", zh: "\u96fe" },
                    main: "official.narrator",
                    plugins: ["official.narrator"],
                    settings: { "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } } },
                  }),
                },
                { path: "world.zh.md", content: "# \u6e2f\u53e3\n\n\u96fe\u6c14\u5f25\u6f2b\u3002\n" },
              ],
            },
          }],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      return { model: "test", text: "Bilingual world is valid.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });

  const mgr = await createStudioManager({ packsDir, modelPlugin: scriptedStudioModel });
  clean.add(() => mgr.close());
  const session = await mgr.createSession({ kind: "world", mode: "blank", slug: "harbor-req", language: "en" });
  const game = await mgr.openSession(session.id);
  await game.resume();

  // Turn 1: validation fails -> track_requirement resolve refused AND watch.review skipped (0 review calls!).
  assert.ok((await game.call("main@1/respond", { text: "Make it bilingual" })).ok);
  assert.equal(reviewCalls, 0);
  const reqs1 = await listWatches(game, "draft");
  assert.deepEqual(reqs1.map((r) => r.id), ["req-zh"]);

  // Turn 2: valid bilingual edits pass checkDraft -> end-of-turn watch.review runs ONCE and completes req-zh.
  assert.ok((await game.call("main@1/respond", { text: "Fix and add zh" })).ok);
  assert.equal(reviewCalls, 1);
  assert.deepEqual(await listWatches(game, "draft"), []);

  // world-author@1/classify reuses agent@1/judge with deterministic offline fallback.
  const classifyModel = definePlugin({ id: "test.classify-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "narrate") return { model: "test", text: "Ready.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      return {
        model: "test",
        text: "",
        toolCalls: [{ name: "submit_verdicts", input: { verdicts: [{ id: "kind", choice: "theme", reason: "palette" }, { id: "gameplay", choice: "visual-novel", reason: "dialogue" }] } }],
        usage: { input: 0, cached: 0, output: 0 },
      };
    },
  });
  const ck = createKernel({ plugins: [storageMemory(), classifyModel, worldAuthor(), ...official.plugins], texts: official.texts });
  const cg = await ck.create({ id: "cl", main: "official.narrator", plugins: ["official.narrator", "official.agent"], language: "en" });
  const classified = await cg.call("world-author@1/classify", { prompt: "Design a dark lantern theme with warm amber accents" });
  assert.ok(classified.ok);
  assert.deepEqual(classified.value, { kind: "theme", gameplay: "visual-novel", reason: "palette; dialogue" });
});

test("official.actors runs role-pack characters across narrator modes, enforces merchant & absent isolation, and has 0 overhead when disabled", async () => {
  const actorPrompts: { role: string; body: string }[] = [];
  const actorReplies: { name: string; input: Json }[][] = [];

  const h = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "square", name: "Market Square" }],
        cast: [{ id: "merchant", name: "Old Toma" }, { id: "patrol", name: "Harbor Patrol" }],
        start: { place: "square", present: ["merchant"] },
      },
      "official.lore": {
        entries: [
          { id: "merchant", name: "Old Toma", category: "person", text: "Herbalist.", secrets: ["Hides rare antidote"] },
          { id: "patrol", name: "Harbor Patrol", category: "person", text: "Night watch.", secrets: ["Secret patrol code 44"] },
        ],
      },
      "official.watch": { autoReview: false },
      "official.actors": {
        maxPerTurn: 2,
        actors: [
          {
            id: "merchant",
            name: "Old Toma",
            role: "Recommend stocked remedies; never invent items or charge gold directly.",
            actions: ["offer_item", "set_relation"],
            presentOnly: true,
            inventory: [{ item: "Antidote", price: 5, about: "Cures viper poison" }],
          },
          {
            id: "patrol",
            name: "Harbor Patrol",
            role: "Raise harbor curfew when public unrest alerts fire.",
            when: "unrest",
            actions: ["publish_watch", "begin_quest"],
            presentOnly: false,
          },
        ],
      },
    },
    {
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.agent", "official.bookkeeper", "official.scene", "official.lore", "official.relations", "official.plot", "official.watch", "official.actors"],
      extraPlugins: [probePlugin()],
      onModel: ({ purpose, messages }) => {
        if (purpose === "actor") {
          actorPrompts.push({ role: messages[0]!.text, body: messages.at(-1)!.text });
          return Promise.resolve({ text: "", toolCalls: actorReplies.shift() ?? [] });
        }
        return undefined;
      },
    },
  );

  // 1. Present merchant offers catalog item (accepted) + tries unlisted item (refused); absent patrol does NOT wake without trigger.
  actorReplies.push([
    { name: "offer_item", input: { item: "Dragon Sword" } },
    { name: "offer_item", input: { item: "Antidote", note: "Fresh batch" } },
  ]);
  const t1 = await h.turn("I was bitten by a viper.", "Old Toma glances at your pale hand. PRIVATE_WHISPER_SECRET.");
  assert.equal(actorPrompts.length, 1);
  assert.match(actorPrompts[0]!.body, /Hides rare antidote/);
  assert.doesNotMatch(actorPrompts[0]!.body, /Secret patrol code 44/);
  assert.ok(t1.messages.some((m) => m.includes("Old Toma offers Antidote (5): Fresh batch")));
  assert.equal(t1.messages.some((m) => m.includes("Dragon Sword")), false);

  // 2. Public watch signal wakes absent Harbor Patrol in after@1 (0 LLM calls during signal dispatch!), NEVER leaks private scene prose.
  actorPrompts.length = 0;
  assert.ok((await h.game.call("agent-probe@1/publish", { id: "alert-1", target: "harbor", state: "Dockside unrest reported" })).ok);
  assert.equal(actorPrompts.length, 0, "signals.changed only queues triggers, never invokes model");
  // Stable cursor rotated past merchant (index 0) on Turn 1, so patrol (index 1) runs first on Turn 2, then merchant.
  actorReplies.push(
    [{ name: "publish_watch", input: { id: "curfew", target: "harbor", state: "Night curfew enforced by Harbor Patrol" } }],
    [],
  );
  await h.turn("Whisper quietly", "SECRET_SCENE_ONLY_LINE");
  const patrolCall = actorPrompts.find((p) => p.role.includes("Harbor Patrol"));
  assert.ok(patrolCall, "absent patrol woke on queued unrest signal");
  assert.doesNotMatch(patrolCall!.body, /SECRET_SCENE_ONLY_LINE|Whisper quietly|Hides rare antidote/);
  assert.match(patrolCall!.body, /Secret patrol code 44/);
  assert.ok((await listWatches(h.game)).some((w) => w.id === "curfew"));

  // 2b. Absent Harbor Patrol does NOT self-trigger on its own published curfew on the next turn.
  actorPrompts.length = 0;
  actorReplies.push([]); // merchant (present)
  await h.turn("Walk along the stalls", "Lanterns sway.");
  assert.equal(actorPrompts.some((p) => p.role.includes("Harbor Patrol")), false, "absent actor does not self-trigger or poll without new external signal");

  // 3. Disabled actors plugin produces 0 actor calls.
  actorPrompts.length = 0;
  assert.ok((await h.game.call("kernel@1/change", { set: { "official.actors": { enabled: false } } })).ok);
  await h.turn("Ask around", "Quiet square.");
  assert.equal(actorPrompts.length, 0);
});

test("regression edges: same-name actor isolation, before leak on entry, trigger preservation, combat capacity/batch/persists/stale view, plot-time order, Studio deferred resolve & fork step remap", async (t) => {
  // 1. Same-name actors (guard-a present, guard-b absent) + newly arrived actor never sees prior [before] + maxPerTurn=1 preserves absent trigger.
  const calls: { id: string; body: string }[] = [];
  const iso = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "gate", name: "Gate" }],
        cast: [{ id: "guard-a", name: "Guard" }, { id: "guard-b", name: "Guard" }, { id: "scout", name: "Scout" }],
        start: { place: "gate", present: ["guard-a"] },
      },
      "official.lore": {
        entries: [
          { id: "guard-a", name: "Guard", category: "person", text: "Gatekeeper.", secrets: ["SECRET_A"] },
          { id: "guard-b", name: "Guard", category: "person", text: "Off-duty.", secrets: ["SECRET_B"] },
        ],
      },
      "official.watch": { autoReview: false },
      "official.actors": {
        maxPerTurn: 1,
        actors: [
          { id: "guard-a", name: "Guard", role: "Watch gate.", actions: ["publish_watch"], presentOnly: true },
          { id: "guard-b", name: "Guard", role: "Off-duty guard.", actions: ["publish_watch"], presentOnly: true },
          { id: "scout", name: "Scout", role: "Respond to alarm.", when: "alarm", actions: ["publish_watch"], presentOnly: false },
        ],
      },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.scene", "official.lore", "official.watch", "official.actors"],
      extraPlugins: [probePlugin()],
      onModel: ({ purpose, messages }) => {
        if (purpose === "actor") {
          const m = /"id":"([^"]+)"/.exec(messages.at(-1)!.text);
          calls.push({ id: m?.[1] ?? "", body: messages.at(-1)!.text });
          return Promise.resolve({ text: "none", toolCalls: [] });
        }
        return undefined;
      },
    },
  );
  assert.ok((await iso.game.call("agent-probe@1/publish", { id: "a1", target: "gate", state: "Gate alarm tripped" })).ok);
  await iso.turn("Speak to guard-a", "PRIOR_PRIVATE_BEFORE_TEXT");
  assert.deepEqual(calls.map((c) => c.id), ["guard-a"]);
  assert.match(calls[0]!.body, /SECRET_A/);
  assert.doesNotMatch(calls[0]!.body, /SECRET_B/);
  // Turn 2: guard-b arrives now & scout still has unconsumed alarm trigger (maxPerTurn: 1 rotates guard-b/scout).
  calls.length = 0;
  await iso.turn("Guard B walks in", "Guard B enters.", { name: "scene@1/cast", input: { enter: ["guard-b"] } });
  assert.equal(calls[0]!.id, "guard-b");
  assert.match(calls[0]!.body, /SECRET_B/);
  assert.doesNotMatch(calls[0]!.body, /SECRET_A|PRIOR_PRIVATE_BEFORE_TEXT/);
  calls.length = 0;
  await iso.turn("Wait", "Silence.");
  assert.equal(calls[0]!.id, "scout", "absent scout kept its unconsumed alarm signal across turns");

  // 2. Combat: full watch (maxActive: 1) falls back cleanly instead of blocking finish; pre-existing poison persists across 2 defend rounds; 16 weapons + 540-char about + 8 foes batch & chunk cleanly; stale tactics hides weapon buttons.
  let batchCount = 0;
  const manyWeapons = Array.from({ length: 16 }, (_, i) => ({
    id: `w-${i}`, name: `Blade ${i}`, slot: `s-${i}`, equipped: true, about: "A".repeat(120), effects: { damage: "1d6" as const },
  }));
  const heavy = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 40, min: 0, max: 40, health: true, rule: "HP." }] },
      "official.items": { start: manyWeapons },
      "official.watch": { autoReview: false, maxActive: 1, initial: [{ id: "pre-poison", target: "player", state: "Left side numb" }] },
      "official.combat-dnd": { foes: [{ id: "rat", name: "Rat", hp: 4, ac: 5, attack: 1, damage: "1d4", initiative: 1, parley: false, onHit: { condition: "poisoned", save: "endurance", dc: 25 } }] },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.sheet", "official.items", "official.watch", "official.combat-dnd"],
      extraPlugins: [probePlugin()],
      randoms: [...faces(20, 20, 1, 1, 1, 1, 1, 1, 1, 1), ...faces(20, 18), ...faces(6, 6)],
      onModel: ({ purpose, messages, tools }) => {
        if (purpose === "judge" && tools.some((tool) => tool.name === "submit_verdicts")) {
          batchCount++;
          const m = /\[questions\]\n([\s\S]+)$/.exec(messages.at(-1)!.text);
          const qs = m ? (JSON.parse(m[1]!) as AgentQuestion[]) : [];
          return Promise.resolve({
            text: "",
            toolCalls: [{ name: "submit_verdicts", input: { verdicts: qs.map((q) => ({ id: q.id, choice: q.id === "attack_edge" ? "normal" : q.id === "w0" ? "blocked" : "usable", reason: "ok" })) } }],
          });
        }
        return undefined;
      },
    },
  );
  const eightFoes = Array.from({ length: 8 }, (_, i) => ({ name: `Rat ${i + 1}`, hp: 4, ac: 5, attack: 1, damage: "1d4", initiative: 1, parley: false }));
  await heavy.turn("Charge", "Rats swarm!", { name: "combat@1/start", input: { enemy: "Rat 1", hp: 4, attack: 1, enemies: eightFoes } });
  assert.equal(batchCount, 2, "17 questions split cleanly into 2 agent@1/judge batches");
  const focusBlocks = (await heavy.viewsOf(heavy.game, "en", "focus")).filter((v) => v.block.type === "choices");
  assert.ok(focusBlocks.length >= 2 && focusBlocks.every((b) => b.block.type === "choices" && b.block.options.length <= 100), "120+ attack choices chunk cleanly <= 100");

  // Signal invalidation while watch remains active hides per-weapon buttons until refreshed.
  assert.ok((await heavy.game.call("agent-probe@1/publish", { id: "pre-poison", target: "player", state: "Left side still numb" })).ok);
  const staleChoices = (await heavy.viewsOf(heavy.game, "en", "focus")).filter((v) => v.block.type === "choices");
  assert.doesNotMatch(JSON.stringify(staleChoices), /Blade 1/);

  // Full watch (maxActive: 1) fallback + pre-existing combat-poisoned persists across 2 defend rounds.
  const fullWatch = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 30, min: 0, max: 30, health: true, rule: "HP." }] },
      "official.watch": { autoReview: false, maxActive: 1, initial: [{ id: "other", target: "world", state: "Fog" }] },
      "official.combat-dnd": { foes: [{ id: "viper", name: "Viper", hp: 2, ac: 5, attack: 10, damage: "1d4", initiative: 20, parley: false, onHit: { condition: "poisoned", save: "endurance", dc: 25 } }] },
    },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.watch", "official.combat-dnd"],
      randoms: [...faces(20, 1, 20), ...faces(20, 19), ...faces(4, 1), ...faces(20, 1), ...faces(20, 19), ...faces(4, 4)],
    },
  );
  await fullWatch.turn("Fight", "Viper bites!", { name: "combat@1/start", input: { enemy: "viper", hp: 2, attack: 10 } });
  fullWatch.asked.length = 0;
  assert.ok((await fullWatch.game.call("combat@1/attack", { target: "foe-1" })).ok, "finish succeeds via local fallback even when watch is at maxActive");
  assert.match(fullWatch.asked.find((r) => r.purpose === "narrate")?.last ?? "", /Lingering conditions: poisoned/);
  assert.match(JSON.stringify(await fullWatch.viewsOf(fullWatch.game, "en", "panel")), /poisoned/);

  // Pre-existing combat-poisoned persists across 2 defend rounds before winning.
  const persist = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 30, min: 0, max: 30, health: true, rule: "HP." }] },
      "official.watch": { autoReview: false, initial: [{ id: "combat-poisoned", target: "player", state: "Poisoned" }] },
      "official.combat-dnd": { foes: [{ id: "slime", name: "Slime", hp: 2, ac: 5, attack: 0, damage: "1d4", initiative: 1, parley: false }] },
    },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.watch", "official.combat-dnd"],
      randoms: [...faces(20, 20, 1), ...faces(20, 1, 1), ...faces(20, 1, 1), ...faces(20, 19, 19), ...faces(4, 4)],
    },
  );
  await persist.turn("Fight", "Slime!", { name: "combat@1/start", input: { enemy: "slime", hp: 2, attack: 1 } });
  assert.ok((await persist.game.call("combat@1/defend", null)).ok);
  assert.ok((await persist.game.call("combat@1/defend", null)).ok);
  assert.ok((await persist.game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.ok((await listWatches(persist.game)).some((w) => w.id === "combat-poisoned"), "pre-existing poison survives 2 defend rounds without cure");

  // Without official.agent, having an active watch must NOT hide weapon choices.
  const noAgentCombat = await createPluginHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.items": {
        start: [
          { id: "w-a", name: "Sword", slot: "main", equipped: true, effects: { damage: "1d8" } },
          { id: "w-b", name: "Dagger", slot: "off", equipped: true, effects: { damage: "1d4" } },
        ],
      },
      "official.watch": { autoReview: false, initial: [{ id: "w1", target: "player", state: "Wet cloak" }] },
      "official.combat-dnd": { foes: [{ id: "wolf", name: "Wolf", hp: 10, ac: 10, attack: 2, damage: "1d4", initiative: 1, parley: false }] },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.items", "official.watch", "official.combat-dnd"] },
  );
  await noAgentCombat.turn("Fight", "Wolf attacks!", { name: "combat@1/start", input: { enemy: "wolf", hp: 10, attack: 2 } });
  const noAgentFocus = JSON.stringify(await noAgentCombat.viewsOf(noAgentCombat.game, "en", "focus"));
  assert.ok(noAgentFocus.includes("Sword") && noAgentFocus.includes("Dagger"), "weapon buttons stay visible without official.agent");

  // Different-case scene id "Guard-B" must NOT wake actor "guard-b".
  let upperWoke = 0;
  const upperScene = await createPluginHarness(
    {
      "official.scene": { places: [{ id: "gate", name: "Gate" }], cast: [{ id: "Guard-B", name: "Guard" }], start: { place: "gate", present: ["Guard-B"] } },
      "official.watch": { autoReview: false },
      "official.actors": { actors: [{ id: "guard-b", name: "Guard", role: "Watch.", actions: ["publish_watch"], presentOnly: true }] },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.scene", "official.watch", "official.actors"],
      onModel: ({ purpose }) => (purpose === "actor" ? (upperWoke++, Promise.resolve({ text: "none", toolCalls: [] })) : undefined),
    },
  );
  await upperScene.turn("Ping", "Guard-B nods.");
  assert.equal(upperWoke, 0, "guard-b does not wake for different-case scene id Guard-B");

  // Single configured actor guard-b must NOT match same-name present guard-a or different-case lore Guard-B; disable -> leave -> re-enable -> re-enter clears stale lastPresent.
  const soloCalls: string[] = [];
  const solo = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "gate", name: "Gate" }],
        cast: [{ id: "guard-a", name: "Guard" }, { id: "guard-b", name: "Guard" }],
        start: { place: "gate", present: ["guard-a"] },
      },
      "official.lore": {
        entries: [{ id: "Guard-B", name: "Guard", category: "person", text: "Upper.", secrets: ["UPPER_CASE_SECRET"] }],
      },
      "official.watch": { autoReview: false },
      "official.actors": { actors: [{ id: "guard-b", name: "Guard", role: "Watch.", actions: ["publish_watch"], presentOnly: true }] },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.scene", "official.lore", "official.watch", "official.actors"],
      onModel: ({ purpose, messages }) => {
        if (purpose === "actor") { soloCalls.push(messages.at(-1)!.text); return Promise.resolve({ text: "none", toolCalls: [] }); }
        return undefined;
      },
    },
  );
  await solo.turn("Hello Guard", "Guard A replies.");
  assert.equal(soloCalls.length, 0, "single configured guard-b never wakes for same-name guard-a");
  await solo.turn("Guard B arrives", "Guard B joins.", { name: "scene@1/cast", input: { enter: ["guard-b"] } });
  assert.equal(soloCalls.length, 1);
  assert.doesNotMatch(soloCalls[0]!, /UPPER_CASE_SECRET/, "guard-b never reads different-case Guard-B lore secrets");
  assert.ok((await solo.game.call("kernel@1/change", { set: { "official.actors": { enabled: false } } })).ok);
  await solo.turn("While disabled", "ABSENT_WHILE_DISABLED_PROSE", { name: "scene@1/cast", input: { leave: ["guard-b"] } });
  assert.ok((await solo.game.call("kernel@1/change", { set: { "official.actors": { enabled: true } } })).ok);
  soloCalls.length = 0;
  await solo.turn("Re-enter", "Guard B returns.", { name: "scene@1/cast", input: { enter: ["guard-b"] } });
  assert.equal(soloCalls.length, 1);
  assert.doesNotMatch(soloCalls[0]!, /ABSENT_WHILE_DISABLED_PROSE/, "stale lastPresent cleared across disable/re-enable");
  // Equal-length templated prose while official.actors is turned off via kernel@1/change must never leak [before] on re-enable + re-entry.
  const pad = "P".repeat(80);
  await solo.turn("Template open", `${pad}OPEN_A${pad}`);
  assert.ok((await solo.game.call("kernel@1/change", { off: ["official.actors"] })).ok);
  await solo.turn("Template hidden", `${pad}HIDDEN${pad}`, { name: "scene@1/cast", input: { leave: ["guard-b"] } });
  assert.ok((await solo.game.call("kernel@1/change", { on: ["official.actors"] })).ok);
  soloCalls.length = 0;
  await solo.turn("Return after off/on", "Guard B steps back in.", { name: "scene@1/cast", input: { enter: ["guard-b"] } });
  assert.equal(soloCalls.length, 1);
  assert.doesNotMatch(soloCalls[0]!, /HIDDEN/, "exact lastStory check blocks equal-length templated prose after kernel off/on");

  // 3. Gameplay pack ordering (plot -> time -> watch) completes elapsed>=1 deadline quest on turn 1, even with 81-char point id + 600-char when + 4001-char input.
  const gps = loadGameplayPacks(findPacks());
  for (const id of ["tabletop-rpg", "visual-novel", "chronicle"]) {
    const p = gps.find((g) => g.id === id)!.plugins;
    assert.ok(p.indexOf("official.plot") < p.indexOf("official.time") && p.indexOf("official.time") < p.indexOf("official.watch"), `${id} keeps plot -> time -> watch`);
  }
  const longPointId = `rush-${"x".repeat(76)}`;
  const order = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
      "official.plot": { points: [{ id: longPointId, quest: "Rush", goal: "Ring bell", when: "W".repeat(600), deadline: { if: { elapsed: { min: 1 } }, label: "Before evening" } }] },
    },
    {
      plugins: ["official.narrator", "official.agent", "official.bookkeeper", "official.plot", "official.time", "official.watch"],
      onModel: ({ purpose, messages, tools }) => {
        if (purpose === "judge" && tools.some((tool) => tool.name === "submit_verdicts")) {
          const m = /\[questions\]\n([\s\S]+)$/.exec(messages.at(-1)!.text);
          const qs = m ? (JSON.parse(m[1]!) as AgentQuestion[]) : [];
          return Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts: qs.map((q) => ({ id: q.id, choice: "done", reason: "rang bell" })) } }] });
        }
        return undefined;
      },
    },
  );
  await order.turn("P".repeat(4001), "You ring the bell before evening.");
  assert.match(JSON.stringify(await order.viewsOf(order.game, "en", "panel")), /Rush \(1\/1\)/);

  // 4. Studio: resolve before later invalid edit does NOT complete requirement; >4000-char user input with 0 requirements succeeds; checkDraft throw leaves draft intact.
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-studio-edge-");
  const packsDir = join(root, "packs");
  await mkdir(packsDir, { recursive: true });
  let sTurn = 0;
  const edgeModel = definePlugin({ id: "test.studio-edge", scope: "host" }).provide(model, {
    async text() {
      sTurn++;
      if (sTurn === 1) return { model: "test", text: "", toolCalls: [{ name: "track_requirement", input: { id: "r1", requirement: "Keep valid" } }], usage: { input: 0, cached: 0, output: 0 } };
      if (sTurn === 2) return { model: "test", text: "", toolCalls: [{ name: "track_requirement", input: { id: "r1", resolve: true, reason: "early" } }, { name: "edit_files", input: { changes: [{ path: "world.json", content: JSON.stringify({ title: {}, main: "official.narrator", plugins: ["official.narrator"] }) }] } }], usage: { input: 0, cached: 0, output: 0 } };
      if (sTurn === 3) return { model: "test", text: "Oops broken.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      if (sTurn === 4) return { model: "test", text: "", toolCalls: [{ name: "edit_files", input: { changes: [{ path: "world.en.md", content: "# Long Input Ok\n" }] } }], usage: { input: 0, cached: 0, output: 0 } };
      return { model: "test", text: "Updated.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const mgr = await createStudioManager({ packsDir, modelPlugin: edgeModel });
  clean.add(() => mgr.close());
  const s1 = await mgr.createSession({ kind: "world", mode: "blank", slug: "edge-w", language: "en" });
  const sg1 = await mgr.openSession(s1.id);
  await sg1.resume();
  assert.ok((await sg1.call("main@1/respond", { text: "Track and break" })).ok);
  assert.deepEqual((await listWatches(sg1, "draft")).map((r) => r.id), ["r1"], "deferred resolve discarded when later edit broke validation");

  const s2 = await mgr.createSession({ kind: "world", mode: "blank", slug: "edge-long", language: "en" });
  const sg2 = await mgr.openSession(s2.id);
  await sg2.resume();
  assert.ok((await sg2.call("main@1/respond", { text: "L".repeat(4500) })).ok, "4500-char input with 0 requirements succeeds without review overflow");

  // Direct studioPlugin probe: (a) track -> edit_files throws -> resolve refused; (b) track -> resolve -> validateEdit rejects cancels resolve.
  let throwCheck = false;
  let rejectValidate = false;
  let mStep = 0;
  const throwModel = definePlugin({ id: "test.st-throw", scope: "host" }).provide(model, {
    async text() {
      mStep++;
      if (mStep === 1) return { model: "test", text: "", toolCalls: [{ name: "track_requirement", input: { id: "r2", requirement: "Req" } }], usage: { input: 0, cached: 0, output: 0 } };
      if (mStep === 2) {
        throwCheck = true;
        return { model: "test", text: "", toolCalls: [{ name: "edit_files", input: { changes: [{ path: "world.en.md", content: "# Bad" }] } }, { name: "track_requirement", input: { id: "r2", resolve: true } }], usage: { input: 0, cached: 0, output: 0 } };
      }
      if (mStep === 3) return { model: "test", text: "Handled throw.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      if (mStep === 4) {
        throwCheck = false;
        rejectValidate = true;
        return { model: "test", text: "", toolCalls: [{ name: "track_requirement", input: { id: "r2", resolve: true } }, { name: "edit_files", input: { changes: [{ path: "bad.ts", content: "x" }] } }], usage: { input: 0, cached: 0, output: 0 } };
      }
      return { model: "test", text: "Handled reject.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const stPl = studioPlugin({
    guideCatalog: () => "", readGuide: () => "", inspectSchema: async () => ({}),
    listFiles: () => [{ path: "world.en.md", kind: "text", bytes: 4 }], readFile: () => "# Ok",
    validateEdit: () => (rejectValidate ? "invalid path" : null),
    checkDraft: async () => { if (throwCheck) throw new Error("check exploded"); return { ok: true, problems: [] }; },
    previewDraft: async () => ({ status: [], panel: [], relations: { nodes: [], edges: [] }, problems: [], plugins: [], fileCount: 1 }),
    playtestDraft: async () => ({ ok: true, opening: "", problems: [] }),
    dryRunDraft: async () => ({ ok: true, digest: "", uses: [], summary: "", problems: [] }),
  });
  const sk = createKernel({ plugins: [storageMemory(), throwModel, stPl, ...official.plugins], texts: { ...official.texts, "official.studio": readTexts(join(import.meta.dirname, "../plugins/studio/texts")) } });
  const sg3 = await sk.create({ id: "st3", main: "official.studio", plugins: ["official.studio", "official.agent", "official.watch"], language: "en", settings: { "official.studio": { kind: "world", slug: "s", language: "en", sessionId: "st3" }, "official.watch": { autoReview: false } } });
  await sg3.resume();
  assert.ok((await sg3.call("main@1/respond", { text: "Try throw then resolve" })).ok);
  assert.deepEqual((await listWatches(sg3, "draft")).map((r) => r.id), ["r2"], "edit_files throw blocks subsequent resolve in same turn");
  assert.ok((await sg3.call("main@1/respond", { text: "Try resolve then validateEdit reject" })).ok);
  assert.deepEqual((await listWatches(sg3, "draft")).map((r) => r.id), ["r2"], "validateEdit reject clears prior pending resolve");

  // 5. Line fork remaps watch.since and actors memory step after goto compaction.
  let forkModelCalls = 0;
  const forkModel = definePlugin({ id: "test.fork-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "narrate") return { model: "test", text: `Story ${++forkModelCalls}.`, toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      if (purpose === "actor") return { model: "test", text: "", toolCalls: forkModelCalls >= 5 ? [{ name: "publish_watch", input: { id: "post-goto", target: "player", state: "Marked" } }] : [], usage: { input: 0, cached: 0, output: 0 } };
      return { model: "test", text: "none", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const fkKernel = createKernel({ plugins: [storageMemory(), forkModel, ...official.plugins], texts: official.texts });
  const fkGame = await fkKernel.create({
    id: "fk", main: "official.narrator",
    plugins: ["official.narrator", "official.agent", "official.scene", "official.watch", "official.actors"],
    language: "en", origin: { world: "mistport", extensions: [] },
    settings: {
      "official.scene": { places: [{ id: "p", name: "P" }], cast: [{ id: "npc", name: "NPC" }], start: { place: "p", present: ["npc"] } },
      "official.watch": { autoReview: false },
      "official.actors": { actors: [{ id: "npc", name: "NPC", role: "Mark.", actions: ["publish_watch"], presentOnly: true }] },
    },
  });
  await fkGame.resume();
  await fkGame.call("main@1/respond", { text: "turn 1" });
  const branchPt = fkGame.steps().at(-1)!.seq;
  await fkGame.call("main@1/respond", { text: "discarded a" });
  await fkGame.call("main@1/respond", { text: "discarded b" });
  await fkGame.call("kernel@1/goto", { step: branchPt });
  await fkGame.call("main@1/respond", { text: "new branch" });
  const preForkWatch = (await listWatches(fkGame)).find((w) => w.id === "post-goto")!;
  assert.ok(preForkWatch.since >= 5, `pre-fork since=${preForkWatch.since}`);
  const forked = await forkGame(fkKernel, findPacks(), "fk", { mode: "line" });
  const maxSeq = forked.game.steps().at(-1)!.seq;
  const postForkWatch = (await listWatches(forked.game)).find((w) => w.id === "post-goto")!;
  assert.ok(postForkWatch.since <= maxSeq && postForkWatch.since < preForkWatch.since, `remapped since=${postForkWatch.since} <= ${maxSeq}`);
  const actorMems = forked.game.steps().flatMap((s) => s.changes.filter((c) => c.plugin === "official.actors" && c.key === "memory"));
  assert.ok(actorMems.length > 0 && actorMems.every((c) => ((c.value as { step: number }).step ?? 0) <= maxSeq), "remapped actor memory step <= maxSeq");
});
