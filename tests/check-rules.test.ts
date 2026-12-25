import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Game, type Json } from "#kernel";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";
import { DEFAULT_SYSTEM, parseDice, resolveCheck, stepDifficulty, systemSchema } from "../plugins/checks/rules.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
type Call = { name: string; input: Json };

/** Converts desired 1-based die faces (given die sides) into deterministic random() outputs. */
const faces = (sides: number, ...rolls: number[]) => rolls.map((r) => (r - 0.5) / sides);
const rng = (sides: number, ...rolls: number[]) => {
  const queue = faces(sides, ...rolls);
  return () => queue.shift() ?? 0.5;
};

async function setup(
  settings: Record<string, Record<string, Json>>,
  options: { db?: string; plugins?: string[]; onStore?: (close: () => void) => void } = {},
) {
  const queue: number[] = [];
  const asked: { purpose: string; last: string }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const makeKernel = () => {
    const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        const last = messages.at(-1)!.text;
        asked.push({ purpose, last });
        if (purpose === "judge") return { model: "test", text: "none", toolCalls: next.calls.splice(0), usage: { input: 0, cached: 0, output: 0 } };
        return { model: "test", text: next.story, toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    const sq = storageSqlite(options.db ?? ":memory:");
    options.onStore?.(() => sq.close());
    return createKernel({
      plugins: [sq, scripted, ...gamePlugins],
      texts: officialTexts,
      random: () => queue.shift() ?? 0.5,
    });
  };
  const kernel = makeKernel();
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.items", "official.checks"];
  const defaults: Record<string, Record<string, Json>> = {
    "official.sheet": { values: [] },
    "official.plot": { points: [] },
  };
  const all = Object.fromEntries(Object.entries({ ...defaults, ...settings }).filter(([id]) => plugins.includes(id)));
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", settings: all });
  await game.resume();
  const attempt = async (input: Json, ...randoms: number[]) => {
    queue.push(...randoms);
    asked.length = 0;
    next = { story: "You try.", calls: [{ name: "check@1/attempt", input }] };
    const before = game.steps().length;
    const result = await game.call("main@1/respond", { text: "I try" });
    assert.ok(result.ok, JSON.stringify(result));
    const added = game.steps().slice(before);
    const cardShow = added[0]!.shows.find((shown) => shown.block.type === "card")!;
    const card = game.render(cardShow);
    assert.ok(card.type === "card");
    const narrations = asked.filter((r) => r.purpose === "narrate").map((r) => r.last);
    return { added, card, cardShow, narrations, told: added[1]!.call.input };
  };
  const views = async (target: Game = game) => (await target.views()).map((shown) => target.render(shown));
  return { kernel, makeKernel, game, attempt, views };
}

test("parseDice accepts valid notation and rejects invalid or oversized dice", () => {
  assert.deepEqual(parseDice("1d20"), { count: 1, sides: 20, bonus: 0 });
  assert.deepEqual(parseDice("2d20kh1+3"), { count: 2, sides: 20, keep: { mode: "kh", count: 1 }, bonus: 3 });
  assert.deepEqual(parseDice("4d6kl2-1"), { count: 4, sides: 6, keep: { mode: "kl", count: 2 }, bonus: -1 });
  for (const bad of ["", "d20", "0d6", "101d6", "1d1", "1d1001", "2d6kh3", "2d6kh0", "2d6+1001", "1d20abc"]) {
    assert.equal(parseDice(bad), null, bad);
  }
});

test("resolveCheck supports d20, percentile, and pool mechanics with rating hook", () => {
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
  assert.equal(resolveCheck(keepHigh, "normal", "normal", "none", rng(20, 4, 17)).diceText, "17");
  assert.equal(resolveCheck(keepHigh, "normal", "normal", "none", rng(20, 4, 17), 2).diceText, "19 (17+2)");
  const keepTwo = systemSchema.parse({ kind: "d20", dice: "4d6kh2+1", targets: { easy: 6, normal: 9, hard: 12 } });
  assert.equal(resolveCheck(keepTwo, "normal", "normal", "none", rng(6, 1, 5, 2, 6)).diceText, "12 (6+5+1)");

  const pct = systemSchema.parse({ kind: "percentile", base: 60, partial: 10, critical: { success: 5, failure: 96 } });
  assert.equal(resolveCheck(pct, "normal", "normal", "advantage", rng(100, 80, 40)).edgeHint, "lower");
  assert.equal(resolveCheck(pct, "normal", "hard", "none", rng(100, 40)).outcome, "cost");

  const pool = systemSchema.parse({ kind: "pool", dice: 3, sides: 10, success: 8, partial: 1, critical: { success: 3, failure: 2 } });
  assert.equal(resolveCheck(pool, "normal", "normal", "advantage", rng(10, 2, 8, 9, 10)).outcome, "critical-success");
  assert.equal(resolveCheck(pool, "easy", "easy", "none", rng(10, 1, 1, 4)).outcome, "critical-failure");
});

test("d20 and 2d6 systems support custom targets, partial success, explicit edge, criticals, and C1 failure costs", async () => {
  const d20 = await setup({
    "official.sheet": { values: [{ id: "panic", name: "Panic", start: 0, min: 0, max: 4, forward: true, rule: "Panic." }] },
    "official.items": { start: [{ name: "Phone" }] },
    "official.checks": {
      system: {
        kind: "d20",
        targets: { easy: 10, normal: 15, hard: 20, extreme: 22 },
        edge: true,
        critical: { success: 20, failure: 1 },
      },
      costs: [
        { id: "fallback", text: "Panic spreads.", value: "panic" },
        { id: "crit-phone", outcome: "critical-failure", text: "Your phone drowns.", item: "item-1" },
      ],
    },
  });

  // Natural 20 succeeds critically even against extreme DC 22, paying no cost.
  const critOk = await d20.attempt({ what: "leap the gap", difficulty: "extreme" }, ...faces(20, 20));
  assert.deepEqual(critOk.card.rows, [
    { name: "Extreme", value: "needs 22" },
    { name: "Rolled 20", value: "Critical success" },
  ]);
  assert.deepEqual(critOk.told, { data: { reason: "check", tried: "leap the gap", outcome: "critical-success" } });

  // No partial success on this custom d20: 14 vs 15 is plain failure, paying generic fallback (not critical-failure cost).
  const miss = await d20.attempt({ what: "pick the lock", difficulty: "normal" }, ...faces(20, 14));
  assert.deepEqual(miss.card.rows, [
    { name: "Normal", value: "needs 15" },
    { name: "Rolled 14", value: "Failure" },
    { name: "Cost", value: "Panic spreads." },
  ]);

  // Explicit edge: advantage rolls twice (4 / 17 -> 17 succeeds).
  const adv = await d20.attempt({ what: "steady the rope", difficulty: "normal", edge: "advantage" }, ...faces(20, 4, 17));
  assert.deepEqual(adv.card.rows, [
    { name: "Normal", value: "needs 15" },
    { name: "Advantage", value: "the higher die counts" },
    { name: "Rolled 4 / 17", value: "Success" },
  ]);

  // Explicit disadvantage + helps cancel cleanly (single die rolled).
  const cancel = await d20.attempt({ what: "climb", difficulty: "normal", helps: "Rope", edge: "disadvantage" }, ...faces(20, 16));
  assert.deepEqual(cancel.card.rows, [
    { name: "Normal", value: "needs 15" },
    { name: "Helps: Rope", value: "" },
    { name: "Disadvantage", value: "" },
    { name: "Rolled 16", value: "Success" },
  ]);

  // Disadvantage with natural 1 triggers critical-failure cost.
  const critFail = await d20.attempt({ what: "reach the ledge", difficulty: "easy", edge: "disadvantage" }, ...faces(20, 18, 1));
  assert.deepEqual(critFail.card.rows, [
    { name: "Easy", value: "needs 10" },
    { name: "Disadvantage", value: "the lower die counts" },
    { name: "Rolled 18 / 1", value: "Critical failure" },
    { name: "Cost", value: "Your phone drowns." },
  ]);
  assert.match(critFail.narrations[1]!, /"outcome":"critical-failure","cost":"Your phone drowns\."/);

  // 2d6+1 PbtA-style: partial within 3; critical checks natural sum (without +1 bonus); edge: false ignores advantage.
  const pbta = await setup({
    "official.checks": {
      system: {
        kind: "d20",
        dice: "2d6+1",
        targets: { easy: 8, normal: 10, hard: 12, extreme: 14 },
        edge: false,
        partial: 3,
        critical: { success: 12, failure: 2 },
      },
    },
  });
  const notCrit = await pbta.attempt({ what: "barter", difficulty: "normal", edge: "advantage" }, ...faces(6, 5, 6));
  assert.deepEqual(notCrit.card.rows, [
    { name: "Normal", value: "needs 10" },
    { name: "Advantage", value: "" },
    { name: "Rolled 12 (5+6+1)", value: "Success" },
  ]);
  assert.equal((await pbta.attempt({ what: "barter", difficulty: "normal" }, ...faces(6, 6, 6))).card.rows.at(-1)?.value, "Critical success");
  assert.equal((await pbta.attempt({ what: "barter", difficulty: "normal" }, ...faces(6, 3, 3))).card.rows.at(-1)?.value, "Success at a cost");
});

test("percentile system rolls under scaled or fixed targets, flips advantage to lower, handles criticals and harder clocks", async () => {
  const { attempt, game } = await setup({
    "official.sheet": {
      values: [{ id: "exposure", name: "Cold", start: 4, min: 0, max: 4, forward: true, rule: "Cold." }],
    },
    "official.checks": {
      system: {
        kind: "percentile",
        dice: "1d100",
        base: 60,
        targets: { easy: { percent: 150 }, normal: {}, hard: { percent: 50 }, extreme: { percent: 20 } },
        edge: true,
        partial: 10,
        critical: { success: 5, failure: 96 },
      },
      harder: [{ id: "cold", if: { exposure: { min: 4 } }, kinds: ["mechanics"], reason: "Cold hands" }],
    },
  });

  // Normal target = 60; advantage keeps LOWER die (78 / 42 -> 42 <= 60 succeeds).
  const adv = await attempt({ what: "spot a clue", difficulty: "normal", helps: "Lens" }, ...faces(100, 78, 42));
  assert.deepEqual(adv.card.rows, [
    { name: "Normal", value: "60 or under" },
    { name: "Helps: Lens", value: "the lower die counts" },
    { name: "Rolled 78 / 42", value: "Success" },
  ]);

  // Disadvantage keeps HIGHER die (20 / 67 -> 67 vs 60, partial 10 -> Success at a cost).
  const dis = await attempt({ what: "listen at the door", difficulty: "normal", edge: "disadvantage" }, ...faces(100, 20, 67));
  assert.deepEqual(dis.card.rows, [
    { name: "Normal", value: "60 or under" },
    { name: "Disadvantage", value: "the higher die counts" },
    { name: "Rolled 20 / 67", value: "Success at a cost" },
  ]);

  // Full clock on mechanics steps normal (60) -> hard (30): rolling 45 fails.
  const harder = await attempt({ what: "wire the relay", difficulty: "normal", kind: "mechanics" }, ...faces(100, 45));
  assert.deepEqual(harder.card.rows, [
    { name: "Normal", value: "60 or under" },
    { name: "Harder: Cold hands", value: "30 or under" },
    { name: "Rolled 45", value: "Failure" },
  ]);

  // Natural 3 -> critical success; natural 98 -> critical failure; check zh-CN & ja labels.
  const critOk = await attempt({ what: "crack the safe", difficulty: "extreme" }, ...faces(100, 3));
  assert.equal(critOk.card.rows.at(-1)?.value, "Critical success");
  const critFail = await attempt({ what: "crack the safe", difficulty: "easy" }, ...faces(100, 98));
  assert.equal(critFail.card.rows.at(-1)?.value, "Critical failure");
  const zhCard = game.render(critFail.cardShow, "zh-CN");
  assert.ok(zhCard.type === "card");
  assert.deepEqual(zhCard.rows.map((r) => `${r.name} ${r.value}`), ["简单 不超过 90", "掷出 98 大失败"]);
  const jaCard = game.render(critOk.cardShow, "ja");
  assert.ok(jaCard.type === "card");
  assert.deepEqual(jaCard.rows.map((r) => `${r.name} ${r.value}`), ["極めて難しい 12 以下", "出目 3 大成功"]);
});

test("dice pool system counts successes, supports dice/reroll/off edge, partial success, criticals, and harder clocks", async () => {
  const pool = await setup({
    "official.sheet": {
      values: [{ id: "panic", name: "Panic", start: 4, min: 0, max: 4, forward: true, rule: "Panic." }],
    },
    "official.checks": {
      system: {
        kind: "pool",
        dice: 3,
        sides: 10,
        success: 8,
        targets: { easy: 1, normal: 2, hard: 3, extreme: 4 },
        edge: "dice",
        partial: 1,
        critical: { success: 3, failure: 2 },
      },
      harder: [{ id: "panic", if: { panic: { min: 4 } }, kinds: ["rapport"], reason: "Panic" }],
    },
  });

  // Advantage adds +1 die (4 dice: 2, 8, 9, 10 -> 3 successes -> Critical success).
  const adv = await pool.attempt({ what: "climb the rigging", difficulty: "normal", helps: "Gloves" }, ...faces(10, 2, 8, 9, 10));
  assert.deepEqual(adv.card.rows, [
    { name: "Normal", value: "needs 2 (8+)" },
    { name: "Helps: Gloves", value: "+1 die" },
    { name: "Rolled 2, 8, 9, 10 (3 successes)", value: "Critical success" },
  ]);

  // Disadvantage removes 1 die (2 dice: 8, 4 -> 1 success vs 2, partial 1 -> Success at a cost).
  const dis = await pool.attempt({ what: "sneak past", difficulty: "normal", edge: "disadvantage" }, ...faces(10, 8, 4));
  assert.deepEqual(dis.card.rows, [
    { name: "Normal", value: "needs 2 (8+)" },
    { name: "Disadvantage", value: "-1 die" },
    { name: "Rolled 8, 4 (1 success)", value: "Success at a cost" },
  ]);

  // Zero successes with >= 2 ones -> Critical failure (partial never triggers on 0 successes).
  const glitch = await pool.attempt({ what: "steady the skiff", difficulty: "easy" }, ...faces(10, 1, 1, 5));
  assert.deepEqual(glitch.card.rows, [
    { name: "Easy", value: "needs 1 (8+)" },
    { name: "Rolled 1, 1, 5 (0 successes)", value: "Critical failure" },
  ]);

  // Harder clock steps rapport normal (2) -> hard (3): 2 successes falls short by 1 -> Success at a cost.
  const harder = await pool.attempt({ what: "calm the crew", difficulty: "normal", kind: "rapport" }, ...faces(10, 8, 9, 4));
  assert.deepEqual(harder.card.rows, [
    { name: "Normal", value: "needs 2 (8+)" },
    { name: "Harder: Panic", value: "needs 3 (8+)" },
    { name: "Rolled 8, 9, 4 (2 successes)", value: "Success at a cost" },
  ]);

  // Pool reroll mode rolls the whole pool twice and keeps the better attempt on advantage.
  const reroll = await setup({
    "official.checks": {
      system: { kind: "pool", dice: 2, sides: 6, success: 5, targets: { easy: 1, normal: 2, hard: 2, extreme: 3 }, edge: "reroll" },
    },
  });
  const twice = await reroll.attempt({ what: "brace", difficulty: "normal", edge: "advantage" }, ...faces(6, 2, 3, 5, 6));
  assert.deepEqual(twice.card.rows, [
    { name: "Normal", value: "needs 2 (5+)" },
    { name: "Advantage", value: "the higher die counts" },
    { name: "Rolled 2, 3 / 5, 6 (2 successes)", value: "Success" },
  ]);
});

test("invalid check system settings are refused, and undo, second route, restart, restore, plugin off, and bilingual pack check work", async (t: TestContext) => {
  await assert.rejects(setup({ "official.checks": { system: { kind: "d20", dice: "bad" } } }), /invalid dice/);
  await assert.rejects(
    setup({ "official.checks": { system: { kind: "d20", targets: { easy: 15, normal: 10, hard: 20 } } } }),
    /targets must not get easier/,
  );
  await assert.rejects(
    setup({ "official.checks": { system: { kind: "percentile", targets: { easy: 30, normal: 50, hard: 20 } } } }),
    /targets must not get easier/,
  );
  await assert.rejects(setup({ "official.checks": { system: { kind: "pool", sides: 6, success: 7 } } }), /cannot exceed die sides/);

  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-rules-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const { kernel, makeKernel, game, attempt, views } = await setup(
    {
      "official.sheet": { values: [{ id: "panic", name: "Panic", start: 0, min: 0, max: 3, forward: true, rule: "Panic." }] },
      "official.items": { start: [{ name: "Torch" }] },
      "official.checks": {
        system: { kind: "percentile", targets: { easy: 75, normal: 50, hard: 25, extreme: 10 }, critical: { success: 5, failure: 96 } },
        costs: [
          { id: "crit-torch", outcome: "critical-failure", text: "Torch snuffed.", item: "item-1" },
          { id: "fallback", text: "Panic rises.", value: "panic" },
        ],
      },
    },
    { db, onStore: clean.add },
  );

  const before = game.steps().at(-1)!.seq;
  await attempt({ what: "search", difficulty: "normal" }, ...faces(100, 99));
  assert.doesNotMatch(JSON.stringify(await views()), /Torch/);

  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await views()), /Torch/);

  assert.ok((await game.call("kernel@1/goto", { step: before })).ok);
  await attempt({ what: "search", difficulty: "normal" }, ...faces(100, 70));
  const routeState = JSON.stringify(await views());
  assert.match(routeState, /Torch/);
  assert.match(routeState, /"1\/3"/);

  assert.equal(JSON.stringify(await views(await makeKernel().open("g"))), routeState);
  const restored = await makeKernel().restore("g-copy", await kernel.save("g"));
  assert.equal(JSON.stringify(await views(restored)), routeState);

  assert.ok((await game.call("kernel@1/change", { off: ["official.checks"] })).ok);
  assert.ok((await game.call("main@1/respond", { text: "I walk on" })).ok);

  const folder = join(dir, "pack");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "world.json"),
    JSON.stringify({
      title: { en: "Pool World", zh: "骰池世界" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.bookkeeper", "official.checks"],
      settings: {
        "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
        "official.checks": {
          system: { kind: "pool", dice: 4, sides: 10, success: 8, targets: { easy: 1, normal: 2, hard: 3, extreme: 4 }, critical: { success: 4, failure: 1 } },
        },
      },
    }),
  );
  await writeFile(join(folder, "en.md"), "A dark alley.");
  await writeFile(join(folder, "zh.md"), "一条漆黑的小巷。");
  const { problems } = await checkPack(findPacks({ packs: dir }), folder);
  assert.deepEqual(problems, []);
});
