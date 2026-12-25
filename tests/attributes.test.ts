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
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";
import {
  attributeMod,
  attributeModifier,
  attributeSchema,
  checkPointBuySetup,
  pointBuySchema,
  totalSpent,
  validateAllocation,
} from "../plugins/character/points.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

const dndAttrs = ["might", "agility", "endurance", "wits", "insight", "presence"].map((id) =>
  attributeSchema.parse({ id, name: id[0]!.toUpperCase() + id.slice(1), base: 8, min: 8, max: 15, formula: "score" }),
);
const dndBuy = pointBuySchema.parse({ budget: 27, costs: [0, 1, 2, 3, 4, 5, 7, 9] });

test("point-buy setup validates D&D cost tables, bounds, and exact budget reachability", () => {
  assert.equal(checkPointBuySetup(dndAttrs, dndBuy), null);
  assert.match(checkPointBuySetup([dndAttrs[0]!, dndAttrs[0]!], dndBuy)!, /same id/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [1, 2, 3, 4, 5, 6, 7, 8], exact: true })!, /start at 0/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 2, 1, 3, 4, 5, 7, 9], exact: true })!, /cannot decrease/);
  assert.match(checkPointBuySetup(dndAttrs, { budget: 27, costs: [0, 1, 2], exact: true })!, /does not cover/);
  assert.match(checkPointBuySetup(dndAttrs.slice(0, 2), { budget: 25, costs: dndBuy.costs, exact: true })!, /cannot be reached/);
  assert.equal(checkPointBuySetup(dndAttrs.slice(0, 2), { budget: 18, costs: dndBuy.costs, exact: true }), null);

  // Linear wide-range point buy checks reachability in O(N) arithmetic without enumerating the full interval.
  const wide = [
    attributeSchema.parse({ id: "a", name: "A", min: 0, base: 100, max: 100_000, formula: "value" }),
    attributeSchema.parse({ id: "b", name: "B", min: 0, base: 100, max: 100_000, formula: "value" }),
  ];
  const started = performance.now();
  assert.equal(checkPointBuySetup(wide, { budget: 500, exact: true }), null);
  assert.equal(checkPointBuySetup(wide, { budget: 500, exact: false }), null);
  assert.ok(performance.now() - started < 5, "wide-range linear checkPointBuySetup should finish in < 5ms");

  // Linear min < base where lowering one attribute + raising another still reaches exact budget (maxTotal >= budget), and rejects when maxTotal < budget.
  const tradeOff = [
    attributeSchema.parse({ id: "a", name: "A", min: 5, base: 10, max: 14, formula: "value" }),
    attributeSchema.parse({ id: "b", name: "B", min: 5, base: 10, max: 12, formula: "value" }),
  ];
  assert.equal(checkPointBuySetup(tradeOff, { budget: 6, exact: true }), null);
  assert.match(checkPointBuySetup(tradeOff, { budget: 7, exact: true })!, /cannot be reached/);
  assert.equal(checkPointBuySetup(tradeOff, { budget: 7, exact: false }), null);
});

test("validateAllocation enforces exact budget, bounds, and cost table, and attributeModifier handles all 3 systems", () => {
  const valid = { might: 15, agility: 14, endurance: 13, wits: 12, insight: 10, presence: 8 };
  assert.equal(totalSpent(dndAttrs, valid, dndBuy), 27);
  assert.deepEqual(validateAllocation(dndAttrs, valid, dndBuy), valid);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, presence: 9 }, dndBuy), /above budget/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 14 }, dndBuy), /must spend all 27/);
  assert.throws(() => validateAllocation(dndAttrs, { ...valid, might: 16 }, dndBuy), /between 8 and 15/);
  assert.throws(() => validateAllocation(dndAttrs, { might: 15 }, dndBuy), /every declared attribute/);

  assert.equal(attributeMod(dndAttrs[0]!, 15), 2);
  assert.equal(attributeMod(dndAttrs[0]!, 8), -1);
  assert.deepEqual(attributeModifier(dndAttrs, valid, "might", "d20"), [{ reason: "Might (+2)", bonus: 2 }]);
  assert.deepEqual(attributeModifier(dndAttrs, valid, "presence", "d20"), [{ reason: "Presence (-1)", bonus: -1 }]);
  const skill = [attributeSchema.parse({ id: "wayfinding", name: "Wayfinding", base: 50, min: 10, max: 90, formula: "value", kinds: ["search"] })];
  assert.deepEqual(attributeModifier(skill, { wayfinding: 65 }, "search", "percentile"), [{ reason: "Wayfinding 65", rating: 65 }]);
  assert.deepEqual(attributeModifier(skill, { wayfinding: 4 }, "wayfinding", "pool"), [{ reason: "Wayfinding 4", rating: 4 }]);
});

test("character point buy validates adjustments and allocation, exposes values@1 & character@1/attributes, and survives undo/restart/restore", async (t: TestContext) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-attrs-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const asked: { purpose: string; last: string }[] = [];
  const makeKernel = () => {
    const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        asked.push({ purpose, last: messages.at(-1)!.text });
        return { model: "test", text: purpose === "judge" ? "none" : "The gate opens.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    const sq = storageSqlite(db);
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "pb",
    main: "official.narrator",
    first: "official.character",
    plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.plot", "official.checks"],
    settings: {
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
  });
  await game.resume();
  assert.ok((await game.call("character@1/choose", { option: "guard" })).ok);

  // Cannot skip point buy by talking.
  assert.ok((await game.call("main@1/respond", { text: "Skip" })).ok);
  assert.equal(asked.length, 0);

  // Over-budget and under-budget allocations are rejected with zero state committed.
  assert.equal((await game.call("character@1/allocate", { scores: { might: 15, wits: 15 } })).ok, false);
  assert.equal((await game.call("character@1/allocate", { scores: { might: 10, wits: 8 } })).ok, false);

  // Step-by-step adjust: raise might 8 -> 15 (costs 9) and wits 8 -> 9 (costs 1) => 0 points left!
  for (let i = 0; i < 7; i++) assert.ok((await game.call("character@1/adjust", { id: "might", by: 1 })).ok);
  assert.ok((await game.call("character@1/adjust", { id: "wits", by: 1 })).ok);
  // Trying to raise further over budget fails cleanly.
  assert.equal((await game.call("character@1/adjust", { id: "wits", by: 1 })).ok, false);

  // Focus view emits ONE budgeted point-buy form targeting character@1/allocate with nest: "scores".
  const focusForm = (await game.views()).map((v) => game.render(v)).find((b) => b.type === "form");
  assert.ok(focusForm?.type === "form");
  assert.equal(focusForm.call, "character@1/allocate");
  assert.equal(focusForm.nest, "scores");
  assert.equal(focusForm.submit, "Finish allocation");
  assert.deepEqual(focusForm.budget, { total: 10, exact: true, costs: [0, 1, 2, 3, 4, 5, 7, 9] });
  assert.deepEqual(
    focusForm.fields.map((f) => (f.kind === "number" ? [f.name, f.value, f.min, f.max, f.base, f.display, f.note] : null)),
    [
      ["might", 15, 8, 15, 8, "score", "Lifting, forcing doors"],
      ["wits", 9, 8, 15, 8, "score", "Reading clues"],
    ],
  );

  const beforeFinish = game.steps().at(-1)!.seq;
  const formScores = Object.fromEntries(focusForm.fields.map((f) => [f.name, f.value]));
  assert.ok((await game.call(focusForm.call, { [focusForm.nest!]: formScores })).ok);
  // Undo steps back into point buy cleanly!
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(game.steps().at(-1)!.parent, beforeFinish);

  // Second route: commit different valid allocation (might 13 [5] + wits 13 [5] = 10) directly.
  assert.ok((await game.call("character@1/allocate", { scores: { might: 13, wits: 13 } })).ok);
  assert.ok((await game.call("main@1/respond", { text: "I am Rowan." })).ok);

  const attrsRes = await game.call("character@1/attributes", null);
  assert.ok(attrsRes.ok);
  assert.deepEqual(attrsRes.value, [
    { id: "might", name: "Might", value: 13, mod: 1, min: 8, max: 15, kinds: [] },
    { id: "wits", name: "Wits", value: 13, mod: 1, min: 8, max: 15, kinds: [] },
  ]);
  const panel = (await game.views()).map((v) => game.render(v)).find((b) => b.type === "card" && b.title === "Your character");
  assert.ok(panel?.type === "card");
  assert.deepEqual(panel.rows.map((r) => `${r.name}: ${r.value}`), ["Origin: Guard", "Might: 13 (+1)", "Wits: 13 (+1)"]);
  assert.match(asked[0]!.last, /Character attributes: Might: 13 \(\+1\), Wits: 13 \(\+1\)\./);

  // Restart & save/restore preserve committed attributes.
  const reopened = await makeKernel().open("pb");
  assert.deepEqual(await reopened.call("character@1/attributes", null), attrsRes);
  const restored = await makeKernel().restore("pb-copy", await kernel.save("pb"));
  assert.deepEqual(await restored.call("character@1/attributes", null), attrsRes);

  // Also test undo/goto back to the might=15 branch -> triggers plot `mighty`!
  assert.ok((await game.call("kernel@1/goto", { step: beforeFinish })).ok);
  assert.ok((await game.call("character@1/allocate", { scores: { might: 15, wits: 9 } })).ok);
  asked.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "I am Rowan." })).ok);
  assert.match(asked[0]!.last, /Everyone sees your broad shoulders\./);
  assert.match(asked[1]!.last, /- might: Might 15 \(\+2\) \(Lifting, forcing doors\)/);
  assert.ok(game.views() instanceof Promise);
  const _checkGame: Game = game;
  assert.ok(_checkGame.id === "pb");
});

test("checks apply character attributes via modifiers@1 across d20, percentile, and pool systems", async () => {
  const rollIn = async (system: Json, attributes: Json, scores: Record<string, number>, attemptInput: Json, ...rolls: number[]) => {
    const queue = [...rolls];
    let calls: { name: string; input: Json }[] = [];
    const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose }) {
        return { model: "test", text: purpose === "judge" ? "none" : "You try.", toolCalls: purpose === "judge" ? calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    const kernel = createKernel({
      plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins],
      texts: officialTexts,
      random: () => queue.shift() ?? 0.5,
    });
    const game = await kernel.create({
      id: "g",
      main: "official.narrator",
      first: "official.character",
      plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.checks"],
      settings: {
        "official.character": { attributes, pointBuy: { budget: 0 } },
        "official.checks": { system },
      },
    });
    await game.resume();
    assert.ok((await game.call("main@1/respond", { text: "Rowan" })).ok);
    calls = [{ name: "check@1/attempt", input: attemptInput }];
    const before = game.steps().length;
    assert.ok((await game.call("main@1/respond", { text: "I try" })).ok);
    const added = game.steps().slice(before);
    const card = game.render(added[0]!.shows.find((s) => s.block.type === "card")!);
    assert.ok(card.type === "card");
    return { card, told: added[1]!.call.input, scores };
  };

  // d20: Might 14 (+2) turns a natural 13 into 15 vs DC 15 -> Success!
  const d20 = await rollIn(
    { kind: "d20", targets: { easy: 10, normal: 15, hard: 20 } },
    [{ id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }],
    { might: 14 },
    { what: "lift the gate", difficulty: "normal", kind: "might" },
    (13 - 0.5) / 20,
  );
  assert.deepEqual(d20.card.rows, [
    { name: "Normal", value: "needs 15" },
    { name: "Modifier", value: "Might (+2)" },
    { name: "Rolled 15 (13+2)", value: "Success" },
  ]);
  assert.deepEqual(d20.told, { data: { reason: "check", tried: "lift the gate", outcome: "success", kind: "might", modifiers: ["Might (+2)"] } });

  // percentile: Wayfinding 70 sets normal target to 70 (default base was 50) -> rolling 65 succeeds!
  const pct = await rollIn(
    { kind: "percentile", base: 50 },
    [{ id: "wayfinding", name: "Wayfinding", base: 70, min: 10, max: 90, formula: "value", kinds: ["search"] }],
    { wayfinding: 70 },
    { what: "find the trail", difficulty: "normal", kind: "search" },
    (65 - 0.5) / 100,
  );
  assert.deepEqual(pct.card.rows, [
    { name: "Normal", value: "70 or under" },
    { name: "Modifier", value: "Wayfinding 70" },
    { name: "Rolled 65", value: "Success" },
  ]);

  // pool: Stamina 5 rolls 5 dice instead of default 3 -> 4 successes meet extreme!
  const pool = await rollIn(
    { kind: "pool", dice: 3, sides: 10, success: 8, targets: { easy: 1, normal: 2, hard: 3, extreme: 4 } },
    [{ id: "stamina", name: "Stamina", base: 5, min: 1, max: 6, formula: "value" }],
    { stamina: 5 },
    { what: "swim the undertow", difficulty: "extreme", kind: "stamina" },
    ...[8, 9, 10, 8, 2].map((r) => (r - 0.5) / 10),
  );
  assert.deepEqual(pool.card.rows, [
    { name: "Extreme", value: "needs 4 (8+)" },
    { name: "Modifier", value: "Stamina 5" },
    { name: "Rolled 8, 9, 10, 8, 2 (4 successes)", value: "Success" },
  ]);
});

test("low affinity on sheet makes checks harder via modifiers@1, keeps hidden affinity secret, and bilingual point-buy pack checks cleanly", async (t: TestContext) => {
  const queue: number[] = [];
  let calls: { name: string; input: Json }[] = [];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      return { model: "test", text: purpose === "judge" ? "none" : "You ask.", toolCalls: purpose === "judge" ? calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins],
    texts: officialTexts,
    random: () => queue.shift() ?? 0.5,
  });
  const game = await kernel.create({
    id: "aff",
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.checks"],
    settings: {
      "official.sheet": {
        values: [
          { id: "graham", name: "Graham Pike", start: -30, min: -100, max: 100, person: true, rule: "Trust." },
          { id: "mara", name: "Mara", start: -80, min: -100, max: 100, person: true, rule: "Trust." },
          { id: "friend", name: "Su Yao", start: 40, min: -100, max: 100, person: true, rule: "Trust." },
          { id: "spy", name: "Hidden Spy", start: -90, min: -100, max: 100, person: true, hidden: true, rule: "Secret." },
        ],
      },
    },
  });
  await game.resume();
  const attempt = async (input: Json, die: number) => {
    queue.push((die - 0.5) / 20);
    calls = [{ name: "check@1/attempt", input }];
    const before = game.steps().length;
    assert.ok((await game.call("main@1/respond", { text: "I persuade" })).ok);
    const added = game.steps().slice(before);
    const card = game.render(added[0]!.shows.find((s) => s.block.type === "card")!);
    assert.ok(card.type === "card");
    return { card, told: added[1]!.call.input };
  };

  // Cold affinity (-30) raises normal (11) -> hard (15); rolling 11 fails!
  const cold = await attempt({ what: "ask for the key", difficulty: "normal", person: "Graham Pike" }, 11);
  assert.deepEqual(cold.card.rows, [
    { name: "Normal", value: "needs 11" },
    { name: "Harder: Graham Pike (Cold)", value: "needs 15" },
    { name: "Rolled 11", value: "Failure" },
  ]);
  assert.deepEqual(cold.told, { data: { reason: "check", tried: "ask for the key", outcome: "failure", harder: ["Graham Pike (Cold)"] } });

  // Hostile affinity (-80) raises easy (7) by +2 steps -> hard (15); matched via `what` even when `person` omitted.
  const hostile = await attempt({ what: "convince Mara to step aside", difficulty: "easy" }, 14);
  assert.deepEqual(hostile.card.rows, [
    { name: "Easy", value: "needs 7" },
    { name: "Harder: Mara (Hostile)", value: "needs 15" },
    { name: "Rolled 14", value: "Success at a cost" },
  ]);

  // Friendly affinity (+40) and hidden hostile affinity do NOT penalize or leak.
  const friendly = await attempt({ what: "ask for help", difficulty: "normal", person: "Su Yao" }, 11);
  assert.deepEqual(friendly.card.rows, [{ name: "Normal", value: "needs 11" }, { name: "Rolled 11", value: "Success" }]);
  const hidden = await attempt({ what: "question", difficulty: "normal", person: "Hidden Spy" }, 11);
  assert.deepEqual(hidden.card.rows, [{ name: "Normal", value: "needs 11" }, { name: "Rolled 11", value: "Success" }]);

  // Raising Graham to Neutral via sheet@1/set removes the penalty; undo restores it.
  assert.ok((await game.call("sheet@1/set", { id: "graham", value: 0 })).ok);
  const neutral = await attempt({ what: "ask again", difficulty: "normal", person: "Graham Pike" }, 11);
  assert.deepEqual(neutral.card.rows, [{ name: "Normal", value: "needs 11" }, { name: "Rolled 11", value: "Success" }]);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  const coldAgain = await attempt({ what: "ask again", difficulty: "normal", person: "Graham Pike" }, 11);
  assert.equal(coldAgain.card.rows[1]?.name, "Harder: Graham Pike (Cold)");

  // Bilingual point-buy pack passes cli/pack.ts check (finish_allocate chosen cleanly in <= 40 steps).
  const root = await mkdtemp(join(tmpdir(), "covel-pb-pack-"));
  t.after(() => rm(root, { recursive: true }));
  const folder = join(root, "barrow");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "world.json"),
    JSON.stringify({
      title: { en: "Barrow", zh: "古冢" },
      main: "official.narrator",
      first: "official.character",
      plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.checks"],
      settings: {
        "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
        "official.character": {
          attributes: { file: { en: "attrs.en.json", zh: "attrs.zh.json" } },
          pointBuy: { budget: 6, costs: [0, 1, 2, 3, 4, 5, 7, 9] },
        },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
      },
    }),
  );
  await writeFile(join(folder, "en.md"), "A damp barrow.");
  await writeFile(join(folder, "zh.md"), "一座潮湿的古冢。");
  await writeFile(join(folder, "attrs.en.json"), JSON.stringify([
    { id: "might", name: "Might", about: "Strength", base: 8, min: 8, max: 15, formula: "score" },
    { id: "wits", name: "Wits", about: "Search", base: 8, min: 8, max: 15, formula: "score" },
  ]));
  await writeFile(join(folder, "attrs.zh.json"), JSON.stringify([
    { id: "might", name: "力量", about: "力气", base: 8, min: 8, max: 15, formula: "score" },
    { id: "wits", name: "智识", about: "搜寻", base: 8, min: 8, max: 15, formula: "score" },
  ]));
  await writeFile(join(folder, "values.en.json"), JSON.stringify([{ id: "graham", name: "Graham", start: 0, min: -100, max: 100, person: true, rule: "Trust." }]));
  await writeFile(join(folder, "values.zh.json"), JSON.stringify([{ id: "graham", name: "格雷厄姆", start: 0, min: -100, max: 100, person: true, rule: "信任。" }]));
  const { problems } = await checkPack(findPacks({ packs: root }), folder);
  assert.deepEqual(problems, []);
});

test("point-buy enforces 40-attribute cap and static form title, and sheet world values with >100 stages fall back cleanly to text input", async () => {
  const makeAttrs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `Attr ${i}`, base: 1, min: 1, max: 5, formula: "value" as const, about: "", kinds: [] }));
  assert.equal(checkPointBuySetup(makeAttrs(40), { budget: 10, exact: true }), null);
  assert.match(checkPointBuySetup(makeAttrs(41), { budget: 10, exact: true }) ?? "", /at most 40/);

  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  // 41 attributes rejected at creation instead of failing later in views().
  await assert.rejects(
    kernel.create({
      id: "too-many", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"],
      settings: { "official.character": { attributes: makeAttrs(41), pointBuy: { budget: 10 } } },
    }),
    /at most 40/,
  );

  // 40 attributes creates and renders static title without stale remaining-points text.
  const g40 = await kernel.create({
    id: "ok40", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"],
    settings: { "official.character": { attributes: makeAttrs(40), pointBuy: { budget: 10 } } },
  });
  await g40.resume();
  const pbForm = (await g40.views()).find((v) => v.block.type === "form")!;
  assert.ok(pbForm);
  const renderedEn = g40.render(pbForm, "en");
  assert.equal(renderedEn.type, "form");
  if (renderedEn.type === "form") {
    assert.equal(renderedEn.title, "Attributes");
    assert.equal(renderedEn.fields.length, 40);
  }
  assert.equal(g40.render(pbForm, "zh").type === "form" && (g40.render(pbForm, "zh") as { title?: string }).title, "\u5206\u914d\u5c5e\u6027");

  // Sheet world values: 100 stages uses select, 101 stages falls back to text input and still updates & restores cleanly.
  const stages100 = Array.from({ length: 100 }, (_, i) => `Stage ${i}`);
  const stages101 = Array.from({ length: 101 }, (_, i) => `Stage ${i}`);
  const gSheet = await kernel.create({
    id: "big-stages", main: "official.narrator", plugins: ["official.narrator", "official.sheet"],
    settings: {
      "official.sheet": {
        values: [
          { id: "s100", name: "Hundred", start: 0, stages: stages100, world: true, rule: "Moves." },
          { id: "s101", name: "HundredOne", start: 0, stages: stages101, world: true, rule: "Moves." },
        ],
      },
    },
  });
  await gSheet.resume();
  const sheetForms = (await gSheet.views()).filter((v) => v.plugin === "official.sheet" && v.block.type === "form").map((v) => gSheet.render(v, "en"));
  const f100 = sheetForms.find((f) => f.type === "form" && f.input.id === "s100");
  const f101 = sheetForms.find((f) => f.type === "form" && f.input.id === "s101");
  assert.equal(f100?.type === "form" && f100.fields[0]?.kind, "select");
  assert.equal(f101?.type === "form" && f101.fields[0]?.kind, "text");
  assert.ok((await gSheet.call("sheet@1/set", { id: "s101", value: "Stage 100" })).ok);
  const restored = await kernel.restore("big-stages-old", await kernel.save("big-stages"));
  const rViews = await restored.views();
  assert.ok(rViews.some((v) => v.plugin === "official.sheet" && v.block.type === "form" && v.block.fields[0]?.kind === "text" && v.block.fields[0].value === "Stage 100"));
});
