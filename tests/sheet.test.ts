import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, fail, type Json } from "#kernel";
import { changes } from "#contracts/changes";
import { review } from "#contracts/review";
import { sheet } from "#contracts/sheet";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createPluginHarness, official } from "./plugin-harness.ts";

const sampleValues: Json = [
  { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Drops when hurt." },
  { id: "rot", name: "Fog-Rot", start: 0, min: 0, max: 100, forward: true, rule: "Only rises." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Time." },
  { id: "secret", name: "Secret Trust", start: 2, min: 0, max: 10, hidden: true, rule: "Hidden." },
];

test("affinity thresholds, custom levels, validation, unified Affinity panel, secrecy, and undo/branch/restore", async () => {
  const h = await createPluginHarness(
    {
      "official.sheet": {
        manualCorrection: true,
        values: [
          { id: "haruka", name: "Haruka", person: true, start: 0, min: -100, max: 100, rule: "Routine +1..5." },
          { id: "graham", name: "Graham Pike", person: true, start: -20, min: -100, max: 100, rule: "Drops on distrust." },
        ],
      },
      "official.plot": { points: [{ id: "friend", quest: "Haruka", goal: "Reach Friendly", if: { "haruka.level": ["Friendly", "Close", "Devoted"] } }] },
      "official.checks": { harder: [{ id: "cold-graham", kinds: ["persuade"], if: { "graham.level": ["Cold", "Hostile"] }, reason: "Graham Pike (Cold)" }] },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.checks"], spy: true },
  );

  // Opening sends affinity in newest message only (system prompt stays clean).
  const firstNarrate = h.asked.find((r) => r.purpose === "narrate")!.messages;
  assert.doesNotMatch(firstNarrate[0]!.text, /Haruka/);
  assert.match(firstNarrate.at(-1)!.text, /Haruka: Neutral \(0, -100\.\.100\)/);
  assert.deepEqual(await h.read(), { haruka: 0, "haruka.level": "Neutral", graham: -20, "graham.level": "Cold" });

  // Verify every V1 threshold boundary.
  for (const [score, expected] of [
    [-100, "Hostile"], [-60, "Hostile"], [-59, "Cold"], [-20, "Cold"],
    [-19, "Neutral"], [19, "Neutral"], [20, "Friendly"], [59, "Friendly"],
    [60, "Close"], [84, "Close"], [85, "Devoted"], [100, "Devoted"],
  ] as [number, string][]) {
    assert.ok((await h.game.call("sheet@1/set", { id: "haruka", value: score })).ok);
    assert.equal((await h.read())["haruka.level"], expected, `score ${score}`);
  }
  assert.ok((await h.game.call("sheet@1/set", { id: "haruka", value: 15 })).ok);
  const beforeUp = h.game.steps().at(-1)!.seq;

  // Crossing Neutral -> Friendly fires both numeric and .level changes@1 and settles plot; Cold Graham drives checks.
  const t1 = await h.turn("Help Haruka", "She smiles.", { name: "sheet@1/change", input: { id: "haruka", by: 10 } });
  assert.deepEqual(h.announced, [{ id: "haruka", before: 15, now: 25 }, { id: "haruka.level", before: "Neutral", now: "Friendly" }]);
  assert.match(t1.judge, /Hostile > Cold > Neutral > Friendly > Close > Devoted/);

  const t2 = await h.turn("Ask Graham", "Graham frowns.", { name: "check@1/attempt", input: { what: "convince Graham", difficulty: "normal", kind: "persuade" } });
  assert.deepEqual(t2.narrateMessages.slice(0, t1.narrateMessages.length), t1.narrateMessages);
  assert.match(JSON.stringify(h.game.steps().at(-2)!.shows.map((s) => h.game.render(s))), /Graham Pike \(Cold\)/);

  // Restore, undo, branch, and disable official.sheet cleanly.
  assert.deepEqual(await h.read(await h.roundTrip("aff-copy")), { haruka: 25, "haruka.level": "Friendly", graham: -20, "graham.level": "Cold" });
  assert.ok((await h.game.call("kernel@1/goto", { step: beforeUp })).ok);
  await h.turn("Argue", "She turns cold.", { name: "sheet@1/change", input: { id: "haruka", by: -40 } });
  assert.equal((await h.read())["haruka.level"], "Cold");
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.sheet"] })).ok);
  assert.equal((await h.viewsOf(h.game, "en", "panel")).filter((v) => v.block.type === "card" && v.block.title === "Affinity").length, 0);

  // Custom levels + invalid person/level schema rejections.
  const custom = await createPluginHarness(
    { "official.sheet": { values: [{ id: "su-yao", name: "Su Yao", person: true, start: 1, min: 0, max: 10, levels: [{ min: 0, name: "Wary" }, { min: 3, name: "Guarded" }, { min: 7, name: "Trusted" }], rule: "Secret." }] } },
    { spy: true },
  );
  assert.deepEqual(await custom.read(), { "su-yao": 1, "su-yao.level": "Wary" });
  const ct = await custom.turn("Guard letter", "She nods.", { name: "sheet@1/change", input: { id: "su-yao", by: 6 } });
  assert.equal((await custom.read())["su-yao.level"], "Trusted");
  assert.match(ct.judge, /Wary 0 \| Guarded 3 \| Trusted 7/);

  for (const bad of [
    [{ id: "a", name: "A", person: true, health: true, start: 5, min: 0, max: 10, rule: "r" }],
    [{ id: "a", name: "A", person: true, world: true, start: 5, min: 0, max: 10, rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 1, name: "Low" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "A" }, { min: 0, name: "B" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "A" }, { min: 11, name: "B" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "Same" }, { min: 5, name: "Same" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, rule: "r" }, { id: "a.level", name: "Clash", start: 0, min: 0, max: 10, rule: "r" }],
    [{ id: "dup", name: "A", start: 0, min: 0, max: 10, rule: "r" }, { id: "dup", name: "B", start: 0, min: 0, max: 10, rule: "r" }],
  ] as Json[]) {
    await assert.rejects(createPluginHarness({ "official.sheet": { values: bad } }), { code: "invalid_input" });
  }

  // Unified Affinity panel, en/zh-CN/ja notices, hidden spy silence, default read-only sheet@1/set gate, corrected_level, and mid-game add/undo.
  const ui = await createPluginHarness({
    "official.sheet": {
      values: [
        { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Harm." },
        { id: "haruka", name: "Haruka", person: true, start: 15, min: -100, max: 100, rule: "Kindness." },
        { id: "mio", name: "Mio", person: true, stages: ["Stranger", "Acquaintance", "Friend"], start: 1, rule: "Tasks." },
        { id: "spy", name: "Secret Informant", person: true, hidden: true, start: 0, min: -100, max: 100, rule: "Hidden." },
      ],
    },
  });
  assert.equal((await ui.viewsOf(ui.game, "en", "panel")).some((v) => v.block.type === "form"), false);
  const blockedSet = await ui.game.call("sheet@1/set", { id: "haruka", value: 60 });
  assert.equal(!blockedSet.ok && blockedSet.error.code, "not_allowed");
  assert.equal((await ui.viewsOf(ui.game, "zh-CN", "panel"))[0]!.block.type === "card" && ((await ui.viewsOf(ui.game, "zh-CN", "panel"))[0]!.block as { title: string }).title, "\u597d\u611f");
  assert.equal((await ui.viewsOf(ui.game, "ja", "panel"))[0]!.block.type === "card" && ((await ui.viewsOf(ui.game, "ja", "panel"))[0]!.block as { title: string }).title, "\u597d\u611f\u5ea6");
  assert.doesNotMatch(JSON.stringify(await ui.viewsOf(ui.game, "en", "panel")), /Secret Informant/);
  const same = await ui.turn("Greet", "Waves.", { name: "sheet@1/change", input: { id: "haruka", by: 3 } }, { name: "sheet@1/change", input: { id: "spy", by: 30 } });
  assert.deepEqual(same.messages, ["Affinity \u00b7 Haruka +3 (18, Neutral)"]);
  const up = await ui.turn("Help", "Thanks.", { name: "sheet@1/change", input: { id: "haruka", by: 7 } }, { name: "sheet@1/move", input: { id: "mio", to: "Friend" } });
  assert.deepEqual(up.messages, ["Affinity \u00b7 Haruka +7 (Neutral \u2192 Friendly)", "Affinity \u00b7 Mio: Acquaintance \u2192 Friend"]);
  assert.ok((await ui.game.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.equal((await ui.game.call("sheet@1/set", { id: "spy", value: 10 })).ok, false);
  assert.ok((await ui.game.call("sheet@1/set", { id: "haruka", value: 60 })).ok);
  assert.deepEqual(ui.game.render(ui.game.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Corrected Haruka: Close (60, -100..100) (Friendly \u2192 Close)" });
  assert.ok((await ui.game.call("kernel@1/change", { add: { "official.sheet": { values: [{ id: "ren", name: "Ren", person: true, start: 20, min: -100, max: 100, rule: "Trust." }] } } })).ok);
  assert.match(JSON.stringify(await ui.viewsOf(ui.game, "en", "panel")), /Ren.*Friendly \(20\)/);
  assert.ok((await ui.game.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(JSON.stringify(await ui.viewsOf(ui.game, "en", "panel")), /Ren/);
});

test("reentrant plot rewards preserve changes@1 write order, >100 rows chunk cleanly, rolled-back writes stay silent, and ping-pong loops abort", async () => {
  // 1. Reentrant plot reward dispatches changes@1 in write order.
  const observed: { id: string; before: number | string; now: number | string }[] = [];
  const spy = definePlugin({ id: "test.change-spy" }).provide(changes, { async changed(ev) { observed.push(ev); return null; } });
  const k = createKernel({ plugins: [storageMemory(), modelDemo(), ...official.plugins, spy], texts: official.texts });
  const g = await k.create({
    id: "reentrant", main: "official.narrator", plugins: ["official.narrator", "official.sheet", "official.plot", "test.change-spy"],
    settings: {
      "official.sheet": { manualCorrection: true, values: [{ id: "haruka", name: "Haruka", person: true, start: 0, min: 0, max: 100, levels: [{ min: 0, name: "Neutral" }, { min: 25, name: "Friendly" }, { min: 60, name: "Close" }], rule: "Affinity." }] },
      "official.plot": { points: [{ id: "bonus", hidden: true, if: { haruka: { min: 30 } }, rewards: [{ value: "haruka", by: 40 }] }] },
    },
  });
  await g.resume();
  observed.length = 0;
  assert.ok((await g.call("sheet@1/set", { id: "haruka", value: 30 })).ok);
  assert.deepEqual(observed, [
    { id: "haruka", before: 0, now: 30 },
    { id: "haruka.level", before: "Neutral", now: "Friendly" },
    { id: "haruka", before: 30, now: 70 },
    { id: "haruka.level", before: "Friendly", now: "Close" },
  ]);

  // 2. 100 -> 101 affinity people chunk cleanly across cards ([100] -> [100, 1]).
  const makePeople = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p-${i}`, name: `Person ${i + 1}`, person: true, start: 0, min: 0, max: 100, rule: "Bond." }));
  const chunk = await createPluginHarness({ "official.sheet": { values: makePeople(100) } });
  assert.deepEqual((await chunk.viewsOf(chunk.game, "en", "panel")).map((v) => (v.block.type === "card" ? v.block.rows.length : 0)), [100]);
  assert.ok((await chunk.game.call("kernel@1/change", { add: { "official.sheet": { values: [{ id: "p-100", name: "Person 101", person: true, start: 0, min: 0, max: 100, rule: "Bond." }] } } })).ok);
  assert.deepEqual((await chunk.viewsOf(chunk.game, "en", "panel")).map((v) => (v.block.type === "card" ? v.block.rows.length : 0)), [100, 1]);

  // 3. Rolled-back child writes never fire changes@1 listeners.
  const boomContract = defineContract("boom@1", { methods: { run: { input: z.null(), output: z.null(), effect: "write" } } });
  const subBoom = definePlugin({ id: "test.sub-boom", uses: { sheet } }).provide(boomContract, {
    async run(_, ctx) { await ctx.use.sheet.change({ id: "y", by: 1 }); throw fail("conflict", "sub failed"); },
  });
  const rbEvents: string[] = [];
  const catcher = definePlugin({ id: "test.catcher", uses: { boom: boomContract } }).provide(changes, {
    async changed(ev, ctx) { rbEvents.push(ev.id); if (ev.id === "x" && ev.now === 1) try { await ctx.use.boom.run(null); } catch {} return null; },
  });
  const watcher = definePlugin({ id: "test.watch" }).provide(changes, {
    async changed(ev) { if (ev.id === "y") rbEvents.push("watcher-y"); return null; },
  });
  const kRb = createKernel({ plugins: [storageMemory(), modelDemo(), ...official.plugins, subBoom, catcher, watcher], texts: official.texts });
  const gRb = await kRb.create({
    id: "rb", main: "official.narrator", plugins: ["official.narrator", "official.sheet", "official.plot", "test.sub-boom", "test.catcher", "test.watch"],
    settings: {
      "official.sheet": { manualCorrection: true, values: [{ id: "x", name: "X", start: 0, min: 0, max: 10, rule: "X." }, { id: "y", name: "Y", start: 0, min: 0, max: 10, rule: "Y." }] },
      "official.plot": { points: [{ id: "y-hit", quest: "Secret", goal: "Hit Y", if: { y: { min: 1 } } }] },
    },
  });
  await gRb.resume();
  rbEvents.length = 0;
  assert.ok((await gRb.call("sheet@1/set", { id: "x", value: 1 })).ok);
  assert.deepEqual(rbEvents, ["x"]);
  const doneQuests = await gRb.call("plot@1/search", { status: "done" });
  assert.ok(doneQuests.ok && (doneQuests.value as unknown[]).length === 0);

  // 4. Ping-pong listener loop hits loop guard and rolls back the whole step.
  let pings = 0;
  const looper = definePlugin({ id: "test.loop", uses: { sheet } }).provide(changes, {
    async changed(ev, ctx) { if (ev.id === "score" && ++pings <= 60) await ctx.use.sheet.change({ id: "score", by: ev.now === 1 ? -1 : 1 }); return null; },
  });
  const kLoop = createKernel({ plugins: [storageMemory(), modelDemo(), ...official.plugins, looper], texts: official.texts });
  const gLoop = await kLoop.create({
    id: "loop", main: "official.narrator", plugins: ["official.narrator", "official.sheet", "test.loop"],
    settings: { "official.sheet": { manualCorrection: true, values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "S." }] } },
  });
  await gLoop.resume();
  const stepsBefore = gLoop.steps().length;
  const loopRes = await gLoop.call("sheet@1/set", { id: "score", value: 1 });
  assert.equal(loopRes.ok, false);
  assert.match(loopRes.error.message, /circle/);
  assert.ok(pings <= 35);
  assert.equal(gLoop.steps().length, stepsBefore);

  // 5. Parallel review@1 drafts sharing one AbortSignal drain independently without losing events or persisting pending ids.
  const parEvents: { id: string; before: number | string; now: number | string }[] = [];
  let releaseA!: () => void;
  const holdA = new Promise<void>((resolve) => { releaseA = resolve; });
  let enteredA!: () => void;
  const readyA = new Promise<void>((resolve) => { enteredA = resolve; });
  const slowSpy = definePlugin({ id: "test.par-spy" }).provide(changes, {
    async changed(ev) {
      if (ev.id === "a") { enteredA(); await holdA; }
      parEvents.push(ev);
      return null;
    },
  });
  const revA = definePlugin({ id: "test.rev-a", uses: { sheet } }).provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      await ctx.use.sheet.change({ id: "a", by: 1 });
      throw fail("internal", "revA failed");
    },
  });
  const revB = definePlugin({ id: "test.rev-b", uses: { sheet } }).provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      await readyA;
      await ctx.use.sheet.change({ id: "b", by: 1 });
      releaseA();
      return null;
    },
  });
  const par = await createPluginHarness(
    { "official.sheet": { values: [{ id: "a", name: "A", start: 0, min: 0, max: 10, rule: "A." }, { id: "b", name: "B", start: 0, min: 0, max: 10, rule: "B." }] } },
    { plugins: ["official.narrator", "official.sheet", "test.rev-a", "test.rev-b", "test.par-spy"], extraPlugins: [revA, revB, slowSpy], spy: true },
  );
  parEvents.length = 0;
  await par.turn("Act", "Something happens.");
  assert.deepEqual(await par.read(), { a: 0, b: 1 });
  assert.ok(parEvents.some((e) => e.id === "b" && e.before === 0 && e.now === 1), "sibling draft drains its own notification");
  const lastPending = par.game.steps().at(-1)!.changes.findLast((c) => c.plugin === "official.sheet" && c.key === "pending");
  assert.deepEqual(lastPending?.value, [], "no orphaned pending ids persisted");

  // 6. Restored saves carrying legacy orphaned pending IDs (e.g. [2]) never collide with fresh parallel event IDs.
  const staleEvents: { id: string; before: number | string; now: number | string }[] = [];
  let releaseStaleA!: () => void;
  const holdStaleA = new Promise<void>((resolve) => { releaseStaleA = resolve; });
  let enteredStaleA!: () => void;
  const readyStaleA = new Promise<void>((resolve) => { enteredStaleA = resolve; });
  const staleSpy = definePlugin({ id: "test.stale-spy" }).provide(changes, {
    async changed(ev) {
      if (ev.id === "a") { enteredStaleA(); await holdStaleA; }
      staleEvents.push(ev);
      return null;
    },
  });
  const staleRevA = definePlugin({ id: "test.stale-rev-a", uses: { sheet } }).provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      await ctx.use.sheet.change({ id: "a", by: 20 });
      throw fail("internal", "staleRevA failed");
    },
  });
  const staleRevB = definePlugin({ id: "test.stale-rev-b", uses: { sheet } }).provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      await readyStaleA;
      await ctx.use.sheet.change({ id: "b", by: 1 });
      releaseStaleA();
      return null;
    },
  });
  const staleSeed = await createPluginHarness(
    {
      "official.sheet": {
        values: [
          { id: "a", name: "A", person: true, start: 0, min: -100, max: 100, rule: "A." },
          { id: "b", name: "B", start: 0, min: 0, max: 10, rule: "B." },
        ],
      },
    },
    { plugins: ["official.narrator", "official.sheet", "test.stale-rev-a", "test.stale-rev-b", "test.stale-spy"], extraPlugins: [staleRevA, staleRevB, staleSpy], spy: true },
  );
  const patchedSteps = structuredClone([...staleSeed.game.allSteps()]);
  patchedSteps.at(-1)!.changes.push({ plugin: "official.sheet", key: "pending", op: "set", value: [2] });
  const restoredStale = await staleSeed.kernel.restore("sheet-stale-pending", patchedSteps);
  await restoredStale.resume();
  staleEvents.length = 0;
  const staleRes = await restoredStale.call("main@1/respond", { text: "Act on legacy save" });
  assert.equal(staleRes.ok, true);
  assert.deepEqual(await staleSeed.read(restoredStale), { a: 0, "a.level": "Neutral", b: 1 });
  assert.ok(staleEvents.some((e) => e.id === "b" && e.before === 0 && e.now === 1), "sibling draft still drains when legacy pending=[2] existed");
  const stalePending = restoredStale.steps().at(-1)!.changes.findLast((c) => c.plugin === "official.sheet" && c.key === "pending");
  assert.deepEqual(stalePending?.value, [], "stale pending IDs must not accumulate");
});

test("sheet@1/set validation, world rules/values panels, and main-line stages work across undo/branch/restore/disable", async () => {
  const h = await createPluginHarness({
    "official.sheet": {
      manualCorrection: true,
      values: [
        ...sampleValues as Json[],
        { id: "council", name: "Council", start: -1, min: -1, max: 1, world: true, rule: "Standing." },
      ],
      rules: [
        { id: "silence", name: "Silence", category: "Survival", text: "Loud noise draws fog beasts." },
        { id: "decree", name: "Tide-Seal Decree", text: "Unpermitted entry is forbidden." },
      ],
    },
    "official.plot": {
      points: [
        { id: "act-1", stage: "Three-Stroke Warning", about: "Choose your lead." },
        { id: "act-2", stage: "The Deep-Ebb Window", about: "Preserve evidence.", after: ["act-1"], if: { tide: ["flood"] }, tell: "Water returns." },
        { id: "act-3a", stage: "Expose the Truth", after: ["act-2"], when: "Go public.", cancels: ["act-3b"] },
        { id: "act-3b", stage: "Seal the Door", after: ["act-2"], when: "Seal door.", cancels: ["act-3a"] },
        { id: "q1", quest: "Half-Letter", goal: "Read letter", when: "Read it." },
      ],
    },
  });

  // World rules told once at opening, not repeated or shown to bookkeeper; sheet@1/set hidden from model tools.
  const openingTalk = JSON.stringify(h.game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk"));
  assert.match(openingTalk, /\[Survival\] Silence: Loud noise draws fog beasts\./);
  const t0 = await h.turn("Look", "Fog rolls.", { name: "sheet@1/change", input: { id: "rot", by: 15 } });
  assert.ok(!t0.tools.includes("sheet@1/set"));
  assert.match(t0.judge, /tide: Tide \[low > rising > flood\]/);
  assert.doesNotMatch(t0.judge, /Loud noise draws fog beasts/);
  assert.doesNotMatch((await h.turn("Walk", "Quiet.")).narrator, /Loud noise draws fog beasts/);

  // Validation errors and no-ops store 0 steps.
  const before = h.game.steps().length;
  for (const [input, code] of [
    [{ id: "missing", value: 1 }, "not_found"], [{ id: "secret", value: 5 }, "not_found"],
    [{ id: "hp", value: "high" }, "invalid_input"], [{ id: "hp", value: -1 }, "invalid_input"],
    [{ id: "hp", value: 21 }, "invalid_input"], [{ id: "hp", value: 10.5 }, "invalid_input"],
    [{ id: "tide", value: 1 }, "invalid_input"], [{ id: "tide", value: "storm" }, "invalid_input"],
  ] as [Json, string][]) {
    const res = await h.game.call("sheet@1/set", input);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, code);
  }
  assert.ok((await h.game.call("sheet@1/set", { id: "hp", value: 20 })).ok);
  assert.equal(h.game.steps().length, before);

  // Panels: World rules, World values, inline sheet@1/set form, and Main line (1/4) in en/zh-CN/ja (no hidden values).
  const panelEn = await h.viewsOf(h.game, "en", "panel");
  assert.doesNotMatch(JSON.stringify(panelEn), /Secret Trust/);
  assert.ok(panelEn.some((v) => v.plugin === "official.sheet" && v.block.type === "card" && v.block.title === "World rules"));
  assert.ok(panelEn.some((v) => v.plugin === "official.sheet" && v.block.type === "form" && v.block.call === "sheet@1/set" && v.block.input.id === "council"));
  assert.ok(panelEn.some((v) => v.plugin === "official.plot" && v.block.type === "card" && v.block.title === "Main line (1/4)"));
  const panelZh = await h.viewsOf(h.game, "zh-CN", "panel");
  assert.ok(panelZh.some((v) => v.block.type === "card" && v.block.title === "\u4e16\u754c\u89c4\u5219"));
  assert.ok(panelZh.some((v) => v.block.type === "card" && v.block.title === "\u4e3b\u7ebf\uff081/4\uff09"));
  const panelJa = await h.viewsOf(h.game, "ja", "panel");
  assert.ok(panelJa.some((v) => v.block.type === "card" && v.block.title === "\u4e16\u754c\u306e\u30eb\u30fc\u30eb"));
  assert.ok(panelJa.some((v) => v.block.type === "card" && v.block.title === "\u30e1\u30a4\u30f3\u30e9\u30a4\u30f3\uff081/4\uff09"));

  // Manual correction reverses forward-only value, localizes notice, and advances main line to 2/4 -> 3/3 (cancelling act-3b).
  const beforeAct2 = h.game.steps().at(-1)!.seq;
  assert.ok((await h.game.call("sheet@1/set", { id: "rot", value: 5 })).ok);
  assert.deepEqual(h.game.render(h.game.steps().at(-1)!.shows[0]!, "zh-CN"), { type: "text", text: "\u5df2\u4fee\u6b63Fog-Rot\uff1a5/100" });
  assert.ok((await h.game.call("sheet@1/set", { id: "tide", value: "flood" })).ok);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Main line \(2\/4\)/);
  const t3 = await h.turn("Publish notes", "News spreads.", { name: "plot@1/happened", input: { id: "act-3a" } });
  assert.match(t3.narrator, /Current main-line stage: The Deep-Ebb Window/);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Main line \(3\/3\)/);

  // Restore, undo, branch, combat activity@1 lock on sheet@1/set, disable official.sheet / official.plot, and quiet checks when unused.
  assert.match(JSON.stringify(await h.viewsOf(await h.roundTrip("ml-copy"), "en", "panel")), /Expose the Truth/);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Main line \(2\/4\)/);
  assert.ok((await h.game.call("kernel@1/goto", { step: beforeAct2 })).ok);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Main line \(1\/4\)/);
  assert.ok((await h.game.call("kernel@1/change", { on: ["official.combat"] })).ok);
  await h.turn("Ambush", "Guard strikes!", { name: "combat@1/start", input: { enemy: "Guard", hp: 8, attack: 2 } });
  const duringFight = await h.game.call("sheet@1/set", { id: "hp", value: 19 });
  assert.equal(!duringFight.ok && duringFight.error.code, "not_allowed");
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.sheet", "official.plot"] })).ok);
  assert.deepEqual(await h.viewsOf(h.game, "en", "status", "panel"), []);
  assert.match((await h.turn("Continue", "Still going.")).narrator, /No longer true:/);

  const quiet = await createPluginHarness({ "official.sheet": { values: [sampleValues[0]!] }, "official.plot": { points: [{ id: "q", quest: "Q", goal: "G", when: "Done." }] } });
  const quietPanels = await quiet.viewsOf(quiet.game, "en", "panel");
  assert.equal(quietPanels.length, 1);
  assert.equal(quietPanels[0]!.block.type === "card" && quietPanels[0]!.block.title, "Q (0/1)");
});
