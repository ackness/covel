import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Json } from "#kernel";
import { items, type ItemView } from "#contracts/items";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { createProgram, restore, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

const gearRead = defineContract("gear-read@1", {
  methods: {
    equipped: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] },
  },
});

async function setup(
  settings: Record<string, Record<string, Json>>,
  options: { random?: () => number; without?: string[]; include?: string[]; extra?: ReturnType<typeof definePlugin>[] } = {},
) {
  const asked: { purpose: string; last: string }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      const last = messages.at(-1)!.text;
      asked.push({ purpose, last });
      const judge = purpose === "judge";
      const toolCalls = judge ? next.calls.splice(0) : [];
      return { model: "test", text: judge ? "none" : next.story, toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const without = new Set(options.without ?? []);
  const plugins = ["narrator", "bookkeeper", "sheet", "items"]
    .map((name) => `official.${name}`)
    .filter((id) => !without.has(id));
  const extra = options.extra ?? [];
  const allPlugins = [...new Set([...plugins, ...(options.include ?? []), ...extra.map((p) => p.id)])];
  const allSettings = Object.fromEntries(
    Object.entries({ "official.sheet": { values: [] }, ...settings }).filter(([id]) => allPlugins.includes(id)),
  );
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins, ...extra],
    texts: officialTexts,
    random: options.random ?? (() => 0.5),
  });
  const game = await kernel.create({ id: "g", plugins: allPlugins, main: "official.narrator", settings: allSettings });
  await game.resume();
  const list = async () => {
    const res = await game.call("items@1/list", null);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as ItemView[];
  };
  const panel = async (language = "en") =>
    (await game.views()).filter((v) => v.place === "panel" && v.plugin === "official.items").map((v) => game.render(v, language));
  const status = async () =>
    (await game.views()).filter((v) => v.place === "status").map((v) => game.render(v));
  const messages = (language = "en") =>
    game.steps().at(-1)!.shows.map((shown) => game.render(shown, language)).map((b) => (b.type === "text" ? b.text : ""));
  const turn = async (text: string, story: string, ...calls: Call[]) => {
    next = { story, calls };
    asked.length = 0;
    const res = await game.call("main@1/respond", { text });
    assert.ok(res.ok, JSON.stringify(res));
    return {
      narrator: asked.find((r) => r.purpose === "narrate")?.last ?? "",
      judge: asked.find((r) => r.purpose === "judge")?.last ?? "",
    };
  };
  return { kernel, game, list, panel, status, messages, turn };
}

test("equip and unequip handle slots, replacement, views, narrator facts and plugin queries", async () => {
  const combatReader = definePlugin({ id: "test.reader", uses: { items: every(items) } }).provide(gearRead, {
    async equipped(_, ctx) {
      const gear = (await ctx.use.items[0]?.list(null)) ?? [];
      return gear.filter((i) => i.equipped).map((i) => `${i.id}:${i.effects?.damage ?? i.effects?.armor ?? "none"}`);
    },
  });
  const start: Json = [
    { id: "sword", name: "Short sword", about: "Light blade", slot: "weapon", equipped: true, effects: { damage: "1d6" } },
    { id: "axe", name: "Iron axe", about: "Heavy", slot: "weapon", effects: { damage: "1d8" } },
    { id: "jerkin", name: "Leather jerkin", about: "Patched", slot: "armor", equipped: true, effects: { armor: 1 } },
    { id: "jacket", name: "Watch coat", equipped: true },
  ];
  const { game, list, panel, messages, turn } = await setup({ "official.items": { start } }, { extra: [combatReader] });

  assert.deepEqual(await game.call("gear-read@1/equipped", null), { ok: true, value: ["sword:1d6", "jerkin:1", "jacket:none"] });

  assert.ok((await game.call("items@1/equip", { id: "axe" })).ok);
  assert.deepEqual(messages(), ["Unequipped: Short sword", "Equipped: Iron axe"]);
  assert.deepEqual(messages("zh"), ["已卸下：Short sword", "已装备：Iron axe"]);
  assert.deepEqual(await game.call("gear-read@1/equipped", null), { ok: true, value: ["axe:1d8", "jerkin:1", "jacket:none"] });

  assert.equal((await game.call("items@1/equip", { id: "axe", slot: "armor" })).ok, false);
  const already = await game.call("items@1/equip", { id: "axe" });
  assert.ok(!already.ok && already.error.code === "conflict");

  assert.ok((await game.call("items@1/unequip", { id: "jacket" })).ok);
  assert.deepEqual(messages(), ["Unequipped: Watch coat"]);
  const unequipAgain = await game.call("items@1/unequip", { id: "jacket" });
  assert.ok(!unequipAgain.ok && unequipAgain.error.code === "not_allowed");
  const views = await panel();
  assert.equal(views[0]?.type, "card");
  assert.equal(views[0]?.title, "Equipped");
  assert.equal(views[1]?.type, "card");
  assert.equal(views[1]?.title, "Backpack");
  const choices = views.find((b) => b.type === "choices");
  assert.ok(choices && choices.type === "choices");
  assert.ok(choices.options.some((o) => o.call === "items@1/equip" && JSON.stringify(o.input) === '{"id":"jacket"}'));
  assert.ok(choices.options.some((o) => o.call === "items@1/unequip" && JSON.stringify(o.input) === '{"id":"axe"}'));

  const { narrator, judge } = await turn("I ready my axe", "You heft it.");
  assert.match(narrator, /Iron axe \[equipped: weapon\] \(Heavy\)/);
  assert.match(narrator, /Leather jerkin \[equipped: armor\] \(Patched\)/);
  assert.doesNotMatch(narrator, /Short sword \[equipped/);
  assert.match(judge, /- sword: Short sword \[slot: weapon\] \(Light blade\)/);
  assert.match(judge, /- axe: Iron axe \[equipped: weapon\] \(Heavy\)/);

  await turn("I pick up a helm", "You put on the iron helm.",
    { name: "items@1/gain", input: { name: "Iron helm", about: "Dented", slot: "head" } });
  const helm = (await list()).find((i) => i.name === "Iron helm")!;
  await turn("I wear it", "It fits.", { name: "items@1/equip", input: { id: helm.id } });
  assert.equal((await list()).find((i) => i.id === helm.id)?.equipped, true);

  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await list()).find((i) => i.id === helm.id)?.equipped, false);
});

test("invalid starting equipment setup is refused", async () => {
  await assert.rejects(
    setup({
      "official.items": {
        start: [
          { id: "a", name: "Blade", slot: "weapon", equipped: true },
          { id: "b", name: "Spear", slot: "weapon", equipped: true },
        ],
      },
    }),
    { code: "invalid_input", message: /same slot/ },
  );
  await assert.rejects(
    setup({
      "official.items": {
        start: [
          { id: "dup", name: "A" },
          { id: "dup", name: "B" },
        ],
      },
    }),
    { code: "invalid_input", message: /same id/ },
  );
});

test("use consumes items, applies heal and sheet effects atomically, and rejects non-usable items", async () => {
  const sheetValues: Json = [
    { id: "hp", name: "Health", start: 10, min: 0, max: 20, health: true, rule: "Wounds." },
    { id: "stamina", name: "Stamina", start: 4, min: 0, max: 10, rule: "Effort." },
    { id: "status", name: "Condition", stages: ["poisoned", "clear"], start: 0, forward: true, rule: "Antidote." },
  ];
  const start: Json = [
    { id: "potion", name: "Healing draught", count: 2, effects: { heal: "2d4+2" } },
    { id: "tonic", name: "Antidote", count: 1, effects: { change: { stamina: 3 }, move: { status: "clear" } } },
    { id: "bad", name: "Broken vial", count: 1, effects: { move: { status: "poisoned" } } },
    { id: "ration", name: "Rations", count: 2, usable: true },
    { id: "sword", name: "Short sword", slot: "weapon", effects: { damage: "1d6" } },
  ];
  const { game, list, panel, status, messages } = await setup({
    "official.sheet": { values: sheetValues },
    "official.items": { start },
  });

  const panelBlocks = await panel();
  const choices = panelBlocks.find((b) => b.type === "choices");
  assert.ok(choices && choices.type === "choices");
  // Single-count items keep 1-click choices; stackable (count > 1) items use compact quantity forms.
  assert.ok(choices.options.some((o) => o.call === "items@1/use" && JSON.stringify(o.input) === '{"id":"tonic","count":1}'));
  assert.ok(choices.options.some((o) => o.call === "items@1/drop" && JSON.stringify(o.input) === '{"id":"sword","count":1}'));
  const useForm = panelBlocks.find((b) => b.type === "form" && b.call === "items@1/use");
  assert.ok(useForm && useForm.type === "form" && useForm.inline);
  assert.equal(useForm.fields[0]!.kind === "select" && useForm.fields[0]!.options.some((o) => o.value === "potion"), true);
  assert.equal(useForm.fields[1]!.kind === "number" && useForm.fields[1]!.max, 2);

  const healed = await game.call("items@1/use", { id: "potion", count: 1 });
  assert.deepEqual(healed, { ok: true, value: { name: "Healing draught", healed: 8 } });
  assert.deepEqual(messages(), ["Used: Healing draught (+8)"]);
  assert.equal((await list()).find((i) => i.id === "potion")?.count, 1);
  assert.match(JSON.stringify(await status()), /"18\/20"/);

  assert.ok((await game.call("items@1/use", { id: "tonic" })).ok);
  assert.equal((await list()).find((i) => i.id === "tonic"), undefined);
  const statusJson = JSON.stringify(await status());
  assert.match(statusJson, /"7\/10"/);
  assert.match(statusJson, /"clear"/);

  // Moving a forward-only stage backwards fails and leaves Broken vial unconsumed.
  const rollback = await game.call("items@1/use", { id: "bad" });
  assert.ok(!rollback.ok && rollback.error.code === "not_allowed");
  assert.equal((await list()).find((i) => i.id === "bad")?.count, 1);

  assert.deepEqual(await game.call("items@1/use", { id: "ration", count: 2 }), { ok: true, value: { name: "Rations" } });
  assert.deepEqual(messages(), ["Used: Rations ×2"]);
  assert.equal((await list()).find((i) => i.id === "ration"), undefined);

  const cantUse = await game.call("items@1/use", { id: "sword" });
  assert.ok(!cantUse.ok && cantUse.error.code === "not_allowed");
  const tooMany = await game.call("items@1/use", { id: "potion", count: 5 });
  assert.ok(!tooMany.ok && tooMany.error.code === "not_allowed");
  assert.equal((await list()).find((i) => i.id === "potion")?.count, 1);

  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await list()).find((i) => i.id === "ration")?.count, 2);
});

test("use rejects items with missing effect providers without consuming them, while plain consumables still work", async () => {
  // Plain consumable works without official.sheet.
  const plain = await setup(
    { "official.items": { start: [{ id: "ration", name: "Rations", count: 1, usable: true }] } },
    { without: ["official.sheet"] },
  );
  assert.deepEqual(await plain.game.call("items@1/use", { id: "ration" }), { ok: true, value: { name: "Rations" } });
  assert.deepEqual(plain.messages(), ["Used: Rations"]);
  assert.deepEqual(await plain.list(), []);

  // Mixed-effect potion refuses when official.sheet is absent without consuming the item.
  const noSheet = await setup(
    { "official.items": { start: [{ id: "potion", name: "Healing draught", count: 1, effects: { heal: 5, change: { stamina: 2 } } }] } },
    { without: ["official.sheet"] },
  );
  const res1 = await noSheet.game.call("items@1/use", { id: "potion" });
  assert.ok(!res1.ok && res1.error.code === "unavailable");
  assert.equal((await noSheet.list())[0]?.count, 1);

  // Heal-only or mixed-effect potion refuses when official.sheet has no health value (leaving count and sheet untouched).
  const noHealth = await setup({
    "official.sheet": { values: [{ id: "stamina", name: "Stamina", start: 4, min: 0, max: 10, rule: "Effort." }] },
    "official.items": { start: [{ id: "potion", name: "Healing draught", count: 2, effects: { heal: 4, change: { stamina: 2 } } }] },
  });
  const res2 = await noHealth.game.call("items@1/use", { id: "potion" });
  assert.ok(!res2.ok && res2.error.code === "unavailable");
  assert.equal((await noHealth.list())[0]?.count, 2);
  assert.match(JSON.stringify(await noHealth.status()), /"4\/10"/);
});

test("drop validates existence and quantity, updates equipped state, and supports undo", async () => {
  const start: Json = [
    { id: "dagger", name: "Dagger", count: 2, slot: "weapon", equipped: true },
    { id: "rope", name: "Rope", count: 1 },
  ];
  const { game, list, messages } = await setup({ "official.items": { start } });

  const missing = await game.call("items@1/drop", { id: "missing", count: 1 });
  assert.ok(!missing.ok && missing.error.code === "not_found");

  const tooMany = await game.call("items@1/drop", { id: "dagger", count: 3 });
  assert.ok(!tooMany.ok && tooMany.error.code === "not_allowed");
  assert.equal((await list()).find((i) => i.id === "dagger")?.count, 2);

  assert.ok((await game.call("items@1/drop", { id: "dagger", count: 1 })).ok);
  assert.deepEqual(messages(), ["Dropped: Dagger"]);
  const remaining = (await list()).find((i) => i.id === "dagger")!;
  assert.equal(remaining.count, 1);
  assert.equal(remaining.equipped, true);

  assert.ok((await game.call("items@1/drop", { id: "dagger", count: 1 })).ok);
  assert.equal((await list()).find((i) => i.id === "dagger"), undefined);

  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await list()).find((i) => i.id === "dagger")?.count, 1);
});

test("trading with a sheet currency is atomic and refuses unaffordable purchases", async () => {
  const sheetValues: Json = [
    { id: "gold", name: "Gold", start: 10, min: 0, max: 100, rule: "Money." },
    { id: "reserve", name: "Reserve", start: 10, min: 5, max: 100, rule: "Never below 5." },
  ];
  const shop: Json = [
    { id: "potion", name: "Healing draught", about: "Restores health", price: 8, effects: { heal: "2d4+2" } },
    { id: "shield", name: "Iron shield", about: "Sturdy", slot: "armor", price: 15, effects: { armor: 2 } },
  ];
  const start: Json = [
    { id: "gem", name: "Amber shard", price: 6, count: 2 },
  ];
  const { game, list, panel, status, messages, turn } = await setup({
    "official.sheet": { values: sheetValues },
    "official.items": { start, currency: { value: "gold", name: "Gold" }, shop },
  });

  // Shop card and compact Buy/Sell quantity forms appear in panel for both en and zh.
  const views = await panel("en");
  assert.ok(views.some((b) => b.type === "card" && b.title === "Shop"));
  const buyForm = views.find((b) => b.type === "form" && b.call === "items@1/buy");
  assert.ok(buyForm && buyForm.type === "form" && buyForm.inline && buyForm.submit === "Buy");
  assert.equal(buyForm.fields[0]!.kind === "select" && buyForm.fields[0]!.options.some((o) => o.value === "Iron shield" && o.label === "Iron shield (15 Gold)"), true);
  assert.equal(buyForm.fields[1]!.kind === "number" && buyForm.fields[1]!.max, 99);
  const sellForm = views.find((b) => b.type === "form" && b.call === "items@1/sell");
  assert.ok(sellForm && sellForm.type === "form" && sellForm.inline && sellForm.submit === "Sell");
  assert.equal(sellForm.fields[0]!.kind === "select" && sellForm.fields[0]!.options.some((o) => o.value === "gem" && o.label === "Amber shard \u00d72 (6 Gold)"), true);
  const dropForm = views.find((b) => b.type === "form" && b.call === "items@1/drop");
  assert.ok(dropForm && dropForm.type === "form" && dropForm.inline && dropForm.submit === "Drop");
  assert.equal(dropForm.fields[0]!.kind === "select" && dropForm.fields[0]!.options.some((o) => o.value === "gem"), true);
  assert.ok((await panel("zh")).some((b) => b.type === "card" && b.title === "商店"));

  // Unaffordable purchase is refused with zero steps or mutations.
  const stepsBefore = game.steps().length;
  const tooExpensive = await game.call("items@1/buy", { name: "Iron shield", price: 15, count: 1 });
  assert.ok(!tooExpensive.ok && tooExpensive.error.code === "not_allowed");
  assert.equal(game.steps().length, stepsBefore);
  assert.match(JSON.stringify(await status()), /"10\/100"/);
  assert.equal((await list()).find((i) => i.name === "Iron shield"), undefined);

  // Affordable purchase deducts gold and grants item inheriting shop effects in one step.
  assert.ok((await game.call("items@1/buy", { name: "Healing draught", price: 8, count: 1 })).ok);
  assert.deepEqual(messages(), ["Gold -8", "Bought: Healing draught (-8)"]);
  assert.match(JSON.stringify(await status()), /"2\/100"/);
  const bought = (await list()).find((i) => i.name === "Healing draught")!;
  assert.equal(bought.usable, true);
  assert.deepEqual(bought.effects, { heal: "2d4+2" });

  // Selling adds gold and removes sold count atomically.
  assert.ok((await game.call("items@1/sell", { id: "gem", count: 2 })).ok);
  assert.deepEqual(messages(), ["Gold +12", "Sold: Amber shard ×2 (+12)"]);
  assert.match(JSON.stringify(await status()), /"14\/100"/);
  assert.equal((await list()).find((i) => i.id === "gem"), undefined);

  // Bookkeeper attempt to buy an unaffordable shield leaves gold and bag untouched.
  const { judge } = await turn("I try to buy the shield", "Too steep.", { name: "items@1/buy", input: { name: "Iron shield", price: 15 } });
  assert.match(judge, /Currency for trading: Gold/);
  assert.match(judge, /Available to buy:/);
  assert.match(JSON.stringify(await status()), /"14\/100"/);
  assert.equal((await list()).find((i) => i.name === "Iron shield"), undefined);

  // Undo reverts sell atomically (both gold and gem return).
  assert.ok((await game.call("kernel@1/undo", null)).ok); // undo turn
  assert.ok((await game.call("kernel@1/undo", null)).ok); // undo sell
  assert.match(JSON.stringify(await status()), /"2\/100"/);
  assert.equal((await list()).find((i) => i.id === "gem")?.count, 2);

  // Sheet min clamping (min: 5, start: 10, cost: 8) rolls back atomically instead of charging only 5.
  const clamped = await setup({
    "official.sheet": { values: sheetValues },
    "official.items": { currency: { value: "reserve" } },
  });
  const refused = await clamped.game.call("items@1/buy", { name: "Cloak", price: 8 });
  assert.ok(!refused.ok && refused.error.code === "not_allowed");
  assert.match(JSON.stringify(await clamped.status()), /"Reserve","value":"10\/100"/);
  assert.deepEqual(await clamped.list(), []);

  // Without official.sheet, sheet-currency trading fails cleanly with unavailable.
  const noSheet = await setup({ "official.items": { currency: { value: "gold" } } }, { without: ["official.sheet"] });
  const unavailable = await noSheet.game.call("items@1/buy", { name: "Rope", price: 2 });
  assert.ok(!unavailable.ok && unavailable.error.code === "unavailable");
  assert.deepEqual(await noSheet.list(), []);
});

test("trading with an item currency deducts, refuses, restores empty currency, and blocks self-trade", async () => {
  const start: Json = [
    { id: "silver", name: "Silver coin", count: 10 },
    { id: "blade", name: "Short sword", slot: "weapon", price: 7 },
  ];
  const shop: Json = [
    { id: "lantern", name: "Lantern", price: 10, about: "Bright" },
  ];
  const { game, list, messages } = await setup({
    "official.items": { start, shop, currency: { item: "silver" } },
  });

  // Currency item cannot be equipped, bought with itself, or sold for itself.
  assert.equal((await game.call("items@1/equip", { id: "silver" })).ok, false);
  assert.equal((await game.call("items@1/buy", { name: "Silver coin", price: 1 })).ok, false);
  assert.equal((await game.call("items@1/sell", { id: "silver", price: 1 })).ok, false);

  // Refuses unaffordable purchase without partial changes.
  const tooMuch = await game.call("items@1/buy", { name: "Lantern", price: 10, count: 2 });
  assert.ok(!tooMuch.ok && tooMuch.error.code === "not_allowed");
  assert.equal((await list()).find((i) => i.id === "silver")?.count, 10);
  assert.equal((await list()).find((i) => i.name === "Lantern"), undefined);

  // Spend all 10 coins to buy the lantern.
  assert.ok((await game.call("items@1/buy", { name: "Lantern", price: 10 })).ok);
  assert.deepEqual(messages(), ["Bought: Lantern (-10)"]);
  assert.equal((await list()).find((i) => i.id === "silver"), undefined);
  assert.equal((await list()).find((i) => i.name === "Lantern")?.count, 1);

  // Selling the sword restores the currency item cleanly with its original id and name.
  assert.ok((await game.call("items@1/sell", { id: "blade" })).ok);
  assert.deepEqual(messages(), ["Sold: Short sword (+7)"]);
  const coins = (await list()).find((i) => i.id === "silver");
  assert.equal(coins?.name, "Silver coin");
  assert.equal(coins?.count, 7);

  // Without configured currency, buy/sell refuse identically for hidden, unknown, and bag items (no currency guessing).
  const plain = await setup({
    "official.sheet": { values: [{ id: "secret", name: "Trust", start: 9, min: 0, max: 10, hidden: true, person: true, rule: "Secret." }] },
    "official.items": { start: [{ id: "coin", name: "Coin", count: 5 }], shop: [{ id: "bread", name: "Bread", price: 2 }] },
  });
  const rNone = await plain.game.call("items@1/buy", { name: "Bread", price: 2 });
  const rHidden = await plain.game.call("items@1/buy", { name: "Bread", price: 2, currency: "secret" });
  const rUnknown = await plain.game.call("items@1/buy", { name: "Bread", price: 2, currency: "missing" });
  assert.ok(!rNone.ok && !rHidden.ok && !rUnknown.ok);
  assert.deepEqual(rHidden.error, rUnknown.error);
  assert.equal(rNone.error.code, "not_allowed");
  assert.equal((await plain.list()).length, 1);
  // Shop without currency hides Buy buttons so UI never offers guaranteed-failing actions.
  assert.equal((await plain.panel()).some((b) => b.type === "choices" && b.options.some((o) => o.call === "items@1/buy")), false);
});

test("trading blocks hidden currency values, rejects clamped sell overflow and catalog price tampering, strips hidden effects from list, reuses template ids, and applies equipped check modifiers", async () => {
  // 1. Auto-assigned id collision in start is rejected at creation.
  await assert.rejects(
    setup({ "official.items": { start: [{ name: "First" }, { id: "item-1", name: "Second" }] } }),
    { code: "invalid_input", message: /same id/ },
  );

  // 2. Hidden currency value gives the exact same rejection as an unknown currency value.
  const hiddenCur = await setup({
    "official.sheet": { values: [{ id: "secret_gold", name: "Trust", start: 9, min: 0, max: 10, hidden: true, rule: "Hidden." }] },
    "official.items": { currency: { value: "secret_gold" }, shop: [{ id: "apple", name: "Apple", price: 2 }] },
  });
  const unknownCur = await setup({
    "official.items": { currency: { value: "no_such_value" }, shop: [{ id: "apple", name: "Apple", price: 2 }] },
  });
  const hiddenBuy = await hiddenCur.game.call("items@1/buy", { name: "Apple", price: 2 });
  const unknownBuy = await unknownCur.game.call("items@1/buy", { name: "Apple", price: 2 });
  assert.ok(!hiddenBuy.ok && !unknownBuy.ok);
  assert.deepEqual(hiddenBuy.error, unknownBuy.error);
  assert.deepEqual(await hiddenCur.list(), []);

  // 3. Selling verifies full sheet currency payout (partial overflow AND full balance both roll back atomically), and world prices win over caller prices.
  const market = await setup({
    "official.sheet": {
      values: [
        { id: "gold", name: "Gold", start: 9, min: 0, max: 10, rule: "Coins." },
        { id: "secret", name: "Secret", stages: ["stranger", "confidant"], start: 0, hidden: true, rule: "Hidden." },
      ],
    },
    "official.items": {
      currency: { value: "gold", name: "Gold" },
      start: [
        { id: "charm", name: "Charm", price: 4, count: 1, effects: { move: { secret: "confidant" } } },
        { id: "torch", name: "Torch", count: 1 },
      ],
      shop: [{ id: "potion", name: "Potion", price: 10, effects: { heal: 4 } }],
    },
  });
  // items@1/list strips internal change/move effects so hidden stages never leak to players.
  const charmView = (await market.list()).find((i) => i.id === "charm")!;
  assert.equal(charmView.usable, true);
  assert.equal(charmView.effects, undefined);
  // Partial overflow (9 + 4 > 10) rejects and leaves both gold (9) and charm intact!
  const overflow = await market.game.call("items@1/sell", { id: "charm" });
  assert.ok(!overflow.ok && overflow.error.code === "not_allowed");
  assert.match(JSON.stringify(await market.status()), /"9\/10"/);
  assert.equal((await market.list()).some((i) => i.id === "charm"), true);
  // Already-full balance (10/10) also rejects cleanly without losing the item!
  const fullGold = await setup({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 10, rule: "Coins." }] },
    "official.items": { currency: { value: "gold" }, start: [{ id: "pin", name: "Pin", price: 1, count: 1 }] },
  });
  const fullReject = await fullGold.game.call("items@1/sell", { id: "pin" });
  assert.ok(!fullReject.ok && fullReject.error.code === "not_allowed");
  assert.equal((await fullGold.list()).some((i) => i.id === "pin"), true);
  // Catalog price tampering rejected (cannot buy price-10 potion for 1 or sell price-4 charm for 100).
  assert.equal((await market.game.call("items@1/buy", { name: "Potion", price: 1 })).ok, false);
  assert.equal((await market.game.call("items@1/sell", { id: "charm", price: 100 })).ok, false);
  // Depleting torch and re-gaining it reuses template id "torch".
  assert.ok((await market.game.call("items@1/drop", { id: "torch", count: 1 })).ok);
  await market.turn("Find torch", "You find a torch.", { name: "items@1/gain", input: { name: "Torch" } });
  assert.equal((await market.list()).find((i) => i.name === "Torch")?.id, "torch");

  // 4. Item currency starting at 0 creates the stack with configured currency.item id so immediate buy works!
  const barter = await setup({
    "official.items": {
      currency: { item: "coin", name: "Silver" },
      start: [{ id: "ring", name: "Ring", price: 5, count: 1 }],
      shop: [{ id: "cloak", name: "Cloak", price: 4 }],
    },
  });
  assert.ok((await barter.game.call("items@1/sell", { id: "ring" })).ok);
  const silver = (await barter.list()).find((i) => i.id === "coin");
  assert.equal(silver?.name, "Silver");
  assert.equal(silver?.count, 5);
  assert.ok((await barter.game.call("items@1/buy", { name: "Cloak", price: 4 })).ok);
  assert.equal((await barter.list()).find((i) => i.id === "coin")?.count, 1);
  assert.equal((await barter.list()).some((i) => i.name === "Cloak"), true);

  // 5. Equipped item effects.check applies via modifiers@1 and disappears when unequipped!
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins],
    texts: officialTexts,
    random: () => 5 / 20, // rolls 6 on 1d20
  });
  const checkGame = await kernel.create({
    id: "gear-check",
    main: "official.narrator",
    plugins: ["official.narrator", "official.character", "official.items", "official.checks"],
    settings: {
      "official.character": { attributes: [{ id: "str", name: "Strength", base: 10, min: 8, max: 18, formula: "score" }] },
      "official.items": {
        start: [{ id: "gauntlets", name: "Ogre Gauntlets", slot: "hands", equipped: true, effects: { check: { attribute: "str", modifier: 6 } } }],
      },
    },
  });
  await checkGame.resume();
  const equippedRoll = await checkGame.call("check@1/start", { what: "lift gate", kind: "str", difficulty: "normal" });
  assert.ok(equippedRoll.ok && (equippedRoll.value as { outcome: string }).outcome === "success");
  assert.ok((await checkGame.call("items@1/unequip", { id: "gauntlets" })).ok);
  const unequippedRoll = await checkGame.call("check@1/start", { what: "lift gate", kind: "str", difficulty: "normal" });
  assert.ok(unequippedRoll.ok && (unequippedRoll.value as { outcome: string }).outcome === "failure");
});

test("equipment and trading survive restart, second route, save/restore, pack check and CLI", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-c5-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "market");
  await mkdir(worldDir, { recursive: true });
  const gamesDb = join(dir, "games.db");

  const world = {
    title: { en: "Market", zh: "集市" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.items"],
    settings: {
      "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
      "official.sheet": {
        values: {
          file: { en: "values.en.json", zh: "values.zh.json" },
        },
      },
      "official.items": {
        currency: { value: "gold" },
        start: { file: { en: "start.en.json", zh: "start.zh.json" } },
        shop: { file: { en: "shop.en.json", zh: "shop.zh.json" } },
      },
    },
  };
  await writeFile(join(worldDir, "world.json"), JSON.stringify(world));
  await writeFile(join(worldDir, "en.md"), "A quiet market stall.");
  await writeFile(join(worldDir, "zh.md"), "安静的集市摊位。");
  await writeFile(join(worldDir, "values.en.json"), JSON.stringify([
    { id: "hp", name: "Health", start: 12, min: 0, max: 20, health: true, rule: "Wounds." },
    { id: "gold", name: "Gold", start: 12, min: 0, max: 100, rule: "Coins." },
  ]));
  await writeFile(join(worldDir, "values.zh.json"), JSON.stringify([
    { id: "hp", name: "生命", start: 12, min: 0, max: 20, health: true, rule: "伤势。" },
    { id: "gold", name: "金币", start: 12, min: 0, max: 100, rule: "钱币。" },
  ]));
  await writeFile(join(worldDir, "start.en.json"), JSON.stringify([
    { id: "sword", name: "Short sword", slot: "weapon", equipped: true, price: 6, effects: { damage: "1d6" } },
    { id: "tonic", name: "Tonic", count: 1, effects: { heal: 4 } },
  ]));
  await writeFile(join(worldDir, "start.zh.json"), JSON.stringify([
    { id: "sword", name: "短剑", slot: "weapon", equipped: true, price: 6, effects: { damage: "1d6" } },
    { id: "tonic", name: "药剂", count: 1, effects: { heal: 4 } },
  ]));
  await writeFile(join(worldDir, "shop.en.json"), JSON.stringify([
    { id: "shield", name: "Shield", slot: "armor", price: 10, effects: { armor: 2 } },
  ]));
  await writeFile(join(worldDir, "shop.zh.json"), JSON.stringify([
    { id: "shield", name: "盾牌", slot: "armor", price: 10, effects: { armor: 2 } },
  ]));

  // Bilingual pack check succeeds with zero problems.
  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);

  // CLI plays the world and executes panel action #4 (Use Tonic) via numbered choice.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--packs", packsDir, "--games", gamesDb, "--world", "market", "--game", "m1", "--language", "en"],
    { input: "4\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Used: Tonic \(\+4\)/);

  // Reopen after restart, branch into a second route, save and restore.
  const prog1 = await createProgram({ packs: packsDir, games: gamesDb });
  clean.add(() => prog1.close());
  const reopened = await prog1.kernel.open("m1");
  const afterTonicSeq = reopened.steps().at(-1)!.seq;
  assert.equal((await reopened.call("items@1/list", null) as { ok: true; value: ItemView[] }).value.some((i) => i.id === "tonic"), false);

  // Route 1: buy shield and equip it.
  assert.ok((await reopened.call("items@1/buy", { name: "Shield", price: 10 })).ok);
  const shield = ((await reopened.call("items@1/list", null)) as { ok: true; value: ItemView[] }).value.find((i) => i.name === "Shield")!;
  assert.ok((await reopened.call("items@1/equip", { id: shield.id })).ok);
  const route1Seq = reopened.steps().at(-1)!.seq;

  // Route 2: go back to afterTonicSeq and sell sword instead.
  assert.ok((await reopened.call("kernel@1/goto", { step: afterTonicSeq })).ok);
  assert.ok((await reopened.call("items@1/sell", { id: "sword" })).ok);
  assert.equal(((await reopened.call("items@1/list", null)) as { ok: true; value: ItemView[] }).value.length, 0);

  // Switch back to Route 1 and verify shield is still equipped.
  assert.ok((await reopened.call("kernel@1/goto", { step: route1Seq })).ok);
  const route1List = ((await reopened.call("items@1/list", null)) as { ok: true; value: ItemView[] }).value;
  assert.equal(route1List.find((i) => i.name === "Shield")?.equipped, true);

  // Save and restore into a fresh copy.
  const exported = await save(prog1.kernel, "m1");
  const prog2 = await createProgram({ packs: packsDir, games: gamesDb });
  clean.add(() => prog2.close());
  const restored = await restore(prog2.kernel, prog2.packs, exported);
  const restoredList = ((await restored.call("items@1/list", null)) as { ok: true; value: ItemView[] }).value;
  assert.equal(restoredList.find((i) => i.name === "Shield")?.equipped, true);
});

test("simple worlds without equipment look unchanged and disabling official.items keeps the game playable", async () => {
  const { game, panel, turn } = await setup({ "official.items": { start: [{ name: "Letter", about: "Sealed" }] } });
  assert.deepEqual(await panel(), [{ type: "card", title: "Belongings", rows: [{ name: "Letter", value: "Sealed" }] }]);
  assert.ok((await game.call("kernel@1/change", { off: ["official.items"] })).ok);
  assert.deepEqual(await panel(), []);
  const { narrator } = await turn("I walk on", "You keep walking.");
  assert.match(narrator, /No longer true:/);
});

test("item currency matches strictly by configured id, buy validates held/template prices, cross-table id collisions fail, and nameless shop reuses start id for check costs", async () => {
  // 1. Item currency matches configured id strictly, never hitting an earlier item whose name matches currency.name.
  const sameLabel = await setup({
    "official.items": {
      currency: { item: "coin", name: "Silver" },
      start: [
        { id: "ore", name: "Silver", count: 3, price: 5 },
        { id: "coin", name: "Silver coin", count: 20 },
      ],
      shop: [{ id: "torch", name: "Torch", price: 2 }],
    },
  });
  assert.ok((await sameLabel.game.call("items@1/buy", { name: "Torch", price: 2 })).ok);
  let bag = await sameLabel.list();
  assert.equal(bag.find((i) => i.id === "ore")?.count, 3);
  assert.equal(bag.find((i) => i.id === "coin")?.count, 18);
  assert.ok((await sameLabel.game.call("items@1/sell", { id: "ore", count: 1 })).ok);
  bag = await sameLabel.list();
  assert.equal(bag.find((i) => i.id === "ore")?.count, 2);
  assert.equal(bag.find((i) => i.id === "coin")?.count, 23);

  // 2. Passing a dynamic held item id in buy cannot bypass shop or held pricing.
  const priced = await setup({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 20, min: 0, max: 100, rule: "Coins." }] },
    "official.items": {
      currency: { value: "gold" },
      shop: [{ name: "Potion", price: 10, effects: { heal: 4 } }],
    },
  });
  assert.ok((await priced.game.call("items@1/buy", { name: "Potion", price: 10 })).ok);
  const potionId = (await priced.list()).find((i) => i.name === "Potion")!.id;
  const tampered = await priced.game.call("items@1/buy", { name: potionId, price: 1 });
  assert.ok(!tampered.ok && tampered.error.code === "invalid_input");
  assert.equal((await priced.list()).find((i) => i.id === potionId)?.count, 1);
  // Unpriced held item still allows caller-supplied price; already-priced uncatalogued item refuses conflicting price.
  await priced.turn("Find shell", "You find a shell.", { name: "items@1/gain", input: { name: "Shell" } });
  const shellId = (await priced.list()).find((i) => i.name === "Shell")!.id;
  assert.ok((await priced.game.call("items@1/buy", { name: shellId, price: 3 })).ok);
  assert.equal((await priced.game.call("items@1/buy", { name: shellId, price: 1 })).ok, false);

  // 3. Cross-table start/shop id collision pointing to different item names is refused at creation.
  await assert.rejects(
    setup({
      "official.items": {
        start: [{ id: "gem", name: "Ruby", price: 9 }],
        shop: [{ id: "gem", name: "Pebble", price: 1 }],
      },
    }),
    { code: "invalid_input", message: /different starting item/ },
  );
  await assert.rejects(
    setup({
      "official.items": {
        start: [{ name: "Ruby", price: 9 }],
        shop: [{ id: "item-1", name: "Pebble", price: 1 }],
      },
    }),
    { code: "invalid_input", message: /different starting item/ },
  );

  // 4. Nameless shop entry matching a start item reuses start's id so depleted -> re-bought items still trigger check failure costs.
  const delve = await setup(
    {
      "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 100, rule: "Coins." }] },
      "official.items": {
        currency: { value: "gold" },
        start: [{ id: "torch", name: "Torch", count: 1 }],
        shop: [{ name: "Torch", price: 2 }],
      },
      "official.checks": {
        costs: [{ id: "snuff", text: "Your torch gutters out.", item: "torch", count: 1 }],
      },
    },
    { include: ["official.checks"], random: () => 0.05 },
  );
  assert.ok((await delve.game.call("items@1/drop", { id: "torch", count: 1 })).ok);
  assert.equal((await delve.list()).find((i) => i.id === "torch"), undefined);
  assert.ok((await delve.game.call("items@1/buy", { name: "Torch", price: 2 })).ok);
  assert.equal((await delve.list()).find((i) => i.name === "Torch")?.id, "torch");
  // Failed check (roll 2 vs target 11) deducts the re-bought torch via cost item id "torch".
  assert.ok((await delve.game.call("check@1/start", { what: "Cross the slick ledge", difficulty: "normal" })).ok);
  assert.equal((await delve.list()).find((i) => i.id === "torch"), undefined);
});

test("same-step plot item rewards survive items@1/use, buy, and sell with undo and save/restore", async () => {
  // 1. items@1/use raises score 0->1 -> plot grants Key -> Pill is consumed and Key stays in bag (including undo & restore).
  const useCase = await setup(
    {
      "official.sheet": { values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "Score." }] },
      "official.items": { start: [{ id: "pill", name: "Pill", usable: true, count: 1, effects: { change: { score: 1 } } }] },
      "official.plot": {
        points: [{ id: "q1", quest: "Trial", goal: "Raise score", if: { score: { min: 1 } }, rewards: [{ item: "Key", about: "Opens the gate." }] }],
      },
    },
    { include: ["official.plot"] },
  );
  assert.ok((await useCase.game.call("items@1/use", { id: "pill", count: 1 })).ok);
  assert.deepEqual((await useCase.list()).map((i) => `${i.name}:${i.count}`), ["Key:1"]);

  // Save/restore keeps both completed quest and Key in inventory.
  const useRestored = await useCase.kernel.restore("g-use-copy", await useCase.kernel.save("g"));
  const restoredUseItems = await useRestored.call("items@1/list", null);
  assert.ok(restoredUseItems.ok);
  assert.deepEqual((restoredUseItems.value as ItemView[]).map((i) => `${i.name}:${i.count}`), ["Key:1"]);
  const restoredUseQuests = await useRestored.call("plot@1/search", { status: "done" });
  assert.ok(restoredUseQuests.ok);
  assert.equal((restoredUseQuests.value as unknown[]).length, 1);

  // Undo restores Pill, removes Key, and reopens the quest.
  assert.ok((await useCase.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await useCase.list()).map((i) => `${i.name}:${i.count}`), ["Pill:1"]);
  const undoneQuests = await useCase.game.call("plot@1/search", { status: "open" });
  assert.ok(undoneQuests.ok && (undoneQuests.value as unknown[]).length === 1);

  // 2. items@1/buy spending value currency triggers plot reward Key -> both bought item and Key stay in bag.
  const buyCase = await setup(
    {
      "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 100, rule: "Coins." }] },
      "official.items": { currency: { value: "gold" }, shop: [{ id: "rope", name: "Rope", price: 5 }] },
      "official.plot": {
        points: [{ id: "q-buy", quest: "Spender", goal: "Spend gold", if: { gold: { max: 5 } }, rewards: [{ item: "Key" }] }],
      },
    },
    { include: ["official.plot"] },
  );
  assert.ok((await buyCase.game.call("items@1/buy", { name: "Rope", price: 5, count: 1 })).ok);
  assert.deepEqual((await buyCase.list()).map((i) => i.name).sort(), ["Key", "Rope"]);
  const buyRestored = await buyCase.kernel.restore("g-buy-copy", await buyCase.kernel.save("g"));
  const restoredBuyItems = await buyRestored.call("items@1/list", null);
  assert.ok(restoredBuyItems.ok);
  assert.deepEqual((restoredBuyItems.value as ItemView[]).map((i) => i.name).sort(), ["Key", "Rope"]);
  assert.ok((await buyCase.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await buyCase.list(), []);

  // 3. items@1/sell earning value currency triggers plot reward Key -> sold item removed and Key stays in bag.
  const sellCase = await setup(
    {
      "official.sheet": { values: [{ id: "gold", name: "Gold", start: 0, min: 0, max: 100, rule: "Coins." }] },
      "official.items": { currency: { value: "gold" }, start: [{ id: "gem", name: "Gem", price: 6, count: 1 }] },
      "official.plot": {
        points: [{ id: "q-sell", quest: "Merchant", goal: "Earn gold", if: { gold: { min: 6 } }, rewards: [{ item: "Key" }] }],
      },
    },
    { include: ["official.plot"] },
  );
  assert.ok((await sellCase.game.call("items@1/sell", { id: "gem", count: 1 })).ok);
  assert.deepEqual((await sellCase.list()).map((i) => i.name), ["Key"]);
  const sellRestored = await sellCase.kernel.restore("g-sell-copy", await sellCase.kernel.save("g"));
  const restoredSellItems = await sellRestored.call("items@1/list", null);
  assert.ok(restoredSellItems.ok);
  assert.deepEqual((restoredSellItems.value as ItemView[]).map((i) => i.name), ["Key"]);
  assert.ok((await sellCase.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await sellCase.list()).map((i) => i.name), ["Gem"]);

  // 4. Same-currency cashback/rebate reward during buy/sell succeeds without false clamp rejection, while true min/max clamps still fail.
  const rebate = await setup(
    {
      "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 12, rule: "Coins." }] },
      "official.items": {
        currency: { value: "gold" },
        shop: [{ id: "rope", name: "Rope", price: 5 }],
        start: [{ id: "relic", name: "Relic", price: 8, count: 1 }],
      },
      "official.plot": {
        points: [
          {
            id: "rebate-q",
            quest: "Rebate",
            goal: "Buy gear",
            if: { gold: { max: 5 } },
            rewards: [{ item: "Key" }, { value: "gold", by: 1 }],
          },
        ],
      },
    },
    { include: ["official.plot"] },
  );
  // 10 -> 5 triggers rebate (+1 gold -> 6) and Key; final bag has Key + Rope and balance is 6/12.
  assert.ok((await rebate.game.call("items@1/buy", { name: "Rope", price: 5, count: 1 })).ok);
  assert.deepEqual((await rebate.list()).map((i) => i.name).sort(), ["Key", "Relic", "Rope"]);
  assert.match(JSON.stringify(await rebate.status()), /"6\/12"/);
  // Selling Relic (+8 -> 14 > max 12) STILL rejects cleanly without losing Relic.
  const clampReject = await rebate.game.call("items@1/sell", { id: "relic", count: 1 });
  assert.equal(clampReject.ok, false);
  assert.equal(clampReject.error.code, "not_allowed");
  assert.equal((await rebate.list()).some((i) => i.id === "relic"), true);
});
