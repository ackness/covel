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

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

const clockValues: Json = [
  { id: "exposure", name: "Cold and wet", start: 0, min: 0, max: 4, forward: true, rule: "Advances on failed physical checks." },
  { id: "panic", name: "Panic in the car", start: 0, min: 0, max: 3, forward: true, rule: "Advances when setbacks spread." },
];

const clockPoints: Json = [
  { id: "exposure-full", if: { exposure: { min: 4 } }, tell: "Your hands shake with cold and refuse to stay steady." },
  { id: "panic-full", if: { panic: { min: 3 } }, tell: "The car stops listening and forces the end door." },
];

const startItems: Json = [
  { name: "Pocket torch", about: "Narrow beam" },
  { name: "Track chalk", count: 2 },
];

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

async function setup(
  settings: Record<string, Record<string, Json>>,
  options: { db?: string; dice?: number[]; plugins?: string[]; onStore?: (close: () => void) => void } = {},
) {
  const dice = [...(options.dice ?? [])];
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
      random: () => (dice.shift() ?? 4) / 20 - 0.01,
    });
  };
  const kernel = makeKernel();
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.items", "official.checks"];
  const defaults: Record<string, Record<string, Json>> = {
    "official.sheet": { values: [] },
    "official.plot": { points: [] },
  };
  const all = Object.fromEntries(
    Object.entries({ ...defaults, ...settings }).filter(([id]) => plugins.includes(id)),
  );
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", settings: all });
  await game.resume();
  const attempt = async (input: Json, ...rolls: number[]) => {
    dice.push(...rolls);
    asked.length = 0;
    next = { story: "You try.", calls: [{ name: "check@1/attempt", input }] };
    const before = game.steps().length;
    const result = await game.call("main@1/respond", { text: "I try" });
    assert.ok(result.ok, JSON.stringify(result));
    const added = game.steps().slice(before);
    const rendered = added[0]!.shows.map((shown) => game.render(shown));
    const card = rendered.find((block) => block.type === "card");
    const narrations = asked.filter((r) => r.purpose === "narrate").map((r) => r.last);
    const judge = asked.find((r) => r.purpose === "judge")?.last ?? "";
    return { added, rendered, card, narrations, judge };
  };
  const views = async (target: Game = game) => (await target.views()).map((shown) => target.render(shown));
  return { kernel, makeKernel, game, attempt, views, asked };
}

test("failed check settles the most specific cost, advances clocks, triggers full-clock plot, and tells the narrator", async () => {
  const { game, attempt, views } = await setup({
    "official.sheet": { values: clockValues },
    "official.plot": { points: clockPoints },
    "official.items": { start: startItems },
    "official.checks": checkSettings,
  });

  // Hard stamina failure picks soaked-hard (kind + difficulty, +2) over soaked-fail (kind + outcome) and soaked (kind).
  const first = await attempt({ what: "shove the door", difficulty: "hard", kind: "stamina" }, 4);
  assert.ok(first.card?.type === "card");
  assert.deepEqual(first.card.rows, [
    { name: "Hard", value: "needs 15" },
    { name: "Rolled 4", value: "Failure" },
    { name: "Cost", value: "Freezing water floods your boots." },
  ]);
  assert.match(first.judge, /Check kinds for check@1\/attempt\.kind:\n- stamina: Enduring cold/);
  assert.match(first.narrations[1]!, /\[event\] .*"cost":"Freezing water floods your boots\."/);
  assert.match(first.narrations[1]!, /Cold and wet: 2\/4/);
  assert.doesNotMatch(first.narrations[1]!, /Hands shake/i);

  // Normal stamina failure picks soaked-fail (kind + outcome, +1) over soaked (kind).
  const second = await attempt({ what: "wade ahead", difficulty: "normal", kind: "stamina" }, 3);
  assert.ok(second.card?.type === "card");
  assert.equal(second.card.rows.at(-1)?.value, "Cold bites deep into your hands.");
  assert.match(second.narrations[1]!, /Cold and wet: 3\/4/);

  // Hard stamina failure (+2) clamps exposure at 4/4 and triggers plot point in the same step before aftermath.
  const third = await attempt({ what: "brace the gate", difficulty: "hard", kind: "stamina" }, 2);
  assert.ok(third.card?.type === "card");
  assert.equal(third.card.rows.at(-1)?.value, "Freezing water floods your boots.");
  assert.match(third.narrations[1]!, /Cold and wet: 4\/4/);
  assert.match(third.narrations[1]!, /Your hands shake with cold and refuse to stay steady\./);

  // Once exposure is full (4/4), all exposure costs are skipped; hard stamina falls through to hard-generic (+2 panic).
  const fourth = await attempt({ what: "lift the beam", difficulty: "hard", kind: "stamina" }, 2);
  assert.ok(fourth.card?.type === "card");
  assert.equal(fourth.card.rows.at(-1)?.value, "A hard slip rattles everyone nearby.");
  const status = (await views()).find((block) => block.type === "card" && block.title === "State");
  assert.ok(status?.type === "card");
  assert.deepEqual(status.rows, [
    { name: "Cold and wet", value: "4/4", share: 1 },
    { name: "Panic in the car", value: "2/3", share: 2 / 3 },
  ]);

  // Filling panic too leaves no payable cost; full clocks stay capped without crashing.
  await attempt({ what: "steady the crowd", difficulty: "normal" }, 2);
  const full = await attempt({ what: "steady the crowd", difficulty: "normal" }, 2);
  assert.ok(full.card?.type === "card");
  assert.equal(full.card.rows.some((row) => row.name === "Cost"), false);
  assert.equal(full.added[1]!.call.input && "cost" in (full.added[1]!.call.input as Record<string, unknown>), false);
  const finalStatus = (await views()).find((block) => block.type === "card" && block.title === "State");
  assert.ok(finalStatus?.type === "card");
  assert.deepEqual(finalStatus.rows.map((r) => r.value), ["4/4", "3/3"]);
  assert.ok(game.steps().length > 2);
});

test("item loss cost falls through when the item is already gone, and partial success skips default failure costs", async () => {
  const { attempt, views } = await setup({
    "official.sheet": { values: clockValues },
    "official.items": { start: startItems },
    "official.checks": checkSettings,
  });

  // Success pays no cost at all.
  const ok = await attempt({ what: "read the map", difficulty: "normal", kind: "wayfinding" }, 18);
  assert.ok(ok.card?.type === "card");
  assert.equal(ok.card.rows.some((row) => row.name === "Cost"), false);

  // Partial success ("cost") pays only a cost explicitly marked outcome: "cost", never default failure costs.
  const partial = await attempt({ what: "mark the turn", difficulty: "normal", kind: "wayfinding" }, 9);
  assert.ok(partial.card?.type === "card");
  assert.equal(partial.card.rows.at(-1)?.value, "You make it, grinding down a piece of chalk.");
  const staminaPartial = await attempt({ what: "step carefully", difficulty: "normal", kind: "stamina" }, 9);
  assert.ok(staminaPartial.card?.type === "card");
  assert.equal(staminaPartial.card.rows.some((row) => row.name === "Cost"), false);

  // Hard wayfinding failure loses item-1 (Pocket torch).
  const torch = await attempt({ what: "scan the tunnel", difficulty: "hard", kind: "wayfinding" }, 2);
  assert.ok(torch.card?.type === "card");
  assert.equal(torch.card.rows.at(-1)?.value, "Your torch slips into the black water.");
  assert.match(torch.narrations[1]!, /carries: Track chalk$/);

  // Next hard wayfinding failure cannot lose item-1 again -> falls through to chalk-worn (item-2, last chalk).
  const chalk = await attempt({ what: "spot a junction", difficulty: "hard", kind: "wayfinding" }, 2);
  assert.ok(chalk.card?.type === "card");
  assert.equal(chalk.card.rows.at(-1)?.value, "A stick of chalk is worn to nothing.");
  assert.match(chalk.narrations[1]!, /carries: nothing/);

  // Both items are gone -> hard wayfinding failure falls through to hard-generic (+2 panic).
  const panic = await attempt({ what: "find an exit", difficulty: "hard", kind: "wayfinding" }, 2);
  assert.ok(panic.card?.type === "card");
  assert.equal(panic.card.rows.at(-1)?.value, "A hard slip rattles everyone nearby.");
  assert.equal((await views()).some((block) => block.type === "card" && block.title === "Belongings"), false);
});

test("staged forward values advance across failure costs and skip earlier stages", async () => {
  const { attempt, views } = await setup({
    "official.sheet": {
      values: [{ id: "chill", name: "Chill", stages: ["dry", "damp", "frozen"], start: 0, forward: true, rule: "Cold." }],
    },
    "official.checks": {
      costs: [
        { id: "c1", kind: "stamina", text: "Hem soaked.", value: "chill", to: "damp" },
        { id: "c2", kind: "stamina", text: "Bones frozen.", value: "chill", to: "frozen" },
      ],
    },
  });
  assert.equal((await attempt({ what: "wade", difficulty: "normal", kind: "stamina" }, 2)).card?.type === "card" && (await views()).find((b) => b.type === "card")?.rows[0]?.value, "damp");
  const second = await attempt({ what: "wade again", difficulty: "normal", kind: "stamina" }, 2);
  assert.ok(second.card?.type === "card");
  assert.equal(second.card.rows.at(-1)?.value, "Bones frozen.");
  const third = await attempt({ what: "wade once more", difficulty: "normal", kind: "stamina" }, 2);
  assert.ok(third.card?.type === "card");
  assert.equal(third.card.rows.some((row) => row.name === "Cost"), false);
});

test("undo, second route, restart, download and restore preserve failure costs cleanly", async (t: TestContext) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-costs-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const { kernel, makeKernel, game, attempt, views } = await setup(
    {
      "official.sheet": { values: [{ id: "exposure", name: "Cold and wet", start: 3, min: 0, max: 4, forward: true, rule: "Cold." }] },
      "official.plot": { points: clockPoints },
      "official.items": { start: startItems },
      "official.checks": checkSettings,
    },
    { db, onStore: clean.add },
  );

  const beforeStep = game.steps().at(-1)!.seq;
  await attempt({ what: "force the hatch", difficulty: "hard", kind: "stamina" }, 2);
  assert.match(JSON.stringify(await views()), /"4\/4"/);

  // Undo reverts clock, full-clock plot trigger, and settled cost.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await views()), /"3\/4"/);

  // Second route from beforeStep: lose the torch instead of filling exposure.
  assert.ok((await game.call("kernel@1/goto", { step: beforeStep })).ok);
  await attempt({ what: "search the dark", difficulty: "hard", kind: "wayfinding" }, 2);
  const routeViews = JSON.stringify(await views());
  assert.match(routeViews, /"3\/4"/);
  assert.doesNotMatch(routeViews, /Pocket torch/);

  // Restart (reopen from SQLite) keeps the second route's state.
  const reopened = await makeKernel().open("g");
  assert.equal(JSON.stringify(await views(reopened)), routeViews);

  // Download (save) and restore into a fresh game reproduces the exact state.
  const saved = await kernel.save("g");
  const restored = await makeKernel().restore("g-copy", saved);
  assert.equal(JSON.stringify(await views(restored)), routeViews);
});

test("switching off checks, items, or sheet degrades cleanly and simple worlds are unchanged", async () => {
  // Simple world with no failure costs: exact same check card, handoff data, and empty judge rules.
  const simple = await setup({});
  const roll = await simple.attempt({ what: "climb", difficulty: "normal" }, 4);
  assert.equal(roll.added[0]!.shows.length, 2);
  assert.ok(roll.card?.type === "card");
  assert.deepEqual(roll.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Rolled 4", value: "Failure" },
  ]);
  assert.deepEqual(roll.added[1]!.call.input, { data: { reason: "check", tried: "climb", outcome: "failure" } });
  assert.doesNotMatch(roll.judge, /Check kinds/);

  // Without official.items, item cost skips cleanly to sheet fallback; without official.checks, game goes on normally.
  const withoutItems = await setup(
    {
      "official.sheet": { values: clockValues },
      "official.checks": checkSettings,
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.checks"] },
  );
  const fallback = await withoutItems.attempt({ what: "read signs", difficulty: "normal", kind: "wayfinding" }, 2);
  assert.ok(fallback.card?.type === "card");
  assert.equal(fallback.card.rows.at(-1)?.value, "Word of the setback spreads through the car.");

  assert.ok((await withoutItems.game.call("kernel@1/change", { off: ["official.checks"] })).ok);
  const afterOff = await withoutItems.game.call("main@1/respond", { text: "I walk on" });
  assert.ok(afterOff.ok);
});

test("a full clock makes matching checks harder, caps at 19, tells the narrator once, and reverts on undo", async () => {
  const { game, attempt } = await setup({
    "official.sheet": {
      values: [
        { id: "exposure", name: "Cold and wet", start: 3, min: 0, max: 4, forward: true, rule: "Cold." },
        { id: "panic", name: "Panic", start: 0, min: 0, max: 2, forward: true, rule: "Panic." },
        { id: "tide", name: "Tide", stages: ["low", "flood"], start: 0, rule: "Tide." },
      ],
    },
    "official.plot": { points: clockPoints },
    "official.checks": {
      ...checkSettings,
      harder: [
        { id: "cold", if: { exposure: { min: 4 } }, kinds: ["stamina", "mechanics"], reason: "Cold and wet" },
        { id: "flood-all", if: { tide: ["flood"] }, reason: "Rising floodwater", steps: 2 },
      ],
    },
  });

  // Before exposure fills: normal stamina check needs 11 -> 11 succeeds.
  const before = await attempt({ what: "climb the ladder", difficulty: "normal", kind: "stamina" }, 11);
  assert.ok(before.card?.type === "card");
  assert.deepEqual(before.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Rolled 11", value: "Success" },
  ]);
  assert.match(before.judge, /- mechanics/, "kinds referenced only in harder still reach the bookkeeper");

  // Fill exposure from 3 -> 4; aftermath receives both plot consequence and harder-check fact.
  const filled = await attempt({ what: "brace the gate", difficulty: "normal", kind: "stamina" }, 2);
  assert.match(filled.narrations[1]!, /Your hands shake with cold/);
  assert.match(filled.narrations[1]!, /Harder checks \(Cold and wet\): stamina, mechanics\./);

  // Now normal stamina check needs 15: rolling 11 fails and pays fallback cost (exposure is full).
  const harder = await attempt({ what: "pry the panel", difficulty: "normal", kind: "mechanics" }, 11);
  assert.ok(harder.card?.type === "card");
  assert.deepEqual(harder.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Harder: Cold and wet", value: "needs 15" },
    { name: "Rolled 11", value: "Failure" },
    { name: "Cost", value: "Word of the setback spreads through the car." },
  ]);
  const cardShow = harder.added[0]!.shows.find((shown) => shown.block.type === "card")!;
  const zhCard = game.render(cardShow, "zh-CN");
  assert.ok(zhCard.type === "card");
  assert.deepEqual(zhCard.rows.map((r) => `${r.name} ${r.value}`), [
    "普通 需要 11",
    "更难：Cold and wet 需要 15",
    "掷出 11 失败",
    "代价 Word of the setback spreads through the car.",
  ]);
  const jaCard = game.render(cardShow, "ja");
  assert.ok(jaCard.type === "card");
  assert.equal(jaCard.rows[1]?.name, "難化：Cold and wet");
  assert.equal(jaCard.rows[3]?.name, "代償");
  assert.deepEqual(harder.added[1]!.call.input, {
    data: {
      reason: "check",
      tried: "pry the panel",
      outcome: "failure",
      kind: "mechanics",
      harder: ["Cold and wet"],
      cost: "Word of the setback spreads through the car.",
    },
  });
  assert.doesNotMatch(harder.narrations[0]!, /Harder checks \(Cold and wet\)/, "already told once, not repeated");

  // Unmatched kind (wayfinding) is unaffected by exposure -> normal still needs 11 and 11 succeeds.
  const unmatched = await attempt({ what: "check the map", difficulty: "normal", kind: "wayfinding" }, 11);
  assert.ok(unmatched.card?.type === "card");
  assert.deepEqual(unmatched.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Rolled 11", value: "Success" },
  ]);

  // Hard check + full clock caps cleanly at 19 (19 succeeds, 15 fails).
  const hardRoll = await attempt({ what: "force the steel door", difficulty: "hard", kind: "stamina" }, 19);
  assert.ok(hardRoll.card?.type === "card");
  assert.deepEqual(hardRoll.card.rows, [
    { name: "Hard", value: "needs 15" },
    { name: "Harder: Cold and wet", value: "needs 19" },
    { name: "Rolled 19", value: "Success" },
  ]);

  // Undo back past filling exposure restores normal difficulty (11 succeeds again).
  for (let i = 0; i < 4; i++) assert.ok((await game.call("kernel@1/undo", null)).ok);
  const afterUndo = await attempt({ what: "pry the panel", difficulty: "normal", kind: "mechanics" }, 11);
  assert.ok(afterUndo.card?.type === "card");
  assert.deepEqual(afterUndo.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Rolled 11", value: "Success" },
  ]);
});

test("checks settings grow at runtime and pass bilingual pack validation", async (t: TestContext) => {
  const { game, attempt } = await setup({
    "official.sheet": { values: [{ id: "tide", name: "Tide", stages: ["low", "flood"], start: 1, rule: "Tide." }] },
  });
  assert.ok(
    (await game.call("kernel@1/change", {
      add: {
        "official.checks": {
          costs: [{ id: "wet", text: "Floodwater pulls you under.", value: "tide", to: "flood" }],
          harder: [{ id: "flooded", if: { tide: ["flood"] }, reason: "Floodwater", steps: 2 }],
        },
      },
    })).ok,
  );
  // Wildcard harder rule (+2 steps) raises easy (7) -> 15; rolling 11 fails.
  const rolled = await attempt({ what: "cross the quay", difficulty: "easy" }, 11);
  assert.ok(rolled.card?.type === "card");
  assert.deepEqual(rolled.card.rows, [
    { name: "Easy", value: "needs 7" },
    { name: "Harder: Floodwater", value: "needs 15" },
    { name: "Rolled 11", value: "Failure" },
  ]);

  const root = await mkdtemp(join(tmpdir(), "covel-pack-"));
  t.after(() => rm(root, { recursive: true }));
  const folder = join(root, "train");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "world.json"),
    JSON.stringify({
      title: { en: "Last Train", zh: "末班车" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.items", "official.checks"],
      settings: {
        "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
        "official.items": { start: { file: { en: "items.en.json", zh: "items.zh.json" } } },
        "official.checks": {
          kinds: { file: { en: "kinds.en.json", zh: "kinds.zh.json" } },
          costs: { file: { en: "costs.en.json", zh: "costs.zh.json" } },
          harder: { file: { en: "harder.en.json", zh: "harder.zh.json" } },
        },
      },
    }),
  );
  await writeFile(join(folder, "en.md"), "A flooded tunnel.");
  await writeFile(join(folder, "zh.md"), "一条进水的隧道。");
  await writeFile(join(folder, "values.en.json"), JSON.stringify([{ id: "exposure", name: "Cold and wet", start: 0, min: 0, max: 4, forward: true, rule: "Cold." }]));
  await writeFile(join(folder, "values.zh.json"), JSON.stringify([{ id: "exposure", name: "又冷又湿", start: 0, min: 0, max: 4, forward: true, rule: "受寒。" }]));
  await writeFile(join(folder, "plot.en.json"), JSON.stringify([{ id: "full", if: { exposure: { min: 4 } }, tell: "Your hands shake." }]));
  await writeFile(join(folder, "plot.zh.json"), JSON.stringify([{ id: "full", if: { exposure: { min: 4 } }, tell: "你的手直发抖。" }]));
  await writeFile(join(folder, "items.en.json"), JSON.stringify([{ name: "Torch" }]));
  await writeFile(join(folder, "items.zh.json"), JSON.stringify([{ name: "手电" }]));
  await writeFile(join(folder, "kinds.en.json"), JSON.stringify([{ id: "stamina", about: "Endurance" }]));
  await writeFile(join(folder, "kinds.zh.json"), JSON.stringify([{ id: "stamina", about: "耐力" }]));
  await writeFile(join(folder, "costs.en.json"), JSON.stringify([{ id: "soaked", kind: "stamina", text: "Cold bites.", value: "exposure" }]));
  await writeFile(join(folder, "costs.zh.json"), JSON.stringify([{ id: "soaked", kind: "stamina", text: "寒意刺骨。", value: "exposure" }]));
  await writeFile(join(folder, "harder.en.json"), JSON.stringify([{ id: "cold", if: { exposure: { min: 4 } }, kinds: ["stamina"], reason: "Cold and wet" }]));
  await writeFile(join(folder, "harder.zh.json"), JSON.stringify([{ id: "cold", if: { exposure: { min: 4 } }, kinds: ["stamina"], reason: "又冷又湿" }]));

  const { problems } = await checkPack(findPacks({ packs: root }), folder);
  assert.deepEqual(problems, []);
});

test("hidden values, stages, and .level never drive public check harder rules or failure costs; item costs require full count; long kind.about stays callable", async () => {
  const longAbout = "A".repeat(81);
  const { game, attempt, views } = await setup({
    "official.sheet": {
      values: [
        { id: "secret_num", name: "Secret", start: 9, min: 0, max: 10, hidden: true, rule: "Hidden." },
        { id: "secret_stage", name: "Secret Stage", stages: ["calm", "alert"], start: 1, hidden: true, rule: "Hidden stage." },
        { id: "spy", name: "Spy", person: true, start: -80, min: -100, max: 100, hidden: true, rule: "Hidden person." },
        { id: "panic", name: "Panic", start: 0, min: 0, max: 3, rule: "Visible fallback." },
      ],
    },
    "official.items": {
      start: [{ id: "chalk", name: "Chalk", count: 1 }],
    },
    "official.checks": {
      kinds: [{ id: "stealth", about: longAbout }],
      harder: [
        { id: "h-num", if: { secret_num: { min: 9 } }, reason: "Hidden number" },
        { id: "h-stage", if: { secret_stage: ["alert"] }, reason: "Hidden stage" },
        { id: "h-level", if: { "spy.level": ["Hostile"] }, reason: "Hidden person level" },
      ],
      costs: [
        { id: "c-hidden", kind: "stealth", text: "Secret price.", value: "secret_num", by: -1 },
        { id: "c-chalk", kind: "stealth", text: "Two chalks lost.", item: "chalk", count: 2 },
        { id: "c-visible", text: "Visible panic.", value: "panic", by: 1 },
      ],
    },
  });

  // Hidden harder rules never fire (normal still needs 11 -> rolling 11 succeeds with no Harder row!).
  const pass = await attempt({ what: "slip past", difficulty: "normal", kind: "stealth" }, 11);
  assert.ok(pass.card?.type === "card");
  assert.deepEqual(pass.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Rolled 11", value: "Success" },
  ]);

  // On failure: hidden cost c-hidden is skipped (secret_num untouched), insufficient stock c-chalk (needs 2, has 1) is skipped (chalk untouched!), falls through to visible c-visible!
  const failRoll = await attempt({ what: "slip past", difficulty: "normal", kind: "stealth" }, 2);
  assert.ok(failRoll.card?.type === "card");
  assert.equal(failRoll.card.rows.at(-1)?.value, "Visible panic.");
  assert.doesNotMatch(failRoll.narrations[1]!, /Secret:/);
  assert.match(failRoll.judge, /- secret_num: 9\/10/);
  const held = await game.call("items@1/list", null);
  assert.ok(held.ok && Array.isArray(held.value) && (held.value[0] as { count: number }).count === 1);

  // Quick-check choice for 81-char kind.about falls back to kind id and succeeds when called.
  const choices = (await views()).flatMap((b) => (b.type === "choices" ? b.options : []));
  const quick = choices.find((o) => o.call === "check@1/start");
  assert.ok(quick);
  assert.equal((quick.input as { what: string }).what, "stealth");
  assert.ok((await game.call(quick.call, quick.input)).ok);
});
