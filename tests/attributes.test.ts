import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Game, type Json } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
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
  const dir = await mkdtemp(join(tmpdir(), "covel-attrs-"));
  t.after(() => rm(dir, { recursive: true }));
  const db = join(dir, "games.db");
  const asked: { purpose: string; last: string }[] = [];
  const makeKernel = () => {
    const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        asked.push({ purpose, last: messages.at(-1)!.text });
        return { model: "test", text: purpose === "judge" ? "none" : "The gate opens.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    return createKernel({ plugins: [storageSqlite(db), scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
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

  // Finish allocation is FIRST option in focus choices once budget is spent.
  const focusChoices = (await game.views()).map((v) => game.render(v)).find((b) => b.type === "choices");
  assert.ok(focusChoices?.type === "choices");
  assert.equal(focusChoices.options[0]!.call, "character@1/allocate");
  assert.equal(focusChoices.options[0]!.label, "Finish allocation");

  const beforeFinish = game.steps().at(-1)!.seq;
  assert.ok((await game.call(focusChoices.options[0]!.call, focusChoices.options[0]!.input)).ok);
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
