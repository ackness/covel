import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, definePlugin, fail, main, type Json } from "#kernel";
import { agent } from "#contracts/agent";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { review } from "#contracts/review";
import { sheet } from "#contracts/sheet";
import { values } from "#contracts/values";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createPluginHarness, official, type PlanReply } from "./plugin-harness.ts";

const PLOT_PLUGINS = ["official.narrator", "official.bookkeeper", "official.time", "official.sheet", "official.items", "official.plot"];
const sampleValues: Json = [
  { id: "trust", name: "Trust", start: 2, min: 0, max: 10, rule: "Rises on help." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Moves with sea." },
];

test("plot serializes public and hidden judgments for a stateful replacement agent or model", async () => {
  const reads: number[] = [];
  const state = { count: z.int().default(0) };
  const scorer = definePlugin({ id: "test.counter", state }).provide(agent, {
    async judge({ questions }, ctx) {
      const count = await ctx.state.get("count");
      reads.push(count);
      await ctx.state.set("count", count + questions.length);
      return questions.map(({ id }) => ({ id, choice: "done", reason: "seen" }));
    },
    async act() { return { actions: [] }; },
  });
  const countingModel = definePlugin({ id: "test.counting-model", state }).provide(model, {
    async text({ purpose }, ctx) {
      if (purpose === "judge") {
        const n = await ctx.state.get("count");
        reads.push(n);
        await ctx.state.set("count", n + 1);
      }
      const text = purpose === "judge" ? JSON.stringify({ verdicts: [{ id: "q0", choice: "done" }] }) : "The bell rings.";
      return { model: "test", text, toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const settings: Record<string, Record<string, Json>> = {
    "official.plot": { points: [
      { id: "bell", quest: "Signal", goal: "Ring the bell", when: "Bell rang" },
      { id: "door", when: "Door opened", hidden: true },
      { id: "exit", stage: "Exit available", after: ["bell", "door"] },
    ] },
  };
  for (const provider of [scorer, countingModel]) {
    reads.length = 0;
    const other = provider === scorer ? modelDemo() : undefined;
    const kernel = createKernel({ plugins: [storageMemory(), provider, ...official.plugins, ...(other ? [other] : [])], texts: official.texts });
    const main = "official.narrator";
    const plugins = [main, provider.id, "official.plot", ...(other ? [] : ["official.agent"])];
    const game = await kernel.create({ id: "counter", main, settings, plugins });
    const result = await game.call("main@1/respond", { text: "Ring the bell and open the door" });
    assert.ok(result.ok);
    assert.deepEqual(reads, [0, 1], provider.id);
    const changes = game.steps().at(-1)!.changes;
    assert.equal(changes.findLast((c) => c.key === "count")?.value, 2);
    assert.deepEqual(changes.findLast((c) => c.key === "points")?.value, { bell: "done", door: "done", exit: "done" });
  }
});

test("plot overlaps at most two verdict batches and rechecks cancellations in point order", async () => {
  const first = Promise.withResolvers<void>();
  const sizes: number[] = [];
  const h = await createPluginHarness({
    "official.plot": { points: [
      { id: "public", quest: "Harbor", goal: "Close the door", when: "Door closed", cancels: ["hidden-0"] },
      ...Array.from({ length: 9 }, (_, i) => ({ id: `hidden-${i}`, hidden: true, when: `Event ${i}` })),
    ] },
  }, {
    plugins: ["official.narrator", "official.agent", "official.plot"],
    onModel: ({ messages, tools }) => {
      if (!tools.some((t) => t.name === "submit_verdicts")) return;
      const questions = JSON.parse(messages.at(-1)!.text.split("[questions]\n")[1]!);
      sizes.push(questions.length);
      const answer = { text: JSON.stringify({ verdicts: [{ id: "q0", choice: "done" }] }) };
      return sizes.length === 1 ? first.promise.then(() => answer) : Promise.resolve(answer);
    },
  });
  const turn = h.turn("Close the door");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const pending = [...sizes];
  first.resolve();
  const { added } = await turn;
  assert.deepEqual(pending, [1, 8], "the second batch starts while the first is still pending");
  assert.deepEqual(sizes, [1, 8, 1]);
  const statuses = added[0]!.changes.findLast((c) => c.plugin === "official.plot" && c.key === "points");
  assert.deepEqual(statuses?.value, { public: "done", "hidden-0": "missed", "hidden-8": "done" });
});

test("an open goal can be earned before a same-turn deadline or cancellation, never after it", async () => {
  for (const deadline of [false, true]) for (const confirmed of [false, true]) {
    const flood = { tide: ["flood"] };
    const h = await createPluginHarness({
      "official.sheet": { values: sampleValues },
      "official.plot": { points: [
        { id: "copy", quest: "Archive", goal: "Keep copy", when: "Copy sealed", if: { tide: ["low"] },
          ...(deadline && { deadline: { if: flood, label: "Before flood" } }), rewards: [{ value: "trust", by: 1 }] },
        { id: "flood", if: flood, cancels: deadline ? [] : ["copy"] },
        { id: "safe", if: flood, after: ["copy"] },
        { id: "locked", quest: "Archive", goal: "Other", when: "Other", if: { tide: ["rising"] }, deadline: { if: flood } },
      ] },
    }, {
      plugins: [...PLOT_PLUGINS, "official.agent"], spy: true,
      onModel({ tools }) {
        if (tools[0]?.name === "submit_verdicts")
          return Promise.resolve({ text: JSON.stringify({ verdicts: [{ id: "q0", choice: confirmed ? "done" : "pending" }] }) });
      },
    });
    const turn = await h.turn("I seal it", confirmed ? "You seal it, then the flood arrives." : "The flood washes the paper away.",
      { name: "sheet@1/move", input: { id: "tide", to: "flood" } });
    const queries = h.asked.filter((a) => a.tools[0] === "submit_verdicts");
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.last, /Keep copy/);
    assert.doesNotMatch(queries[0]!.last, /Other/);
    const final = turn.added[0]!.changes.findLast((c) => c.key === "points")!.value;
    const failure = deadline ? "expired" : "missed";
    assert.deepEqual(final, { flood: "done", locked: "expired", copy: confirmed ? "done" : failure, ...(confirmed && { safe: "done" }) });
    await h.turn("Claim again", "I had a copy.");
    assert.equal((await h.read()).trust, confirmed ? 3 : 2);
    assert.ok(!h.asked.some((a) => a.last.includes("Keep copy") && a.tools[0] === "submit_verdicts"));
  }
  // A fast review@1 plugin ahead of official.plot must not cancel an open goal before plot.review registers the passage.
  const fastMove = definePlugin({ id: "test.fast-flood", uses: { sheet } }).provide(review, {
    async review(p, ctx) { if (p.news.startsWith("[player]")) await ctx.use.sheet.move({ id: "tide", to: "flood" }); return null; },
  });
  const raced = await createPluginHarness({
    "official.sheet": { values: sampleValues },
    "official.plot": { points: [
      { id: "copy", quest: "Archive", goal: "Keep copy", when: "Copy sealed", if: { tide: ["low"] } },
      { id: "flood", if: { tide: ["flood"] }, cancels: ["copy"] },
    ] },
  }, {
    plugins: ["official.narrator", "official.sheet", "test.fast-flood", "official.plot", "official.agent"],
    extraPlugins: [fastMove],
    onModel({ tools }) {
      if (tools[0]?.name === "submit_verdicts") return Promise.resolve({ text: JSON.stringify({ verdicts: [{ id: "q0", choice: "done" }] }) });
    },
  });
  const racedTurn = await raced.turn("I seal it", "You seal it just before the flood arrives.");
  assert.deepEqual(racedTurn.added[0]!.changes.findLast((c) => c.key === "points")!.value, { copy: "done", flood: "done" });
});

test("hidden events stay secret until unlocked, expose localized hidden choices, grant rewards, and survive undo/branch/restore", async () => {
  const points: Json = [
    {
      id: "secret-drawer", hidden: true, if: { trust: { min: 5 } }, tell: "Su Yao glances at a locked drawer.",
      rewards: [{ item: "Unlogged Lantern", about: "Cold tide-stone lamp." }, { value: "tide", to: "rising" }],
      choices: [{
        id: "ask-register", label: "Press Su Yao about the register", tell: "Su Yao slides a copybook across.",
        rewards: [{ item: "Register Notes", count: 2 }, { value: "trust", by: 2 }],
      }],
    },
    { id: "chained", hidden: true, if: { trust: { min: 7 } }, tell: "Su Yao hands you the back-stair key." },
  ];
  const { game, turn, viewsOf, roundTrip } = await createPluginHarness(
    { "official.sheet": { values: sampleValues }, "official.plot": { points } },
    { plugins: PLOT_PLUGINS },
  );

  // Invisible before unlock; plot@1/choose rejects early calls and is hidden from model tools.
  assert.deepEqual(await viewsOf(game, "en", "ideas"), []);
  const opening = JSON.stringify(game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator"));
  assert.doesNotMatch(opening, /locked drawer|register|Unlogged Lantern|back-stair key/);
  const early = await game.call("plot@1/choose", { id: "ask-register" });
  assert.equal(early.ok, false);
  assert.equal(early.error.code, "not_found");

  const first = await turn("I help Su Yao", "She nods.", { name: "sheet@1/change", input: { id: "trust", by: 3 } });
  assert.ok(!first.tools.includes("plot@1/choose"));
  const unlockedSeq = game.steps().at(-1)!.seq;
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Unlogged Lantern/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"rising"/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "ideas")), /\[Hidden\] Press Su Yao/);
  assert.match(JSON.stringify(await viewsOf(game, "zh-CN", "ideas")), /\u3010\u9690\u85cf\u3011Press Su Yao/);
  assert.match(JSON.stringify(await viewsOf(game, "ja", "ideas")), /\u3010\u96a0\u3057\u3011Press Su Yao/);

  // Taking hidden choice removes it, grants rewards, chains downstream plot point, and cannot repeat.
  assert.ok((await game.call("plot@1/choose", { id: "ask-register" })).ok);
  assert.deepEqual(await viewsOf(game, "en", "ideas"), []);
  assert.equal((await game.call("plot@1/choose", { id: "ask-register" })).ok, false);
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Register Notes.*2/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"7\/10"/);

  const restored = await roundTrip("hid-copy");
  assert.match(JSON.stringify(await viewsOf(restored, "en", "status")), /"7\/10"/);
  assert.deepEqual(await viewsOf(restored, "en", "ideas"), []);

  const after = await turn("I examine the notes", "Cold ink gleams.");
  assert.match(after.narrator, /Su Yao glances at a locked drawer\./);
  assert.match(after.narrator, /Su Yao slides a copybook across\./);
  assert.match(after.narrator, /Su Yao hands you the back-stair key\./);

  // Undo/goto back to unlockedSeq restores hidden choice and removes Register Notes.
  assert.ok((await game.call("kernel@1/goto", { step: unlockedSeq })).ok);
  assert.doesNotMatch(JSON.stringify(await viewsOf(game, "en", "panel")), /Register Notes/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "ideas")), /Press Su Yao/);

  // Duplicate choice ids and duplicate point ids are rejected cleanly; degrades without items/sheet.
  await assert.rejects(
    createPluginHarness({ "official.plot": { points: [{ id: "e1", hidden: true, when: "A", choices: [{ id: "dup", label: "1" }] }, { id: "e2", hidden: true, when: "B", choices: [{ id: "dup", label: "2" }] }] } }),
    { code: "invalid_input", message: /two choices have the same id/ },
  );
  await assert.rejects(
    createPluginHarness({ "official.plot": { points: [{ id: "x", stage: "Start" }, { id: "x", hidden: true, when: "Never", tell: "SECRET" }] } }),
    { code: "invalid_input", message: /two points have the same id/ },
  );
  const solo = await createPluginHarness(
    { "official.plot": { points: [{ id: "s", hidden: true, when: "Bell.", rewards: [{ item: "Ghost Key" }, { value: "trust", by: 1 }], choices: [{ id: "c1", label: "Open" }] }] } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.plot"] },
  );
  await solo.turn("Wait", "Bell tolls.", { name: "plot@1/happened", input: { id: "s" } });
  assert.ok((await solo.game.call("plot@1/choose", { id: "c1" })).ok);
  assert.deepEqual(await solo.viewsOf(solo.game, "en", "ideas"), []);

  // Choice-level if/needsItem gates, sibling mutual exclusion, and active combat lock.
  const gated = await createPluginHarness(
    {
      "official.sheet": { values: sampleValues },
      "official.items": { start: [] },
      "official.plot": {
        points: [{
          id: "fork", stage: "Fork",
          choices: [
            { id: "key-door", label: "Unlock chain", if: { trust: { min: 5 } }, needsItem: "key-1", tell: "Unlocked." },
            { id: "alt-path", label: "Turn back", tell: "Turned back." },
          ],
        }],
      },
    },
    { plugins: [...PLOT_PLUGINS, "official.combat"] },
  );
  assert.equal((await gated.game.call("plot@1/choose", { id: "key-door" })).ok, false);
  assert.doesNotMatch(JSON.stringify(await gated.viewsOf(gated.game, "en", "ideas")), /Unlock chain/);
  await gated.turn("Prepare", "Ready.", { name: "sheet@1/change", input: { id: "trust", by: 3 } }, { name: "items@1/gain", input: { name: "key-1" } });
  assert.match(JSON.stringify(await gated.viewsOf(gated.game, "en", "ideas")), /Unlock chain/);
  await gated.turn("Ambush", "Bandit!", { name: "combat@1/start", input: { enemy: "Bandit", hp: 5, attack: 1 } });
  const lockedChoice = await gated.game.call("plot@1/choose", { id: "key-door" });
  assert.equal(!lockedChoice.ok && lockedChoice.error.code, "not_allowed");
  assert.ok((await gated.game.call("kernel@1/undo", null)).ok);
  assert.ok((await gated.game.call("plot@1/choose", { id: "key-door" })).ok);
  assert.equal((await gated.game.call("plot@1/choose", { id: "alt-path" })).ok, false);
  assert.deepEqual(await gated.viewsOf(gated.game, "en", "ideas"), []);

  // exclusiveChoices: false lets sibling choices on the same point be claimed independently (once each).
  const multi = await createPluginHarness({
    "official.plot": {
      points: [{
        id: "cache", stage: "Supply Cache", exclusiveChoices: false,
        choices: [{ id: "take-a", label: "Take lantern" }, { id: "take-b", label: "Take map" }],
      }],
    },
  });
  assert.ok((await multi.game.call("plot@1/choose", { id: "take-a" })).ok);
  assert.equal((await multi.game.call("plot@1/choose", { id: "take-a" })).ok, false);
  assert.match(JSON.stringify(await multi.viewsOf(multi.game, "en", "ideas")), /Take map/);
  assert.ok((await multi.game.call("plot@1/choose", { id: "take-b" })).ok);
  assert.deepEqual(await multi.viewsOf(multi.game, "en", "ideas"), []);

  // 101+ open choices chunk cleanly across choices blocks without hiding callable options.
  const manyChoices = Array.from({ length: 101 }, (_, i) => ({ id: `ch-${i + 1}`, label: `Choice ${i + 1}` }));
  const wide = await createPluginHarness({
    "official.plot": { points: [{ id: "wide", stage: "Crossroads", exclusiveChoices: false, choices: manyChoices }] },
  });
  const ideaBlocks = (await wide.viewsOf(wide.game, "en", "ideas")).map((v) => v.block).filter((b) => b.type === "choices");
  assert.deepEqual(ideaBlocks.map((b) => b.options.length), [100, 1]);
  assert.deepEqual(ideaBlocks[1]!.options[0]!.input, { id: "ch-101" });
  assert.ok((await wide.game.call("plot@1/choose", { id: "ch-101" })).ok);
});

test("planner stays off by default, schedules if-gated events concurrently with bookkeeper, preserves prefix, and handles faults", async () => {
  // Off by default -> zero planner calls.
  const off = await createPluginHarness({ "official.sheet": { values: sampleValues }, "official.plot": { points: [] } });
  for (let i = 0; i < 3; i++) assert.equal((await off.turn(`T${i}`, "Fog.")).planned, 0);

  const planReplies: PlanReply[] = [
    {
      toolCalls: [{
        name: "plan",
        input: {
          points: [
            { if: { unknown: { min: 1 } }, tell: "Ignored." },
            {
              if: { trust: { min: 5 } }, tell: "A dockhand slips a brass key.",
              choices: [{ label: "Claim brass key", tell: "You pocket it.", rewards: [{ item: "Brass Key" }, { value: "trust", to: "wrong-type" }] }],
              rewards: [{ item: "Folded Map" }],
            },
          ],
        },
      }],
    },
    { text: "```json\n" + JSON.stringify({ points: [{ if: { tide: ["flood"] }, tell: "Salt cellar floods." }] }) + "\n```" },
  ];
  const h = await createPluginHarness(
    { "official.sheet": { values: sampleValues }, "official.plot": { points: [{ id: "dock", quest: "Pier", goal: "Meet dockhand", when: "Meet." }], planner: { enabled: true, every: 2, maxPlanned: 2 } } },
    { plugins: PLOT_PLUGINS, planReplies },
  );

  assert.equal((await h.turn("Watch pier", "Lamps sway.")).planned, 0);
  const beforePlan = h.game.steps().at(-1)!.seq;
  const t2 = await h.turn(
    "Greet dockhand", "He nods.",
    { name: "plot@1/happened", input: { id: "dock" } },
    { name: "plot@1/begin", input: { quest: "Rope", about: "Needs rope.", goals: ["Bring rope"] } },
    { name: "sheet@1/change", input: { id: "trust", by: 1 } },
  );
  assert.equal(t2.planned, 1);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Rope \(0\/1\).*Pier \(1\/1\)/);
  assert.deepEqual(await h.viewsOf(h.game, "en", "ideas"), []);

  // Trust hits 5 -> planned hidden event unlocks & keeps prompt prefix intact.
  const t3 = await h.turn("Help haul", "He grins.", { name: "sheet@1/change", input: { id: "trust", by: 2 } });
  assert.deepEqual(t3.narrateMessages.slice(0, t2.narrateMessages.length), t2.narrateMessages);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Folded Map/);
  const opt = ((await h.viewsOf(h.game, "en", "ideas"))[0]!.block as { options: { label: string; call: string; input: Json }[] }).options[0]!;
  assert.equal(opt.label, "[Hidden] Claim brass key");
  assert.ok((await h.game.call(opt.call, opt.input)).ok);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Brass Key/);

  // Turn 4 hits maxPlanned=2; Turn 6 makes 0 planner calls; restore keeps Brass Key; goto rewinds cleanly.
  const t4 = await h.turn("Check locker", "Rusty.");
  assert.equal(t4.planned, 1);
  assert.match(t4.narrator, /A dockhand slips a brass key\./);
  await h.turn("Look", "Mist.");
  assert.equal((await h.turn("Wait", "Mist.")).planned, 0);
  assert.match(JSON.stringify(await h.viewsOf(await h.roundTrip("plan-copy"), "en", "panel")), /Brass Key/);
  assert.ok((await h.game.call("kernel@1/goto", { step: beforePlan })).ok);
  assert.doesNotMatch(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Folded Map|Brass Key/);

  // Read-only time target dropped without burning maxPlanned quota; malformed/failing replies & model-free worlds don't crash.
  const ro = await createPluginHarness(
    {
      "official.sheet": { values: sampleValues },
      "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
      "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 1 } },
    },
    {
      plugins: PLOT_PLUGINS,
      planReplies: [
        { toolCalls: [{ name: "plan", input: { points: [{ if: { elapsed: { min: 1 } }, rewards: [{ value: "elapsed", by: 5 }] }] } }] },
        { toolCalls: [{ name: "plan", input: { points: [{ if: { elapsed: { min: 2 } }, rewards: [{ value: "trust", by: 2 }] }] } }] },
      ],
    },
  );
  assert.equal((await ro.turn("Look clock", "Morning.")).planned, 1);
  assert.equal((await ro.turn("Wait dusk", "Dusk.")).planned, 1);
  await ro.turn("Check standing", "Warm.");
  assert.match(JSON.stringify(await ro.viewsOf(ro.game, "en", "status")), /"4\/10"/);

  const faults = await createPluginHarness(
    { "official.sheet": { values: sampleValues }, "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 4 } } },
    { planReplies: [{ text: "not json" }, { toolCalls: [{ name: "plan", input: "{bad" }] }, { toolCalls: [{ name: "plan", input: { points: [{ if: {}, tell: "X" }] } }] }, { fail: true }] },
  );
  for (let i = 0; i < 4; i++) await faults.turn(`Step ${i}`, "Quiet.");
  assert.ok((await faults.game.call("kernel@1/change", { off: ["official.plot"] })).ok);
  assert.equal((await faults.turn("Walk", "Lamps.")).planned, 0);

  const plainMain = definePlugin({ id: "test.plain" }).provide(main, {
    respond: async (_, ctx) => (await ctx.show({ type: "text", text: "Quiet." }), null),
    takeOver: async (_, ctx) => (await ctx.show({ type: "text", text: "Start." }), null),
  });
  const k0 = createKernel({ plugins: [storageMemory(), plainMain, ...official.plugins], texts: official.texts });
  const g0 = await k0.create({ id: "m0", main: "test.plain", plugins: ["test.plain", "official.sheet", "official.plot"], settings: { "official.sheet": { values: sampleValues }, "official.plot": { points: [], planner: { enabled: true, every: 1 } } } });
  await g0.resume();
  assert.ok((await g0.call("main@1/respond", { text: "Hello" })).ok);
});

test("opening narrator receives post-reward facts, dynamic ids stay isolated, multi-sheet rewards route, and reward errors roll back", async () => {
  // Opening narrator across all 5 narrator plugins sees post-reward facts even when sheet/items register before plot.
  for (const mainId of ["official.narrator", "official.narrator-dialogue", "official.narrator-cast", "official.narrator-gm", "official.narrator-spectator"] as const) {
    const prompts: string[] = [];
    const spyModel = definePlugin({ id: "test.open-model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        if (purpose === "narrate" || purpose === "actor") prompts.push(messages.at(-1)!.text);
        return { model: "test", text: "Lights flare.", toolCalls: [], usage: { input: 10, cached: 0, output: 10 } };
      },
    });
    const k = createKernel({ plugins: [storageMemory(), spyModel, ...official.plugins], texts: official.texts });
    const g = await k.create({
      id: `open-${mainId}`, main: mainId, plugins: [mainId, "official.sheet", "official.items", "official.plot"],
      settings: {
        [mainId]: mainId === "official.narrator-cast" ? { world: "Pier.", cast: [{ id: "su", name: "Su", voice: "Calm." }] } : { world: "Pier." },
        "official.sheet": { values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "Points." }] },
        "official.items": { start: [] },
        "official.plot": { points: [{ id: "s0", stage: "Prologue", rewards: [{ value: "score", by: 2 }, { item: "Key" }] }] },
      },
    });
    await g.resume();
    assert.match(prompts[0]!, /Score: 2\/10/);
    assert.match(prompts[0]!, /Key/);
  }

  // Dynamic plot@1/begin id completed must NOT unlock a later hidden preset added with the exact same id.
  const dyn = await createPluginHarness({ "official.sheet": { values: sampleValues }, "official.plot": { points: [] } });
  await dyn.turn("Promise", "Errand.", { name: "plot@1/begin", input: { quest: "Pier", about: "Inspect.", goals: ["Check pier"] } });
  const takenId = (dyn.game.steps().flatMap((s) => s.changes).findLast((c) => c.plugin === "official.plot" && c.key === "taken")!.value as { id: string }).id;
  await dyn.turn("Checked", "Quiet.", { name: "plot@1/happened", input: { id: takenId } });
  assert.ok((await dyn.game.call("kernel@1/change", { add: { "official.plot": { points: [{ id: takenId, hidden: true, quest: "Secret", goal: "SEC", when: "Never", tell: "SECRET_TELL", choices: [{ id: "sc", label: "SEC" }] }] } } })).ok);
  assert.deepEqual(await dyn.viewsOf(dyn.game, "en", "ideas"), []);
  const qSearch = await dyn.game.call("plot@1/search", { query: "Secret" });
  assert.ok(qSearch.ok && (qSearch.value as unknown[]).length === 0);
  assert.doesNotMatch((await dyn.turn("Walk", "Quiet.")).narrator, /SECRET_TELL/);

  // Multi-sheet: planner and grantRewards route writes to a second sheet plugin.
  let altVal = 0;
  const secondSheet = definePlugin({ id: "test.alt-sheet" })
    .provide(values, { async values() { return { alt: altVal }; } })
    .provide(sheet, {
      async change({ id, by }) { if (id !== "alt") throw fail("not_found", id); altVal += by; return null; },
      async move() { throw fail("invalid_input", "no stages"); },
      async set() { return null; },
      async hidden() { return []; },
      async writable() { return { alt: { kind: "number" as const, min: 0, max: 10, forward: false } }; },
    });
  const multi = await createPluginHarness(
    { "official.sheet": { values: sampleValues }, "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 1 } } },
    {
      plugins: ["official.narrator", "official.time", "official.sheet", "test.alt-sheet", "official.plot"],
      extraPlugins: [secondSheet],
      planReplies: [{ toolCalls: [{ name: "plan", input: { points: [{ if: { elapsed: { min: 2 } }, rewards: [{ value: "alt", by: 2 }] }] } }] }],
    },
  );
  await multi.turn("Plan it.");
  await multi.turn("Wait for dusk.");
  assert.equal(altVal, 2);

  // grantRewards skips absent/forward-locked values, surfaces invalid_input, and propagates listener not_allowed atomically.
  const bad = await createPluginHarness({
    "official.sheet": { values: [{ id: "trust", name: "Trust", start: 2, min: 0, max: 10, forward: true, rule: "Trust." }] },
    "official.plot": {
      points: [
        { id: "ok-skip", hidden: true, when: "Skip", rewards: [{ value: "missing", by: 1 }, { value: "trust", by: -1 }] },
        { id: "open", stage: "Start", choices: [{ id: "broken", label: "Broken", rewards: [{ value: "trust", to: "not-a-stage" }] }] },
      ],
    },
  });
  await bad.turn("Skip", "Ok.", { name: "plot@1/happened", input: { id: "ok-skip" } });
  const broken = await bad.game.call("plot@1/choose", { id: "broken" });
  assert.equal(broken.ok, false);
  assert.equal(broken.error.code, "invalid_input");

  const blocker = definePlugin({ id: "test.block" }).provide(changes, {
    async changed(ev) { if (ev.id === "trust") throw fail("not_allowed", "rejected"); return null; },
  });
  const bk = createKernel({ plugins: [storageMemory(), modelDemo(), blocker, ...official.plugins], texts: official.texts });
  const bg = await bk.create({
    id: "blk", main: "official.narrator", plugins: ["official.narrator", "official.sheet", "official.plot", "test.block"],
    settings: { "official.sheet": { values: sampleValues }, "official.plot": { points: [{ id: "s", stage: "Start", choices: [{ id: "c1", label: "Boost", rewards: [{ value: "trust", by: 1 }] }] }] } },
  });
  await bg.resume();
  const beforeSteps = bg.steps().length;
  const blocked = await bg.call("plot@1/choose", { id: "c1" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, "not_allowed");
  assert.equal(bg.steps().length, beforeSteps);
});

test("quests render giver/reward/deadlines, expire via official.time, support search/filter, hide secret expiry, and chunk >100 rows", async () => {
  const points: Json = [
    { id: "deliver-lamp", quest: "Lantern Run", about: "Carry lamp.", giver: "Su Yao", reward: "Signal Whistle", goal: "Deliver lamp before Day 2", when: "Hand lamp.", deadline: { if: { day: { min: 2 } }, label: "Before Day 2", missed: "Tower went dark." }, rewards: [{ item: "Signal Whistle" }, { value: "rep", by: 2 }] },
    { id: "repair-bell", quest: "Clocktower Watch", giver: "Old Ge", reward: "Harbor Pass", goal: "Oil chain", when: "Oil chain.", rewards: [{ item: "Harbor Pass" }] },
    { id: "salt", quest: "Salt Ledger", giver: "Su Yao", reward: "3 silver", goal: "Count casks", when: "Count casks." },
    { id: "hidden-goal", quest: "Secret Vault", giver: "Iron Meg", goal: "UNSEEN_EXPIRE", hidden: true, when: "Open hatch.", deadline: { if: { elapsed: { min: 1 } }, label: "SECRET-L", missed: "SECRET_MISSED_FACT" } },
    { id: "locked-followup", quest: "Aftermath", giver: "Su Yao", goal: "Report", after: ["repair-bell"], when: "Report." },
    { id: "vis-cancel", quest: "Smuggler", goal: "Help smuggler", when: "Help.", deadline: { if: { elapsed: { min: 20 } }, label: "Day 10", missed: "SMUGGLER_EXPIRED" } },
    { id: "blocker", when: "Alert guard.", cancels: ["vis-cancel"] },
  ];
  const h = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
      "official.sheet": { values: [{ id: "rep", name: "Reputation", start: 0, min: 0, max: 10, rule: "Rep." }] },
      "official.plot": { points },
    },
    { plugins: PLOT_PLUGINS },
  );

  // Initial card localization (en/zh-CN/ja) & read-only search hiding secret/prerequisite quests.
  const plotCards = (await h.viewsOf(h.game, "en", "panel")).filter((v) => v.plugin === "official.plot" && v.block.type === "card");
  assert.equal((plotCards[0]!.block as { title: string }).title, "Lantern Run (0/1)");
  const zhRows = ((await h.viewsOf(h.game, "zh-CN", "panel")).find((v) => v.plugin === "official.plot" && v.block.type === "card")!.block as { rows: { name: string }[] }).rows;
  assert.deepEqual(zhRows.slice(0, 2).map((r) => r.name), ["\u59d4\u6258\u4eba", "\u62a5\u916c"]);
  const jaRows = ((await h.viewsOf(h.game, "ja", "panel")).find((v) => v.plugin === "official.plot" && v.block.type === "card")!.block as { rows: { name: string }[] }).rows;
  assert.deepEqual(jaRows.slice(0, 2).map((r) => r.name), ["\u4f9d\u983c\u4eba", "\u5831\u916c"]);

  const steps0 = h.game.steps().length;
  const search = async (input: Json) => {
    const r = await h.game.call("plot@1/search", input);
    assert.ok(r.ok);
    return (r.value as { quest: string }[]).map((q) => q.quest);
  };
  assert.deepEqual(await search({}), ["Lantern Run", "Clocktower Watch", "Salt Ledger", "Smuggler"]);
  assert.equal(h.game.steps().length, steps0);
  assert.deepEqual(await search({ giver: "su yao" }), ["Lantern Run", "Salt Ledger"]);
  assert.deepEqual(await search({ query: "whistle" }), ["Lantern Run"]);
  assert.deepEqual(await search({ query: "UNSEEN" }), []);

  // Turn 1: complete repair-bell, begin dynamic quest with giver+reward, cancel vis-cancel; hidden-goal expires silently!
  const t1 = await h.turn(
    "Oil chain", "Bell rings.",
    { name: "plot@1/happened", input: { id: "repair-bell" } },
    { name: "plot@1/begin", input: { quest: "Salt Vault", about: "Check lock.", giver: "Iron Meg", reward: "3 silver", goals: ["Inspect lock"] } },
    { name: "plot@1/happened", input: { id: "blocker" } },
  );
  assert.doesNotMatch(t1.judge, /Plot point conditions are verified automatically/);
  const t1Text = h.game.steps().at(-1)!.shows.map((s) => h.game.render(s, "en")).map((b) => (b.type === "text" ? b.text : "")).join("\n");
  assert.doesNotMatch(t1Text, /UNSEEN_EXPIRE|SECRET-L/);
  assert.match(t1Text, /Goal missed: Help smuggler/);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Harbor Pass/);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Iron Meg.*3 silver/);

  // Turn 2: Day 2 auto-expires Lantern Run with notice & cache-safe prompt prefix.
  const beforeExpire = h.game.steps().at(-1)!.seq;
  const t2 = await h.turn("Wander docks", "Dawn breaks.");
  assert.deepEqual(t2.narrateMessages.slice(0, t1.narrateMessages.length), t1.narrateMessages);
  assert.doesNotMatch(t2.narrator, /SECRET_MISSED_FACT|SMUGGLER_EXPIRED/);
  assert.ok(h.game.steps().at(-1)!.shows.map((s) => h.game.render(s, "en")).some((b) => b.type === "text" && b.text === "Deadline passed (Before Day 2): Deliver lamp before Day 2"));

  // Turn 3: deadline.missed told to narrator; expired goal cannot complete.
  const t3 = await h.turn("Look tower", "Dark.", { name: "plot@1/happened", input: { id: "deliver-lamp" } });
  assert.match(t3.narrator, /Tower went dark\./);
  assert.doesNotMatch(JSON.stringify((await h.viewsOf(h.game, "en", "panel")).filter((v) => v.plugin === "official.items")), /Signal Whistle/);

  // Read-only Tasks panel (no filter write method or inline form); read-only plot@1/search filters without adding steps; restore & branch completion.
  const plotBlocks = async (target = h.game, lang = "en") => (await h.viewsOf(target, lang, "panel")).filter((v) => v.plugin === "official.plot").map((v) => v.block);
  assert.equal((await plotBlocks()).some((b) => b.type === "form"), false);
  const badPlotFilter = await h.game.call("plot@1/filter", { status: "missed" });
  assert.equal(!badPlotFilter.ok && badPlotFilter.error.code, "not_found");
  const beforeMissedSearch = h.game.steps().length;
  assert.deepEqual(await search({ status: "missed" }), ["Lantern Run", "Smuggler"]);
  assert.deepEqual(await search({ query: "nonexistent" }), []);
  assert.equal(h.game.steps().length, beforeMissedSearch);
  assert.ok((await plotBlocks(await h.roundTrip("q-copy"))).some((b) => b.type === "card" && b.title === "Lantern Run (0/1)"));

  // Branch back before Day 2 and finish Lantern Run in time -> earns Signal Whistle + 2 Reputation.
  assert.ok((await h.game.call("kernel@1/goto", { step: beforeExpire })).ok);
  await h.turn("Sprint to tower", "Delivered.", { name: "plot@1/happened", input: { id: "deliver-lamp" } });
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Signal Whistle/);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "status")), /"2\/10"/);

  // Degrades without official.time and when official.plot is disabled.
  const noTime = await createPluginHarness(
    { "official.plot": { points: [{ id: "t", quest: "Tide", goal: "Dock", when: "Dock.", deadline: { if: { day: { min: 2 } }, label: "Day 2" } }] } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.plot"] },
  );
  await noTime.turn("Walk", "Mist.");
  assert.match(JSON.stringify(await noTime.viewsOf(noTime.game, "en", "panel")), /open \(Day 2\)/);
  assert.ok((await noTime.game.call("kernel@1/change", { off: ["official.plot"] })).ok);
  assert.deepEqual(await noTime.viewsOf(noTime.game, "en", "panel"), []);

  // Quest cards chunk cleanly at 100 rows (2 metadata + 98 goals = [100]; +1 dynamic -> [100, 1]).
  const makeGoals = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `g-${i}`, quest: "Grand Ledger", ...(i === 0 ? { about: "Audit.", giver: "Su Yao", reward: "Gold Seal" } : {}),
    goal: `Berth #${i + 1}`, when: `Inspect #${i + 1}.`,
  }));
  const chunk = await createPluginHarness({ "official.plot": { points: makeGoals(98) } });
  const c100 = (await chunk.viewsOf(chunk.game, "en", "panel")).filter((v) => v.plugin === "official.plot" && v.block.type === "card");
  assert.deepEqual(c100.map((c) => (c.block.type === "card" ? c.block.rows.length : 0)), [100]);
  assert.ok((await chunk.game.call("kernel@1/change", { add: { "official.plot": { points: [{ id: "g-99", quest: "Grand Ledger", goal: "Berth #99", when: "Done." }] } } })).ok);
  const c101 = (await chunk.viewsOf(chunk.game, "en", "panel")).filter((v) => v.plugin === "official.plot" && v.block.type === "card");
  assert.deepEqual(c101.map((c) => (c.block.type === "card" ? c.block.rows.length : 0)), [100, 1]);
});
