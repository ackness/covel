import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import type { AgentQuestion } from "#contracts/agent";
import { modifiers } from "#contracts/modifiers";
import {
  attributeMod,
  attributeModifier,
  attributeSchema,
  checkPointBuySetup,
  pointBuySchema,
  totalSpent,
  validateAllocation,
} from "../plugins/character/points.ts";
import { DEFAULT_SYSTEM, parseDice, resolveCheck, stepDifficulty, systemSchema } from "../plugins/checks/rules.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createPluginHarness, faces, official, rng, type HarnessOptions } from "./plugin-harness.ts";

const CHECK_PLUGINS = ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.items", "official.checks"];

const clockValues: Json = [
  { id: "exposure", name: "Cold and wet", start: 0, min: 0, max: 4, forward: true, rule: "Advances on failed physical checks." },
  { id: "panic", name: "Panic in the car", start: 0, min: 0, max: 3, forward: true, rule: "Advances when setbacks spread." },
];
const clockPoints: Json = [
  { id: "exposure-full", if: { exposure: { min: 4 } }, tell: "Your hands shake with cold and refuse to stay steady." },
  { id: "panic-full", if: { panic: { min: 3 } }, tell: "The car stops listening and forces the end door." },
];
const startItems: Json = [{ name: "Pocket torch", about: "Narrow beam" }, { name: "Track chalk", count: 2 }];
const checkSettings: Record<string, Json> = {
  kinds: [
    { id: "stamina", about: "Enduring cold, wading, forcing heavy doors" },
    { id: "wayfinding", about: "Finding a route in the dark" },
  ],
  costs: [
    { id: "fallback", text: "Word of the setback spreads through the car.", value: "panic" },
    { id: "hard-generic", difficulty: "hard", text: "A hard slip rattles everyone nearby.", value: "panic", by: 2 },
    { id: "soaked", kind: "stamina", text: "Water gets inside your clothes.", value: "exposure" },
    { id: "soaked-hard", kind: "stamina", difficulty: "hard", text: "Freezing water floods your boots.", value: "exposure", by: 2 },
    { id: "soaked-fail", kind: "stamina", outcome: "failure", text: "Cold bites deep into your hands.", value: "exposure" },
    { id: "chalk-worn", kind: "wayfinding", text: "A stick of chalk is worn to nothing.", item: "item-2" },
    { id: "torch-lost", kind: "wayfinding", difficulty: "hard", text: "Your torch slips into the black water.", item: "item-1" },
    { id: "partial-chalk", kind: "wayfinding", outcome: "cost", text: "You make it, grinding down a piece of chalk.", item: "item-2" },
  ],
};

async function checkHarness(settings: Record<string, Record<string, Json>>, options: HarnessOptions = {}) {
  const h = await createPluginHarness({ "official.sheet": { values: [] }, "official.plot": { points: [] }, ...settings }, { plugins: CHECK_PLUGINS, ...options });
  const attempt = async (input: Json, ...randoms: number[]) => {
    h.queue.push(...randoms);
    const res = await h.turn("I try", "You try.", { name: "check@1/attempt", input });
    const cardShow = res.added[0]!.shows.find((s) => s.block.type === "card")!;
    const card = h.game.render(cardShow);
    assert.equal(card.type, "card");
    return { ...res, card, cardShow, told: res.added[1]!.call.input as { data: Record<string, Json> } };
  };
  return { ...h, attempt };
}

test("parseDice and resolveCheck cover d20, percentile, and pool mechanics and reject invalid schemas", async () => {
  assert.deepEqual(parseDice("1d20"), { count: 1, sides: 20, bonus: 0 });
  assert.deepEqual(parseDice("2d20kh1+3"), { count: 2, sides: 20, keep: { mode: "kh", count: 1 }, bonus: 3 });
  assert.deepEqual(parseDice("4d6kl2-1"), { count: 4, sides: 6, keep: { mode: "kl", count: 2 }, bonus: -1 });
  for (const bad of ["", "d20", "0d6", "101d6", "1d1", "1d1001", "2d6kh3", "2d6kh0", "2d6+1001", "1d20abc"]) {
    assert.equal(parseDice(bad), null, bad);
  }
  assert.equal(stepDifficulty("easy", 1), "normal");
  assert.equal(stepDifficulty("hard", 2), "extreme");
  assert.deepEqual(resolveCheck(DEFAULT_SYSTEM, "normal", "normal", "none", rng(20, 11)), {
    baseTarget: 11, target: 11, outcome: "success", diceText: "11", edgeHint: "",
  });

  const d20 = systemSchema.parse({ kind: "d20", dice: "2d6+1", targets: { easy: 8, normal: 10, hard: 12 }, partial: 3, critical: { success: 12, failure: 2 } });
  assert.equal(resolveCheck(d20, "normal", "normal", "none", rng(6, 5, 6)).outcome, "success");
  assert.equal(resolveCheck(d20, "normal", "normal", "none", rng(6, 6, 6)).outcome, "critical-success");
  assert.equal(resolveCheck(d20, "normal", "normal", "none", rng(6, 3, 3), 3).outcome, "success");
  const keepHigh = systemSchema.parse({ kind: "d20", dice: "2d20kh1", targets: { easy: 7, normal: 11, hard: 15 } });
  assert.equal(resolveCheck(keepHigh, "normal", "normal", "none", rng(20, 4, 17), 2).diceText, "19 (17+2)");
  const keepTwo = systemSchema.parse({ kind: "d20", dice: "4d6kh2+1", targets: { easy: 6, normal: 9, hard: 12 } });
  assert.equal(resolveCheck(keepTwo, "normal", "normal", "none", rng(6, 1, 5, 2, 6)).diceText, "12 (6+5+1)");

  const pct = systemSchema.parse({ kind: "percentile", base: 60, partial: 10, critical: { success: 5, failure: 96 } });
  assert.equal(resolveCheck(pct, "normal", "normal", "advantage", rng(100, 80, 40)).edgeHint, "lower");
  assert.equal(resolveCheck(pct, "normal", "hard", "none", rng(100, 40)).outcome, "cost");

  const pool = systemSchema.parse({ kind: "pool", dice: 3, sides: 10, success: 8, partial: 1, critical: { success: 3, failure: 2 } });
  assert.equal(resolveCheck(pool, "normal", "normal", "advantage", rng(10, 2, 8, 9, 10)).outcome, "critical-success");
  assert.equal(resolveCheck(pool, "easy", "easy", "none", rng(10, 1, 1, 4)).outcome, "critical-failure");

  for (const [system, re] of [
    [{ kind: "d20", dice: "bad" }, /invalid dice/],
    [{ kind: "d20", targets: { easy: 15, normal: 10, hard: 20 } }, /targets must not get easier/],
    [{ kind: "percentile", targets: { easy: 30, normal: 50, hard: 20 } }, /targets must not get easier/],
    [{ kind: "pool", sides: 6, success: 7 }, /cannot exceed die sides/],
  ] as [Json, RegExp][]) {
    await assert.rejects(checkHarness({ "official.checks": { system } }), re);
  }
});

test("d20, 2d6, percentile, and pool systems enforce targets, edge, criticals, harder clocks, localization, and undo", async () => {
  // d20 with custom targets, explicit edge, helps cancellation, and critical-failure cost.
  const d20 = await checkHarness({
    "official.sheet": { values: [{ id: "panic", name: "Panic", start: 0, min: 0, max: 4, forward: true, rule: "Panic." }] },
    "official.items": { start: [{ name: "Phone" }] },
    "official.checks": {
      system: { kind: "d20", targets: { easy: 10, normal: 15, hard: 20, extreme: 22 }, edge: true, critical: { success: 20, failure: 1 } },
      costs: [
        { id: "fallback", text: "Panic spreads.", value: "panic" },
        { id: "crit-phone", outcome: "critical-failure", text: "Your phone drowns.", item: "item-1" },
      ],
    },
  });
  const critOk = await d20.attempt({ what: "leap the gap", difficulty: "extreme" }, ...faces(20, 20));
  assert.deepEqual(critOk.card.rows, [{ name: "Extreme", value: "needs 22" }, { name: "Rolled 20", value: "Critical success" }]);
  assert.deepEqual(critOk.told, { data: { reason: "check", tried: "leap the gap", outcome: "critical-success" } });

  const miss = await d20.attempt({ what: "pick the lock", difficulty: "normal" }, ...faces(20, 14));
  assert.equal(miss.card.rows.at(-1)?.value, "Panic spreads.");

  const adv = await d20.attempt({ what: "steady the rope", difficulty: "normal", edge: "advantage" }, ...faces(20, 4, 17));
  assert.deepEqual(adv.card.rows, [
    { name: "Normal", value: "needs 15" },
    { name: "Advantage", value: "the higher die counts" },
    { name: "Rolled 4 / 17", value: "Success" },
  ]);

  const cancel = await d20.attempt({ what: "climb", difficulty: "normal", helps: "Rope", edge: "disadvantage" }, ...faces(20, 16));
  assert.deepEqual(cancel.card.rows.slice(1, 3), [
    { name: "Helps: Rope", value: "cancelled out" },
    { name: "Disadvantage", value: "cancelled out" },
  ]);
  assert.equal(cancel.card.rows.at(-1)?.name, "Rolled 16");

  const critFail = await d20.attempt({ what: "reach the ledge", difficulty: "easy", edge: "disadvantage" }, ...faces(20, 18, 1));
  assert.equal(critFail.card.rows.at(-1)?.value, "Your phone drowns.");
  assert.match(critFail.narrations[1]!, /"outcome":"critical-failure","cost":"Your phone drowns\."/);

  // 2d6+1 PbtA: critical uses natural sum (without +1 bonus); edge: false ignores advantage.
  const pbta = await checkHarness({
    "official.checks": {
      system: { kind: "d20", dice: "2d6+1", targets: { easy: 8, normal: 10, hard: 12, extreme: 14 }, edge: false, partial: 3, critical: { success: 12, failure: 2 } },
    },
  });
  assert.equal((await pbta.attempt({ what: "barter", difficulty: "normal", edge: "advantage" }, ...faces(6, 5, 6))).card.rows.at(-1)?.value, "Success");
  assert.equal((await pbta.attempt({ what: "barter", difficulty: "normal" }, ...faces(6, 6, 6))).card.rows.at(-1)?.value, "Critical success");
  assert.equal((await pbta.attempt({ what: "barter", difficulty: "normal" }, ...faces(6, 3, 3))).card.rows.at(-1)?.value, "Success at a cost");

  // Percentile: flips advantage to lower, handles harder clocks, criticals, zh-CN & ja labels, undo/branch/restore.
  const pct = await checkHarness({
    "official.sheet": { values: [{ id: "exposure", name: "Cold", start: 4, min: 0, max: 4, forward: true, rule: "Cold." }] },
    "official.items": { start: [{ name: "Torch" }] },
    "official.checks": {
      system: {
        kind: "percentile", dice: "1d100", base: 60,
        targets: { easy: { percent: 150 }, normal: {}, hard: { percent: 50 }, extreme: { percent: 20 } },
        edge: true, partial: 10, critical: { success: 5, failure: 96 },
      },
      harder: [{ id: "cold", if: { exposure: { min: 4 } }, kinds: ["mechanics"], reason: "Cold hands" }],
      costs: [{ id: "crit-torch", outcome: "critical-failure", text: "Torch snuffed.", item: "item-1" }],
    },
  });
  const pctAdv = await pct.attempt({ what: "spot a clue", difficulty: "normal", helps: "Lens" }, ...faces(100, 78, 42));
  assert.equal(pctAdv.card.rows[1]?.value, "the lower die counts");
  assert.equal(pctAdv.card.rows[2]?.value, "Success");
  assert.equal((await pct.attempt({ what: "listen", difficulty: "normal", edge: "disadvantage" }, ...faces(100, 20, 67))).card.rows.at(-1)?.value, "Success at a cost");
  assert.equal((await pct.attempt({ what: "wire", difficulty: "normal", kind: "mechanics" }, ...faces(100, 45))).card.rows[1]?.value, "30 or under");
  const pctCritOk = await pct.attempt({ what: "crack", difficulty: "extreme" }, ...faces(100, 3));
  assert.equal(pctCritOk.card.rows.at(-1)?.value, "Critical success");
  const beforeSeq = pct.game.steps().at(-1)!.seq;
  const pctCritFail = await pct.attempt({ what: "crack", difficulty: "easy" }, ...faces(100, 98));
  assert.doesNotMatch(JSON.stringify(await pct.viewsOf()), /Torch/);
  const zhCard = pct.game.render(pctCritFail.cardShow, "zh-CN");
  assert.ok(zhCard.type === "card" && zhCard.rows[0]?.name === "\u7b80\u5355" && zhCard.rows[1]?.value === "\u5927\u5931\u8d25");
  const jaCard = pct.game.render(pctCritOk.cardShow, "ja");
  assert.ok(jaCard.type === "card" && jaCard.rows[1]?.value === "\u5927\u6210\u529f");
  assert.ok((await pct.game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await pct.viewsOf()), /Torch/);
  assert.ok((await pct.game.call("kernel@1/goto", { step: beforeSeq })).ok);
  assert.equal(JSON.stringify(await pct.viewsOf(await pct.roundTrip())), JSON.stringify(await pct.viewsOf()));

  // Pool: +1/-1 die, glitch critical failure, harder clock, and reroll mode.
  const pool = await checkHarness({
    "official.sheet": { values: [{ id: "panic", name: "Panic", start: 4, min: 0, max: 4, forward: true, rule: "Panic." }] },
    "official.checks": {
      system: { kind: "pool", dice: 3, sides: 10, success: 8, targets: { easy: 1, normal: 2, hard: 3, extreme: 4 }, edge: "dice", partial: 1, critical: { success: 3, failure: 2 } },
      harder: [{ id: "panic", if: { panic: { min: 4 } }, kinds: ["rapport"], reason: "Panic" }],
    },
  });
  assert.equal((await pool.attempt({ what: "climb", difficulty: "normal", helps: "Gloves" }, ...faces(10, 2, 8, 9, 10))).card.rows.at(-1)?.value, "Critical success");
  assert.equal((await pool.attempt({ what: "sneak", difficulty: "normal", edge: "disadvantage" }, ...faces(10, 8, 4))).card.rows.at(-1)?.value, "Success at a cost");
  assert.equal((await pool.attempt({ what: "steady", difficulty: "easy" }, ...faces(10, 1, 1, 5))).card.rows.at(-1)?.value, "Critical failure");
  assert.equal((await pool.attempt({ what: "calm", difficulty: "normal", kind: "rapport" }, ...faces(10, 8, 9, 4))).card.rows[1]?.value, "needs 3 (8+)");

  const reroll = await checkHarness({
    "official.checks": { system: { kind: "pool", dice: 2, sides: 6, success: 5, targets: { easy: 1, normal: 2, hard: 2, extreme: 3 }, edge: "reroll" } },
  });
  assert.equal((await reroll.attempt({ what: "brace", difficulty: "normal", edge: "advantage" }, ...faces(6, 2, 3, 5, 6))).card.rows.at(-1)?.name, "Rolled 2, 3 / 5, 6 (2 successes)");
});

test("a blocked check commits without dice or cost and resumes once after a failed handoff", async () => {
  const what = "cut the rope", kind = "might", blockedReason = "Both hands are tied";
  let outage = true;
  const h = await checkHarness({
    "official.items": { start: startItems },
    "official.watch": { autoReview: false, initial: [{ target: "player", state: blockedReason }] },
    "official.checks": { system: { kind: "d20", edge: false }, costs: [{ id: "loss", item: "item-1", text: "Torch lost" }] },
  }, {
    plugins: [...CHECK_PLUGINS, "official.agent", "official.watch"],
    randoms: faces(20, 1),
    onModel: ({ messages, purpose, tools }) => {
      if (tools.some(t => t.name === "submit_verdicts"))
        return Promise.resolve({ text: JSON.stringify({ verdicts: [{ id: "check_edge", choice: "blocked", reason: blockedReason }] }) });
      if (outage && purpose === "narrate" && messages.at(-1)!.text.includes('"outcome":"blocked"')) {
        outage = false;
        return Promise.reject(new Error("Narrator offline"));
      }
    },
  });
  const turn = await h.turn(what, "You reach for the blade.", { name: "check@1/attempt", input: { what, kind, difficulty: "normal" } });
  assert.equal(turn.added.length, 1);
  const step = turn.added[0]!;
  const changes = step.changes.filter(c => c.plugin === "official.checks");
  assert.equal(changes.findLast(c => c.key === "open")?.value, false);
  assert.deepEqual(changes.filter(c => c.key === "log").map(c => c.value), [{ entry: "blocked", by: "check", what, kind, blockedReason }]);
  assert.equal(step.changes.some(c => c.plugin === "official.items"), false);
  assert.equal(h.asked.filter(r => r.tools.includes("check@1/attempt")).length, 1, "no bookkeeper correction");
  assert.match(h.asked.find(r => r.tools.includes("submit_verdicts"))!.last, /"choices":\["normal","blocked"\]/);
  const show = step.shows.find(s => s.plugin === "official.checks")!;
  const card = h.game.render(show);
  assert.ok(card.type === "card");
  assert.deepEqual(card.rows, [{ name: "Action blocked", value: blockedReason }]);
  const copy = await h.roundTrip();
  assert.ok((await copy.resume())?.ok);
  assert.deepEqual(copy.steps().at(-1)!.call.input, { data: { reason: "check", tried: what, kind, outcome: "blocked", blockedReason } });
  assert.equal(await copy.resume(), undefined);
  assert.deepEqual(h.queue, faces(20, 1));
  const panel = async () => (await h.viewsOf(copy)).find(v => v.plugin === "official.checks")!.block;
  assert.match(JSON.stringify(await panel()), /Blocked .* Both hands are tied/);
  assert.ok((await copy.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(JSON.stringify(await panel()), /Blocked/);
});

test("uncertain item rulings keep burdens, suppress upgrades and skip stale equipment across batches", async () => {
  const extra = definePlugin({ id: "test.gear" }).provide(modifiers, {
    forCheck: async () => [
      { reason: "Skill", rating: 40 },
      { reason: "Missing", itemId: "gone", bonus: -10 },
      { reason: "Stowed", itemId: "spare", bonus: -10 },
      { reason: "Curse", itemId: "ring-0", rating: 45, steps: -1, bonus: -1 },
    ],
  });
  const rings = Array.from({ length: 15 }, (_, i) => ({
    id: `ring-${i}`, name: `Ring ${i}`, equipped: true, effects: { check: { attribute: "might", modifier: i === 0 ? -2 : 2 } },
  }));
  const batches: AgentQuestion[][] = [];
  const h = await checkHarness({
    "official.items": { start: [...rings, { id: "spare", name: "Spare" }] },
    "official.watch": { autoReview: false, initial: [{ target: "player", state: "Hands tied" }] },
    "official.checks": { system: { kind: "percentile", base: 50 } },
  }, {
    plugins: [extra.id, ...CHECK_PLUGINS, "official.watch", "official.agent"],
    extraPlugins: [extra],
    onModel: ({ messages, tools }) => {
      if (!tools.some(t => t.name === "submit_verdicts")) return undefined;
      const batch: AgentQuestion[] = JSON.parse(messages.at(-1)!.text.split("[questions]\n")[1]!);
      batches.push(batch);
      const verdicts = batch.map(q => ({ id: q.id, choice: q.question.includes("Ring 14") ? "applicable" : null, reason: "Unclear" }));
      return Promise.resolve({ text: JSON.stringify({ verdicts }) });
    },
  });
  const { card } = await h.attempt({ what: "lift", kind: "might", difficulty: "normal", helps: "Ring 1" }, ...faces(100, 40, 10));
  assert.deepEqual(batches.map(b => b.length), [16, 1]);
  assert.deepEqual(batches[0]![0]!.choices, ["normal", "advantage", "disadvantage", "blocked"]);
  assert.equal(card.rows[0]!.value, "39 or under");
  assert.match(card.rows[1]!.name, /Effect unclear/);
  assert.equal(card.rows[2]!.value, "Skill, Curse, Ring 0 (-2), Ring 14 (+2)");
  assert.deepEqual(h.queue, faces(100, 10), "an unconfirmed item cannot also grant advantage via helps");
  assert.equal(card.rows.at(-1)!.value, "Failure");

  // Even without active watches, unequipped itemId modifiers are skipped; inapplicable verdicts strip benefits but keep burdens.
  const burdenPlugin = definePlugin({ id: "test.burden-gear" }).provide(modifiers, {
    forCheck: async () => [
      { reason: "Stowed Blade (+5)", itemId: "stowed", bonus: 5 },
      { reason: "Cursed Blade (+3, +1 step)", itemId: "cursed", bonus: 3, steps: 1 },
      { reason: "Lead Ring (-2)", itemId: "lead", bonus: -2 },
    ],
  });
  const noWatch = await checkHarness({
    "official.items": { start: [{ id: "stowed", name: "Stowed Blade", equipped: false }] },
  }, { plugins: [burdenPlugin.id, ...CHECK_PLUGINS], extraPlugins: [burdenPlugin] });
  const nw = await noWatch.attempt({ what: "shove", kind: "might", difficulty: "normal" }, ...faces(20, 7));
  assert.equal(nw.card.rows.at(-1)?.value, "Failure", "unequipped itemId must be ignored even with 0 active watches");

  const withWatch = await checkHarness({
    "official.items": { start: [
      { id: "cursed", name: "Cursed Blade", equipped: true },
      { id: "lead", name: "Lead Ring", equipped: true },
    ] },
    "official.watch": { autoReview: false, initial: [{ target: "player", state: "Hands tied" }] },
  }, {
    plugins: [burdenPlugin.id, ...CHECK_PLUGINS, "official.watch", "official.agent"],
    extraPlugins: [burdenPlugin],
    onModel: ({ messages, tools }) => {
      if (!tools.some(t => t.name === "submit_verdicts")) return undefined;
      const batch: AgentQuestion[] = JSON.parse(messages.at(-1)!.text.split("[questions]\n")[1]!);
      return Promise.resolve({ text: JSON.stringify({ verdicts: batch.map(q => ({ id: q.id, choice: q.id === "check_edge" ? "normal" : "inapplicable", reason: "Hands tied" })) }) });
    },
  });
  const ww = await withWatch.attempt({ what: "shove", kind: "might", difficulty: "normal" }, ...faces(20, 15));
  assert.equal(ww.card.rows[1]?.value, "needs 15", "inapplicable cursed blade retains steps: +1 burden");
  assert.equal(ww.card.rows[2]?.value, "Lead Ring (-2)", "inapplicable lead ring retains bonus: -2 burden");
  assert.equal(ww.card.rows.at(-1)?.value, "Success at a cost", "15 - 2 = 13 vs hard target 15 (partial 3)");
});

test("failure costs settle by specificity, advance clocks and stages, fall through on full/missing items, and honor harder caps and secrecy", async () => {
  const { game, attempt, viewsOf } = await checkHarness({
    "official.sheet": { values: clockValues },
    "official.plot": { points: clockPoints },
    "official.items": { start: startItems },
    "official.checks": checkSettings,
  });

  // Specificity: kind+difficulty (+2 exposure) > kind+outcome (+1) > full-clock clamp (+1 actual delta) + plot trigger > fallback panic (+2).
  const first = await attempt({ what: "shove the door", difficulty: "hard", kind: "stamina" }, ...faces(20, 4));
  assert.equal(first.card.rows.at(-1)?.value, "Freezing water floods your boots.");
  assert.deepEqual(first.told.data.costApplied, { value: "exposure", by: 2 });
  assert.match(first.judge, /Check kinds for check@1\/attempt\.kind:\n- stamina: Enduring cold/);
  assert.match(first.narrations[1]!, /Cold and wet: 2\/4/);
  assert.equal((await attempt({ what: "wade", difficulty: "normal", kind: "stamina" }, ...faces(20, 3))).card.rows.at(-1)?.value, "Cold bites deep into your hands.");
  const fullExp = await attempt({ what: "brace", difficulty: "hard", kind: "stamina" }, ...faces(20, 2));
  assert.deepEqual(fullExp.told.data.costApplied, { value: "exposure", by: 1 });
  assert.match(fullExp.narrations[1]!, /Your hands shake with cold and refuse to stay steady\./);
  assert.equal((await attempt({ what: "lift", difficulty: "hard", kind: "stamina" }, ...faces(20, 2))).card.rows.at(-1)?.value, "A hard slip rattles everyone nearby.");
  await attempt({ what: "steady", difficulty: "normal" }, ...faces(20, 2));
  const capped = await attempt({ what: "steady", difficulty: "normal" }, ...faces(20, 2));
  assert.equal(capped.card.rows.some((r) => r.name === "Cost"), false);
  assert.equal("cost" in capped.told.data || "costApplied" in capped.told.data, false);

  // Item fall-through + partial success ("cost") skipping default failure costs; handoff carries actual applied item/sheet cost to bookkeeper.
  const itemFlow = await checkHarness({
    "official.sheet": { values: clockValues },
    "official.items": { start: startItems },
    "official.checks": checkSettings,
  });
  assert.equal((await itemFlow.attempt({ what: "map", difficulty: "normal", kind: "wayfinding" }, ...faces(20, 18))).card.rows.some((r) => r.name === "Cost"), false);
  const partialMark = await itemFlow.attempt({ what: "mark", difficulty: "normal", kind: "wayfinding" }, ...faces(20, 9));
  assert.equal(partialMark.card.rows.at(-1)?.value, "You make it, grinding down a piece of chalk.");
  assert.deepEqual(partialMark.told.data.costApplied, { item: "item-2", count: 1 });
  assert.match(itemFlow.asked.findLast((r) => r.purpose === "judge")!.last, /"cost":"You make it, grinding down a piece of chalk\.","costApplied":\{"item":"item-2","count":1\}/);
  assert.equal((await itemFlow.attempt({ what: "step", difficulty: "normal", kind: "stamina" }, ...faces(20, 9))).card.rows.some((r) => r.name === "Cost"), false);
  assert.equal((await itemFlow.attempt({ what: "scan", difficulty: "hard", kind: "wayfinding" }, ...faces(20, 2))).card.rows.at(-1)?.value, "Your torch slips into the black water.");
  const wornChalk = await itemFlow.attempt({ what: "spot", difficulty: "hard", kind: "wayfinding" }, ...faces(20, 2));
  assert.equal(wornChalk.card.rows.at(-1)?.value, "A stick of chalk is worn to nothing.");
  assert.deepEqual(wornChalk.told.data.costApplied, { item: "item-2", count: 1 });
  const fallPanic = await itemFlow.attempt({ what: "exit", difficulty: "hard", kind: "wayfinding" }, ...faces(20, 2));
  assert.equal(fallPanic.card.rows.at(-1)?.value, "A hard slip rattles everyone nearby.");
  assert.deepEqual(fallPanic.told.data.costApplied, { value: "panic", by: 2 });

  // Staged forward costs advance once per stage and stop at max; missing-only item cost emits neither cost nor costApplied.
  const staged = await checkHarness({
    "official.sheet": { values: [{ id: "chill", name: "Chill", stages: ["dry", "damp", "frozen"], start: 0, forward: true, rule: "Cold." }] },
    "official.items": { start: [] },
    "official.checks": {
      costs: [
        { id: "c1", kind: "stamina", text: "Hem soaked.", value: "chill", to: "damp" },
        { id: "c2", kind: "stamina", text: "Bones frozen.", value: "chill", to: "frozen" },
        { id: "c3", kind: "wayfinding", text: "Chalk lost.", item: "chalk" },
      ],
    },
  });
  assert.deepEqual((await staged.attempt({ what: "wade", difficulty: "normal", kind: "stamina" }, ...faces(20, 2))).told.data.costApplied, { value: "chill", to: "damp" });
  assert.equal((await staged.attempt({ what: "wade2", difficulty: "normal", kind: "stamina" }, ...faces(20, 2))).card.rows.at(-1)?.value, "Bones frozen.");
  assert.equal((await staged.attempt({ what: "wade3", difficulty: "normal", kind: "stamina" }, ...faces(20, 2))).card.rows.some((r) => r.name === "Cost"), false);
  const missingItem = await staged.attempt({ what: "trace", difficulty: "normal", kind: "wayfinding" }, ...faces(20, 2));
  assert.equal("cost" in missingItem.told.data || "costApplied" in missingItem.told.data, false);

  // Full clock raises matching checks (capping at 19), tells narrator once, reverts on undo, and supports runtime kernel@1/change add.
  const hard = await checkHarness({
    "official.sheet": {
      values: [
        { id: "exposure", name: "Cold and wet", start: 3, min: 0, max: 4, forward: true, rule: "Cold." },
        { id: "panic", name: "Panic", start: 0, min: 0, max: 2, forward: true, rule: "Panic." },
        { id: "tide", name: "Tide", stages: ["low", "flood"], start: 1, rule: "Tide." },
      ],
    },
    "official.plot": { points: clockPoints },
    "official.checks": {
      ...checkSettings,
      harder: [{ id: "cold", if: { exposure: { min: 4 } }, kinds: ["stamina", "mechanics"], reason: "Cold and wet" }],
    },
  });
  assert.equal((await hard.attempt({ what: "climb", difficulty: "normal", kind: "stamina" }, ...faces(20, 11))).card.rows.at(-1)?.value, "Success");
  const filled = await hard.attempt({ what: "brace", difficulty: "normal", kind: "stamina" }, ...faces(20, 2));
  assert.match(filled.narrations[1]!, /Harder checks \(Cold and wet\): stamina, mechanics\./);
  const harderRoll = await hard.attempt({ what: "pry", difficulty: "normal", kind: "mechanics" }, ...faces(20, 11));
  assert.equal(harderRoll.card.rows[1]?.value, "needs 15");
  assert.doesNotMatch(harderRoll.narrations[0]!, /Harder checks \(Cold and wet\)/);
  assert.equal((await hard.attempt({ what: "map", difficulty: "normal", kind: "wayfinding" }, ...faces(20, 11))).card.rows.at(-1)?.value, "Success");
  assert.equal((await hard.attempt({ what: "steel", difficulty: "hard", kind: "stamina" }, ...faces(20, 19))).card.rows[1]?.value, "needs 19");
  for (let i = 0; i < 4; i++) assert.ok((await hard.game.call("kernel@1/undo", null)).ok);
  assert.equal((await hard.attempt({ what: "pry", difficulty: "normal", kind: "mechanics" }, ...faces(20, 11))).card.rows.at(-1)?.value, "Success");
  assert.ok((await hard.game.call("kernel@1/change", { add: { "official.checks": { harder: [{ id: "flooded", if: { tide: ["flood"] }, reason: "Floodwater", steps: 2 }] } } })).ok);
  assert.equal((await hard.attempt({ what: "quay", difficulty: "easy" }, ...faces(20, 11))).card.rows[1]?.value, "needs 15");

  // Hidden values/stages/.level never drive public harder rules or costs; insufficient item stock skipped; 81-char kind.about falls back to id; plugin off degrades cleanly.
  const sec = await checkHarness({
    "official.sheet": {
      values: [
        { id: "secret_num", name: "Secret", start: 9, min: 0, max: 10, hidden: true, rule: "Hidden." },
        { id: "secret_stage", name: "Secret Stage", stages: ["calm", "alert"], start: 1, hidden: true, rule: "Hidden." },
        { id: "spy", name: "Spy", person: true, start: -80, min: -100, max: 100, hidden: true, rule: "Hidden." },
        { id: "panic", name: "Panic", start: 0, min: 0, max: 3, rule: "Visible." },
      ],
    },
    "official.items": { start: [{ id: "chalk", name: "Chalk", count: 1 }] },
    "official.checks": {
      kinds: [{ id: "stealth", about: "A".repeat(81) }],
      harder: [
        { id: "h-num", if: { secret_num: { min: 9 } }, reason: "Hidden number" },
        { id: "h-stage", if: { secret_stage: ["alert"] }, reason: "Hidden stage" },
        { id: "h-level", if: { "spy.level": ["Hostile"] }, reason: "Hidden level" },
      ],
      costs: [
        { id: "c-hidden", kind: "stealth", text: "Secret price.", value: "secret_num", by: -1 },
        { id: "c-chalk", kind: "stealth", text: "Two chalks lost.", item: "chalk", count: 2 },
        { id: "c-visible", text: "Visible panic.", value: "panic", by: 1 },
      ],
    },
  });
  assert.equal((await sec.attempt({ what: "slip", difficulty: "normal", kind: "stealth" }, ...faces(20, 11))).card.rows.length, 2);
  const failSec = await sec.attempt({ what: "slip", difficulty: "normal", kind: "stealth" }, ...faces(20, 2));
  assert.equal(failSec.card.rows.at(-1)?.value, "Visible panic.");
  assert.deepEqual(failSec.told.data.costApplied, { value: "panic", by: 1 });
  assert.doesNotMatch(failSec.narrations[1]!, /Secret:/);
  const held = await sec.game.call("items@1/list", null);
  assert.ok(held.ok && (held.value as { count: number }[])[0]!.count === 1);
  const secCheckViews = (await sec.viewsOf()).filter((v) => v.plugin === "official.checks");
  assert.equal(secCheckViews.some((v) => v.block.type === "choices" || v.block.type === "form"), false);
  assert.ok(secCheckViews.some((v) => v.block.type === "card" && v.block.title === "Check rules"));
  const goneStart = await sec.game.call("check@1/start", { what: "stealth", difficulty: "normal" });
  assert.equal(!goneStart.ok && goneStart.error.code, "not_found");

  // Listener callback reversing primary cost back to original must not also charge fallback; genuinely capped value still falls back.
  const rev = await checkHarness({
    "official.sheet": {
      manualCorrection: true,
      values: [
        { id: "alarm", name: "Alarm", start: 2, min: 0, max: 3, rule: "Alarm." },
        { id: "panic", name: "Panic", start: 0, min: 0, max: 3, rule: "Panic." },
      ],
    },
    "official.plot": { points: [{ id: "alarm-reset", hidden: true, if: { alarm: { min: 3 } }, rewards: [{ value: "alarm", by: -1 }] }] },
    "official.checks": {
      costs: [
        { id: "primary", kind: "stealth", text: "Alarm rings.", value: "alarm", by: 1 },
        { id: "fallback", text: "Panic rises.", value: "panic", by: 1 },
      ],
    },
  }, { spy: true });
  const reversed = await rev.attempt({ what: "sneak", difficulty: "normal", kind: "stealth" }, ...faces(20, 2));
  assert.equal(reversed.card.rows.at(-1)?.value, "Alarm rings.");
  assert.deepEqual(reversed.told.data.costApplied, { value: "alarm", by: 1 });
  assert.deepEqual(await rev.read(), { alarm: 2, panic: 0 });
  assert.ok((await rev.game.call("sheet@1/set", { id: "alarm", value: 3 })).ok);
  const cappedAlarm = await rev.attempt({ what: "sneak again", difficulty: "normal", kind: "stealth" }, ...faces(20, 2));
  assert.equal(cappedAlarm.card.rows.at(-1)?.value, "Panic rises.");
  assert.deepEqual(cappedAlarm.told.data.costApplied, { value: "panic", by: 1 });
  assert.deepEqual(await rev.read(), { alarm: 3, panic: 1 });

  assert.ok((await game.call("kernel@1/change", { off: ["official.checks"] })).ok);
  assert.ok((await game.call("main@1/respond", { text: "Walk on" })).ok);
  assert.ok((await viewsOf()).length >= 0);
});

test("point-buy attributes, modifiers@1 across all 3 check systems, affinity penalties, and >100 stage fallback", async () => {
  const dndAttrs = ["might", "agility", "endurance", "wits", "insight", "presence"].map((id) =>
    attributeSchema.parse({ id, name: id[0]!.toUpperCase() + id.slice(1), base: 8, min: 8, max: 15, formula: "score" }),
  );
  const dndBuy = pointBuySchema.parse({ budget: 27, costs: [0, 1, 2, 3, 4, 5, 7, 9] });
  assert.equal(checkPointBuySetup(dndAttrs, dndBuy), null);
  assert.match(checkPointBuySetup([dndAttrs[0]!, dndAttrs[0]!], dndBuy)!, /same id/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [1, 2, 3, 4, 5, 6, 7, 8], exact: true })!, /start at 0/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 2, 1, 3, 4, 5, 7, 9], exact: true })!, /cannot decrease/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 1, 2], exact: true })!, /does not cover/);
  assert.match(checkPointBuySetup(dndAttrs.slice(0, 2), { budget: 25, costs: dndBuy.costs, exact: true })!, /cannot be reached/);

  // O(N) wide-range linear reachability and min < base trade-off.
  const wide = [
    attributeSchema.parse({ id: "a", name: "A", min: 0, base: 100, max: 100_000, formula: "value" }),
    attributeSchema.parse({ id: "b", name: "B", min: 0, base: 100, max: 100_000, formula: "value" }),
  ];
  const t0 = performance.now();
  assert.equal(checkPointBuySetup(wide, { budget: 500, exact: true }), null);
  assert.ok(performance.now() - t0 < 5);
  const tradeOff = [
    attributeSchema.parse({ id: "a", name: "A", min: 5, base: 10, max: 14, formula: "value" }),
    attributeSchema.parse({ id: "b", name: "B", min: 5, base: 10, max: 12, formula: "value" }),
  ];
  assert.equal(checkPointBuySetup(tradeOff, { budget: 6, exact: true }), null);
  assert.match(checkPointBuySetup(tradeOff, { budget: 7, exact: true })!, /cannot be reached/);

  const valid = { might: 15, agility: 14, endurance: 13, wits: 12, insight: 10, presence: 8 };
  assert.equal(totalSpent(dndAttrs, valid, dndBuy), 27);
  assert.deepEqual(validateAllocation(dndAttrs, valid, dndBuy), valid);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, presence: 9 }, dndBuy), /above budget/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 14 }, dndBuy), /must spend all 27/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 16 }, dndBuy), /between 8 and 15/);
  assert.equal(attributeMod(dndAttrs[0]!, 15), 2);
  assert.deepEqual(attributeModifier(dndAttrs, valid, "might", "d20"), [{ reason: "Might (+2)", bonus: 2 }]);
  const skill = [attributeSchema.parse({ id: "wayfinding", name: "Wayfinding", base: 50, min: 10, max: 90, formula: "value", kinds: ["search"] })];
  assert.deepEqual(attributeModifier(skill, { wayfinding: 65 }, "search", "percentile"), [{ reason: "Wayfinding 65", rating: 65 }]);

  // Live point-buy form, adjust/allocate validation, undo/branch/restore, and plot integration.
  const pb = await createPluginHarness(
    {
      "official.character": {
        questions: [{ id: "bg", title: "Origin", options: [{ id: "guard", name: "Guard" }] }],
        attributes: [
          { id: "might", name: "Might", about: "Lifting, forcing doors", base: 8, min: 8, max: 15, formula: "score" },
          { id: "wits", name: "Wits", about: "Reading clues", base: 8, min: 8, max: 15, formula: "score" },
        ],
        pointBuy: { budget: 10, costs: [0, 1, 2, 3, 4, 5, 7, 9] },
      },
      "official.plot": { points: [{ id: "mighty", if: { might: { min: 15 } }, tell: "Everyone sees your broad shoulders." }] },
    },
    { first: "official.character", plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.plot", "official.checks"] },
  );
  assert.ok((await pb.game.call("character@1/choose", { option: "guard" })).ok);
  assert.ok((await pb.game.call("main@1/respond", { text: "Skip" })).ok);
  assert.equal(pb.asked.length, 0);
  assert.equal((await pb.game.call("character@1/allocate", { scores: { might: 15, wits: 15 } })).ok, false);
  for (let i = 0; i < 7; i++) assert.ok((await pb.game.call("character@1/adjust", { id: "might", by: 1 })).ok);
  assert.ok((await pb.game.call("character@1/adjust", { id: "wits", by: 1 })).ok);
  assert.equal((await pb.game.call("character@1/adjust", { id: "wits", by: 1 })).ok, false);

  const form = (await pb.viewsOf()).map((v) => v.block).find((b) => b.type === "form");
  assert.ok(form?.type === "form" && form.call === "character@1/allocate" && form.nest === "scores");
  const beforeFinish = pb.game.steps().at(-1)!.seq;
  assert.ok((await pb.game.call(form.call, { [form.nest]: Object.fromEntries(form.fields.map((f) => [f.name, f.value])) })).ok);
  assert.ok((await pb.game.call("kernel@1/undo", null)).ok);
  assert.ok((await pb.game.call("character@1/allocate", { scores: { might: 13, wits: 13 } })).ok);
  assert.ok((await pb.game.call("main@1/respond", { text: "I am Rowan." })).ok);
  const attrsRes = await pb.game.call("character@1/attributes", null);
  assert.ok(attrsRes.ok && (attrsRes.value as { value: number }[])[0]!.value === 13);
  assert.deepEqual(await (await pb.roundTrip("pb-copy")).call("character@1/attributes", null), attrsRes);

  // Branch back to might=15 -> triggers plot `mighty`.
  assert.ok((await pb.game.call("kernel@1/goto", { step: beforeFinish })).ok);
  assert.ok((await pb.game.call("character@1/allocate", { scores: { might: 15, wits: 9 } })).ok);
  const t = await pb.turn("I am Rowan.");
  assert.match(t.narrator, /Everyone sees your broad shoulders\./);

  // Modifiers@1 across d20, percentile, and pool systems.
  const rollMod = async (system: Json, attributes: Json, attemptInput: Json, ...randoms: number[]) => {
    const h = await createPluginHarness(
      { "official.character": { attributes, pointBuy: { budget: 0 } }, "official.checks": { system } },
      { first: "official.character", plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.checks"], randoms },
    );
    assert.ok((await h.game.call("main@1/respond", { text: "Rowan" })).ok);
    const res = await h.turn("I try", "You try.", { name: "check@1/attempt", input: attemptInput });
    const card = h.game.render(res.added[0]!.shows.find((s) => s.block.type === "card")!);
    assert.equal(card.type, "card");
    return card;
  };
  const modD20 = await rollMod({ kind: "d20", targets: { easy: 10, normal: 15, hard: 20 } }, [{ id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }], { what: "lift", difficulty: "normal", kind: "might" }, ...faces(20, 13));
  assert.deepEqual(modD20.rows[1], { name: "Modifier", value: "Might (+2)" });
  assert.equal(modD20.rows[2]?.value, "Success");
  const modPct = await rollMod({ kind: "percentile", base: 50 }, [{ id: "wayfinding", name: "Wayfinding", base: 70, min: 10, max: 90, formula: "value", kinds: ["search"] }], { what: "trail", difficulty: "normal", kind: "search" }, ...faces(100, 65));
  assert.equal(modPct.rows[0]?.value, "70 or under");
  const modPool = await rollMod({ kind: "pool", dice: 3, sides: 10, success: 8, targets: { easy: 1, normal: 2, hard: 3, extreme: 4 } }, [{ id: "stamina", name: "Stamina", base: 5, min: 1, max: 6, formula: "value" }], { what: "swim", difficulty: "extreme", kind: "stamina" }, ...faces(10, 8, 9, 10, 8, 2));
  assert.equal(modPool.rows.at(-1)?.value, "Success");

  // Low sheet affinity makes checks harder via modifiers@1, keeps hidden affinity secret, and reverts on undo.
  const aff = await checkHarness({
    "official.sheet": {
      manualCorrection: true,
      values: [
        { id: "graham", name: "Graham Pike", start: -30, min: -100, max: 100, person: true, rule: "Trust." },
        { id: "mara", name: "Mara", start: -80, min: -100, max: 100, person: true, rule: "Trust." },
        { id: "friend", name: "Su Yao", start: 40, min: -100, max: 100, person: true, rule: "Trust." },
        { id: "spy", name: "Hidden Spy", start: -90, min: -100, max: 100, person: true, hidden: true, rule: "Secret." },
      ],
    },
  });
  assert.equal((await aff.attempt({ what: "ask key", difficulty: "normal", person: "Graham Pike" }, ...faces(20, 11))).card.rows[1]?.name, "Harder: Graham Pike (Cold)");
  assert.equal((await aff.attempt({ what: "convince Mara to step aside", difficulty: "easy" }, ...faces(20, 14))).card.rows[1]?.value, "needs 15");
  assert.equal((await aff.attempt({ what: "ask", difficulty: "normal", person: "Su Yao" }, ...faces(20, 11))).card.rows.length, 2);
  assert.equal((await aff.attempt({ what: "question", difficulty: "normal", person: "Hidden Spy" }, ...faces(20, 11))).card.rows.length, 2);
  assert.ok((await aff.game.call("sheet@1/set", { id: "graham", value: 0 })).ok);
  assert.equal((await aff.attempt({ what: "ask again", difficulty: "normal", person: "Graham Pike" }, ...faces(20, 11))).card.rows.length, 2);

  // 40-attribute cap + static form title + >100 sheet stages fallback to text input.
  const makeAttrs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `Attr ${i}`, base: 1, min: 1, max: 5, formula: "value" as const, about: "", kinds: [] }));
  assert.match(checkPointBuySetup(makeAttrs(41), { budget: 10, exact: true }) ?? "", /at most 40/);
  const k = createKernel({ plugins: [storageMemory(), modelDemo(), ...official.plugins], texts: official.texts });
  await assert.rejects(k.create({ id: "t41", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"], settings: { "official.character": { attributes: makeAttrs(41), pointBuy: { budget: 10 } } } }), /at most 40/);
  await assert.rejects(k.create({ id: "q101", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"], settings: { "official.character": { questions: [{ id: "q", title: "Q", options: Array.from({ length: 101 }, (_, i) => ({ id: `o${i}`, name: `O${i}` })) }] } } }), { code: "invalid_input" });
  const g40 = await k.create({ id: "ok40", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"], settings: { "official.character": { attributes: makeAttrs(40), pointBuy: { budget: 10 } } } });
  await g40.resume();
  const pbForm = (await g40.views()).find((v) => v.block.type === "form")!;
  assert.equal(g40.render(pbForm, "en").type === "form" && (g40.render(pbForm, "en") as { title?: string }).title, "Attributes");
  assert.equal(g40.render(pbForm, "zh").type === "form" && (g40.render(pbForm, "zh") as { title?: string }).title, "\u5206\u914d\u5c5e\u6027");

  const gSheet = await k.create({
    id: "big-stages", main: "official.narrator", plugins: ["official.narrator", "official.sheet"],
    settings: {
      "official.sheet": {
        manualCorrection: true,
        values: [
          { id: "s100", name: "Hundred", start: 0, stages: Array.from({ length: 100 }, (_, i) => `Stage ${i}`), world: true, rule: "Moves." },
          { id: "s101", name: "HundredOne", start: 0, stages: Array.from({ length: 101 }, (_, i) => `Stage ${i}`), world: true, rule: "Moves." },
        ],
      },
    },
  });
  await gSheet.resume();
  const sForms = (await gSheet.views()).filter((v) => v.block.type === "form").map((v) => gSheet.render(v, "en"));
  assert.equal(sForms.find((f) => f.type === "form" && f.input.id === "s100")?.type === "form" && (sForms.find((f) => f.type === "form" && f.input.id === "s100") as { fields: { kind: string }[] }).fields[0]?.kind, "select");
  assert.equal(sForms.find((f) => f.type === "form" && f.input.id === "s101")?.type === "form" && (sForms.find((f) => f.type === "form" && f.input.id === "s101") as { fields: { kind: string }[] }).fields[0]?.kind, "text");
  assert.ok((await gSheet.call("sheet@1/set", { id: "s101", value: "Stage 100" })).ok);
  const restoredSheet = await k.restore("big-old", await k.save("big-stages"));
  assert.ok((await restoredSheet.views()).some((v) => v.block.type === "form" && v.block.fields[0]?.kind === "text" && v.block.fields[0].value === "Stage 100"));
});

test("check@1/roll is stateless read-only, check@1/start is gone, and read-only checks panel shows log (capped at 12), penalties, and rules", async () => {
  const requests: Request[] = [];
  const make = (rolls: number[], settings: Record<string, Record<string, Json>> = {}, plugins = ["official.narrator", "official.sheet", "official.checks"]) => {
    let idx = 0;
    const kernel = createKernel({
      plugins: [storageMemory(), modelDemo((r) => requests.push(r)), ...official.plugins],
      texts: official.texts,
      random: () => rolls[Math.min(idx++, rolls.length - 1)]!,
    });
    return { kernel, create: () => kernel.create({ id: "g1", language: "en", main: "official.narrator", plugins, settings: { "official.narrator": { world: "Stone dock." }, ...settings } }) };
  };

  // Quiet before checks when unconfigured; invalid dice refused; check@1/roll is stateless (0 steps, 0 narrator facts, never pollutes undo).
  const { create } = make([0.0, 0.99, 0.5]);
  const g = await create();
  assert.equal((await g.views()).some((v) => v.plugin === "official.checks"), false);
  assert.equal((await g.call("check@1/roll", { dice: "999d20" })).ok, false);
  const stepsBeforeRoll = g.steps().length;
  const r1 = await g.call("check@1/roll", { dice: "2d20kh1+3", label: "Climb check" });
  assert.ok(r1.ok && (r1.value as { total: number }).total === 23);
  assert.equal(g.steps().length, stepsBeforeRoll);
  assert.equal((await g.views()).some((v) => v.plugin === "official.checks"), false);
  await g.call("main@1/respond", { text: "I pull onto the wall." });
  assert.equal(requests.findLast((r) => r.purpose === "narrate")!.messages.at(-1)!.text.includes("Climb check"), false);

  // Read-only panel displays active penalties, rules, and localized check@1/attempt log (en/zh/ja), capped to latest 12 rows.
  const c = await checkHarness({
    "official.checks": {
      system: { kind: "percentile", base: 50, partial: 10 },
      kinds: [{ id: "stealth", label: "Stealth", about: "Slip past" }],
      harder: [{ id: "alarmed", if: { alert: { min: 1 } }, kinds: ["stealth"], reason: "Guards alerted" }],
      costs: [{ id: "alarm", kind: "stealth", value: "alert", by: 1, text: "Alert +1." }],
    },
    "official.sheet": { values: [{ id: "alert", name: "Alert", start: 0, min: 0, max: 3, forward: true, rule: "Alert." }] },
  });
  const initViews = (await c.viewsOf()).filter((v) => v.plugin === "official.checks");
  assert.deepEqual(initViews.map((v) => v.block.type), ["card"]);
  assert.equal((initViews[0]!.block as { title: string }).title, "Check rules");
  await c.attempt({ what: "Slip past gate", kind: "stealth", difficulty: "normal" }, 0.9);
  const afterViews = (await c.viewsOf()).filter((v) => v.plugin === "official.checks");
  assert.deepEqual(afterViews.map((v) => (v.block.type === "card" ? v.block.title : v.block.type)), ["Check log (1)", "Active penalties", "Check rules"]);
  const zhLog = (await c.viewsOf(c.game, "zh", "panel")).find((v) => v.plugin === "official.checks")!;
  assert.match((zhLog.block as { rows: { value: string }[] }).rows[0]!.value, /91.*\u5931\u8d25/);
  const jaLog = (await c.viewsOf(c.game, "ja", "panel")).find((v) => v.plugin === "official.checks")!;
  assert.match((jaLog.block as { rows: { value: string }[] }).rows[0]!.value, /91.*\u5931\u6557/);
  const restored = await c.roundTrip("g2");
  assert.ok((await restored.call("kernel@1/undo", null)).ok);
  assert.equal(((await c.viewsOf(restored, "en", "status")).find((v) => v.plugin === "official.sheet")!.block as { rows: { value: string }[] }).rows[0]!.value, "0/3");

  // Log caps visible rows to latest 12 via check@1/attempt; plugin-off refuses check@1/roll cleanly.
  const cap = await checkHarness({});
  for (let i = 1; i <= 15; i++) await cap.attempt({ what: `Try ${i}`, difficulty: "normal" }, 0.5);
  const capCard = (await cap.viewsOf()).find((v) => v.plugin === "official.checks")?.block;
  assert.ok(capCard?.type === "card" && capCard.title === "Check log (15)" && capCard.rows.length === 12 && capCard.rows[0]!.name === "Try 15" && capCard.rows[11]!.name === "Try 4");

  // 101 active penalties chunk cleanly across 2 cards (100 + 1) without blowing card row cap.
  const manyPen = await checkHarness({
    "official.sheet": { values: [{ id: "flag", name: "Flag", start: 1, min: 0, max: 1, rule: "F." }] },
    "official.checks": { harder: Array.from({ length: 101 }, (_, i) => ({ id: `h${i}`, if: { flag: { min: 1 } }, reason: `Penalty ${i + 1}` })) },
  });
  const penCards = (await manyPen.viewsOf()).filter((v) => v.plugin === "official.checks" && v.block.type === "card" && v.block.title === "Active penalties");
  assert.deepEqual(penCards.map((v) => (v.block.type === "card" ? v.block.rows.length : 0)), [100, 1]);

  const off = await make([0.5], {}, ["official.narrator"]).create();
  assert.equal((await off.call("check@1/roll", { dice: "1d20" })).ok, false);
  assert.ok((await off.call("main@1/respond", { text: "Walk along the pier" })).ok);
});
