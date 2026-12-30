import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { defineContract, definePlugin, every, fail, type Json } from "#kernel";
import { items, type ItemView } from "#contracts/items";
import { signals } from "#contracts/watch";
import { createPluginHarness } from "./plugin-harness.ts";

const gearRead = defineContract("gear-read@1", {
  methods: { equipped: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] } },
});

async function itemHarness(
  settings: Record<string, Record<string, Json>>,
  opts: { without?: string[]; include?: string[]; extra?: ReturnType<typeof definePlugin>[]; randoms?: number[] } = {},
) {
  const without = new Set(opts.without ?? []);
  const plugins = [...new Set([
    ...["official.narrator", "official.bookkeeper", "official.sheet", "official.items"].filter((id) => !without.has(id)),
    ...(opts.include ?? []),
    ...(opts.extra ?? []).map((p) => p.id),
  ])];
  const h = await createPluginHarness({ "official.sheet": { values: [] }, ...settings }, { plugins, extraPlugins: opts.extra, randoms: opts.randoms });
  const list = async (target = h.game) => {
    const res = await target.call("items@1/list", null);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as ItemView[];
  };
  const panel = async (lang = "en", target = h.game) =>
    (await h.viewsOf(target, lang, "panel")).filter((v) => v.plugin === "official.items").map((v) => v.block);
  const status = async (target = h.game) => (await h.viewsOf(target, "en", "status")).map((v) => v.block);
  const stepMsgs = (lang = "en") => h.game.steps().at(-1)!.shows.map((s) => h.game.render(s, lang)).map((b) => (b.type === "text" ? b.text : ""));
  return { ...h, list, panel, status, stepMsgs };
}

test("equip/unequip, use, drop, validation, missing providers, and undo work atomically", async () => {
  // Invalid starting equipment & cross-table id collisions are refused.
  for (const [bad, re] of [
    [{ start: [{ id: "a", name: "Blade", slot: "weapon", equipped: true }, { id: "b", name: "Spear", slot: "weapon", equipped: true }] }, /same slot/],
    [{ start: [{ id: "dup", name: "A" }, { id: "dup", name: "B" }] }, /same id/],
    [{ start: [{ name: "First" }, { id: "item-1", name: "Second" }] }, /same id/],
    [{ start: [{ id: "gem", name: "Ruby", price: 9 }], shop: [{ id: "gem", name: "Pebble", price: 1 }] }, /different starting item/],
    [{ start: [{ name: "Ruby", price: 9 }], shop: [{ id: "item-1", name: "Pebble", price: 1 }] }, /different starting item/],
    [{ start: [{ id: "torch", name: "Torch" }], shop: [{ name: "Torch", price: 2 }, { id: "torch", name: "Torch", price: 8 }] }, /same id/],
  ] as [Record<string, Json>, RegExp][]) {
    await assert.rejects(itemHarness({ "official.items": bad }), { code: "invalid_input", message: re });
  }

  // Equip/unequip slot replacement, en/zh notices, plugin queries, views, narrator/judge facts, and undo.
  const reader = definePlugin({ id: "test.reader", uses: { items: every(items) } }).provide(gearRead, {
    async equipped(_, ctx) {
      return ((await ctx.use.items[0]?.list(null)) ?? []).filter((i) => i.equipped).map((i) => `${i.id}:${i.effects?.damage ?? i.effects?.armor ?? "none"}`);
    },
  });
  const eq = await itemHarness({
    "official.items": {
      start: [
        { id: "sword", name: "Short sword", about: "Light", slot: "weapon", equipped: true, effects: { damage: "1d6" } },
        { id: "axe", name: "Iron axe", about: "Heavy", slot: "weapon", effects: { damage: "1d8" } },
        { id: "jerkin", name: "Leather jerkin", slot: "armor", equipped: true, effects: { armor: 1 } },
        { id: "jacket", name: "Watch coat", equipped: true },
      ],
    },
  }, { extra: [reader] });
  assert.deepEqual(await eq.game.call("gear-read@1/equipped", null), { ok: true, value: ["sword:1d6", "jerkin:1", "jacket:none"] });
  assert.ok((await eq.game.call("items@1/equip", { id: "axe" })).ok);
  assert.deepEqual(eq.stepMsgs(), ["Unequipped: Short sword", "Equipped: Iron axe"]);
  assert.deepEqual(eq.stepMsgs("zh"), ["\u5df2\u5378\u4e0b\uff1aShort sword", "\u5df2\u88c5\u5907\uff1aIron axe"]);
  assert.equal((await eq.game.call("items@1/equip", { id: "axe", slot: "armor" })).ok, false);
  assert.equal((await eq.game.call("items@1/equip", { id: "axe" })).ok, false);
  assert.ok((await eq.game.call("items@1/unequip", { id: "jacket" })).ok);
  assert.equal((await eq.game.call("items@1/unequip", { id: "jacket" })).ok, false);
  const eqViews = await eq.panel();
  assert.equal(eqViews[0]?.type === "card" && eqViews[0].title, "Equipped");
  assert.equal(eqViews[1]?.type === "card" && eqViews[1].title, "Backpack");
  const t = await eq.turn("Ready axe", "Hefted.", { name: "items@1/gain", input: { name: "Iron helm", slot: "head" } });
  assert.match(t.narrator, /Iron axe \[equipped: weapon\] \(Heavy\)/);
  assert.match(t.judge, /- sword: Short sword \[slot: weapon\]/);
  assert.match(t.judge, /Trading is disabled/);
  const helm = (await eq.list()).find((i) => i.name === "Iron helm")!;
  await eq.turn("Wear helm", "Fits.", { name: "items@1/equip", input: { id: helm.id } });
  assert.equal((await eq.list()).find((i) => i.id === helm.id)?.equipped, true);
  assert.ok((await eq.game.call("kernel@1/undo", null)).ok);
  assert.equal((await eq.list()).find((i) => i.id === helm.id)?.equipped, false);

  // Use consumables (heal, change+move, rollback on forward stage, non-usable/over-count refusal, stackable form) & drop.
  const us = await itemHarness({
    "official.sheet": {
      values: [
        { id: "hp", name: "Health", start: 10, min: 0, max: 20, health: true, rule: "Wounds." },
        { id: "stamina", name: "Stamina", start: 4, min: 0, max: 10, rule: "Effort." },
        { id: "status", name: "Condition", stages: ["poisoned", "clear"], start: 0, forward: true, rule: "Cure." },
      ],
    },
    "official.items": {
      start: [
        { id: "potion", name: "Healing draught", count: 2, effects: { heal: "2d4+2" } },
        { id: "tonic", name: "Antidote", count: 1, effects: { change: { stamina: 3 }, move: { status: "clear" } } },
        { id: "bad", name: "Broken vial", count: 1, effects: { move: { status: "poisoned" } } },
        { id: "ration", name: "Rations", count: 2, usable: true },
        { id: "dagger", name: "Dagger", count: 2, slot: "weapon", equipped: true },
      ],
    },
  });
  const useForm = (await us.panel()).find((b) => b.type === "form" && b.call === "items@1/use");
  assert.ok(useForm?.type === "form" && useForm.inline);
  assert.deepEqual(await us.game.call("items@1/use", { id: "potion", count: 1 }), { ok: true, value: { name: "Healing draught", healed: 8 } });
  assert.ok((await us.game.call("items@1/use", { id: "tonic" })).ok);
  assert.match(JSON.stringify(await us.status()), /"18\/20".*"7\/10".*"clear"/);
  assert.equal((await us.game.call("items@1/use", { id: "bad" })).ok, false);
  assert.equal((await us.list()).find((i) => i.id === "bad")?.count, 1);
  assert.deepEqual(await us.game.call("items@1/use", { id: "ration", count: 2 }), { ok: true, value: { name: "Rations" } });
  assert.equal((await us.game.call("items@1/use", { id: "dagger" })).ok, false);
  assert.equal((await us.game.call("items@1/use", { id: "potion", count: 5 })).ok, false);
  // Pure-heal item refused at full HP; non-equippable item refused by equip.
  assert.equal((await us.game.call("items@1/equip", { id: "ration" })).ok, false);
  assert.ok((await us.game.call("items@1/use", { id: "potion", count: 1 })).ok);
  assert.equal((await us.game.call("items@1/use", { id: "potion", count: 1 })).ok, false);
  assert.ok((await us.game.call("kernel@1/undo", null)).ok);
  assert.ok((await us.game.call("kernel@1/undo", null)).ok);
  assert.equal((await us.list()).find((i) => i.id === "ration")?.count, 2);

  assert.equal((await us.game.call("items@1/drop", { id: "missing", count: 1 })).ok, false);
  assert.equal((await us.game.call("items@1/drop", { id: "dagger", count: 3 })).ok, false);
  assert.ok((await us.game.call("items@1/drop", { id: "dagger", count: 1 })).ok);
  assert.equal((await us.list()).find((i) => i.id === "dagger")?.equipped, true);
  assert.ok((await us.game.call("items@1/drop", { id: "dagger", count: 1 })).ok);
  assert.equal((await us.list()).find((i) => i.id === "dagger"), undefined);
  assert.ok((await us.game.call("kernel@1/undo", null)).ok);
  assert.equal((await us.list()).find((i) => i.id === "dagger")?.count, 1);

  // Missing sheet / health refuses effect consumables without consuming; plain usable still works.
  const noSheet = await itemHarness({
    "official.items": { start: [{ id: "ration", name: "Rations", count: 1, usable: true }, { id: "pot", name: "Pot", count: 1, effects: { heal: 5 } }] },
  }, { without: ["official.sheet"] });
  assert.ok((await noSheet.game.call("items@1/use", { id: "ration" })).ok);
  const badPot = await noSheet.game.call("items@1/use", { id: "pot" });
  assert.ok(!badPot.ok && badPot.error.code === "unavailable");
  assert.equal((await noSheet.list())[0]?.count, 1);
  const noHealth = await itemHarness({
    "official.sheet": { values: [{ id: "stamina", name: "Stamina", start: 4, min: 0, max: 10, rule: "E." }] },
    "official.items": { start: [{ id: "pot", name: "Pot", count: 2, effects: { heal: 4, change: { stamina: 2 } } }] },
  });
  assert.equal((await noHealth.game.call("items@1/use", { id: "pot" })).ok, false);
  assert.equal((await noHealth.list())[0]?.count, 2);
});

test("declared antidotes clear only matching player watches and roll back with the inventory on a listener failure", async () => {
  let reject = true;
  const listener = definePlugin({ id: "test.cure" }).provide(signals, {
    async changed(ev) { if (reject && ev.kind === "cleared") throw fail("unavailable", "Try later"); return null; },
  });
  const h = await itemHarness({
    "official.items": { start: [{ id: "dose", name: "Antidote", effects: { clears: ["venom", "npc"] } }] },
    "official.watch": { autoReview: false, initial: [
      { id: "venom", target: "player", state: "Poisoned" },
      { id: "npc", target: "Mio", state: "Also poisoned" },
    ] },
  }, { include: ["official.watch"], extra: [listener] });
  const use = () => h.game.call("items@1/use", { id: "dose" });
  const statuses = () => h.game.call("watch@1/list", {});
  const start = await statuses();
  const rejected = await use();
  assert.ok(!rejected.ok && rejected.error.code === "unavailable");
  assert.equal((await h.list()).length, 1);
  assert.deepEqual(await statuses(), start);
  reject = false;
  assert.ok((await use()).ok);
  assert.deepEqual(await h.list(), []);
  assert.deepEqual(await statuses(), await h.game.call("watch@1/list", { target: "Mio" }));
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await statuses(), start);
  assert.equal((await h.list()).length, 1);
});

test("trading enforces currency bounds, secrecy, price integrity, id reuse, item currency, and equipped check modifiers", async () => {
  // 1. Sheet currency: Shop/Buy/Sell/Drop forms in en/zh, unaffordable refusal, atomic buy/sell/undo, min-clamp & no-sheet refusal.
  const tr = await itemHarness({
    "official.sheet": {
      values: [
        { id: "gold", name: "Gold", start: 10, min: 0, max: 100, rule: "Money." },
        { id: "reserve", name: "Reserve", start: 10, min: 5, max: 100, rule: "Min 5." },
      ],
    },
    "official.items": {
      currency: { value: "gold", name: "Gold" },
      start: [{ id: "gem", name: "Amber shard", price: 6, count: 2 }],
      shop: [
        { id: "potion", name: "Healing draught", price: 8, effects: { heal: "2d4+2" } },
        { id: "shield", name: "Iron shield", slot: "armor", price: 15, effects: { armor: 2 } },
      ],
    },
  });
  const trPanel = await tr.panel("en");
  assert.ok(trPanel.some((b) => b.type === "card" && b.title === "Shop"));
  assert.ok(trPanel.some((b) => b.type === "form" && b.call === "items@1/buy"));
  assert.ok(trPanel.some((b) => b.type === "form" && b.call === "items@1/sell"));
  assert.ok((await tr.panel("zh")).some((b) => b.type === "card" && b.title === "\u5546\u5e97"));

  const before = tr.game.steps().length;
  assert.equal((await tr.game.call("items@1/buy", { name: "Iron shield", price: 15, count: 1 })).ok, false);
  assert.equal(tr.game.steps().length, before);
  assert.ok((await tr.game.call("items@1/buy", { name: "Healing draught", price: 8, count: 1 })).ok);
  assert.equal((await tr.list()).find((i) => i.name === "Healing draught")?.usable, true);
  const afterBuyTurn = await tr.turn("Check pack", "The draught sits in your pack.");
  assert.match(afterBuyTurn.judge, /Already applied by direct player UI\/CLI actions[\s\S]*- bought Healing draught x1 \(-8\)/);
  const nextTurn = await tr.turn("Walk on", "You head down the lane.");
  assert.doesNotMatch(nextTurn.judge, /bought Healing draught/);
  assert.ok((await tr.game.call("kernel@1/undo", null)).ok);
  assert.ok((await tr.game.call("kernel@1/undo", null)).ok);
  assert.ok((await tr.game.call("items@1/sell", { id: "gem", count: 2 })).ok);
  assert.match(JSON.stringify(await tr.status()), /"14\/100"/);
  assert.ok((await tr.game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await tr.status()), /"2\/100"/);

  const clamped = await itemHarness({ "official.sheet": { values: [{ id: "reserve", name: "Reserve", start: 10, min: 5, max: 100, rule: "Min 5." }] }, "official.items": { currency: { value: "reserve" } } });
  assert.equal((await clamped.game.call("items@1/buy", { name: "Cloak", price: 8 })).ok, false);
  assert.deepEqual(await clamped.list(), []);
  const noSh = await itemHarness({ "official.items": { currency: { value: "gold" } } }, { without: ["official.sheet"] });
  assert.equal((await noSh.game.call("items@1/buy", { name: "Rope", price: 2 })).ok, false);

  // 2. Hidden currency matches unknown currency error; sell overflow & price tampering rejected; internal effects stripped; template id reused.
  const hidCur = await itemHarness({ "official.sheet": { values: [{ id: "sec", name: "Trust", start: 9, min: 0, max: 10, hidden: true, rule: "H." }] }, "official.items": { currency: { value: "sec" }, shop: [{ id: "apple", name: "Apple", price: 2 }] } });
  const unkCur = await itemHarness({ "official.items": { currency: { value: "missing" }, shop: [{ id: "apple", name: "Apple", price: 2 }] } });
  const hb = await hidCur.game.call("items@1/buy", { name: "Apple", price: 2 });
  const ub = await unkCur.game.call("items@1/buy", { name: "Apple", price: 2 });
  assert.ok(!hb.ok && !ub.ok);
  assert.deepEqual(hb.error, ub.error);

  const mkt = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 9, min: 0, max: 10, rule: "C." }, { id: "sec", name: "Secret", stages: ["a", "b"], start: 0, hidden: true, rule: "H." }] },
    "official.items": {
      currency: { value: "gold", name: "Gold" },
      start: [{ id: "charm", name: "Charm", price: 4, count: 1, effects: { move: { sec: "b" } } }, { id: "torch", name: "Torch", count: 1 }],
      shop: [{ name: "Potion", price: 10, effects: { heal: 4 } }, { name: "Torch", price: 2 }],
    },
    "official.checks": { costs: [{ id: "snuff", text: "Torch out.", item: "torch", count: 1 }] },
  }, { include: ["official.checks"], randoms: [0.05] });
  assert.equal((await mkt.list()).find((i) => i.id === "charm")?.effects, undefined);
  assert.equal((await mkt.game.call("items@1/sell", { id: "charm" })).ok, false);
  assert.equal((await mkt.game.call("items@1/buy", { name: "Potion", price: 1 })).ok, false);
  assert.equal((await mkt.game.call("items@1/sell", { id: "charm", price: 100 })).ok, false);
  // Nameless shop entry reuses start id "torch" so re-bought torch pays check failure cost; unlisted buy refused for player.
  assert.equal((await mkt.game.call("items@1/buy", { name: "Ghost blade", price: 1 })).ok, false);
  assert.ok((await mkt.game.call("items@1/drop", { id: "torch", count: 1 })).ok);
  assert.ok((await mkt.game.call("items@1/buy", { name: "Torch", price: 2 })).ok);
  assert.equal((await mkt.list()).find((i) => i.name === "Torch")?.id, "torch");
  await mkt.turn("Cross ledge", "You slip.", { name: "check@1/attempt", input: { what: "Cross ledge", difficulty: "normal" } });
  assert.equal((await mkt.list()).find((i) => i.id === "torch"), undefined);

  // shopPlaces hides shop & blocks player buy/sell away from allowed places; active combat locks player item mutations; unpriced item cannot be sold by player.
  const loc = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 20, min: 0, max: 100, rule: "G." }] },
    "official.scene": { places: [{ id: "tavern", name: "Tavern" }, { id: "crypt", name: "Crypt" }], start: { place: "crypt" } },
    "official.items": {
      currency: { value: "gold" },
      shopPlaces: ["tavern"],
      start: [{ id: "key", name: "Rusty key" }, { id: "sword", name: "Sword", slot: "weapon", price: 5 }],
      shop: [{ id: "rope", name: "Rope", price: 3 }],
    },
  }, { include: ["official.scene", "official.combat"] });
  assert.equal((await loc.panel()).some((b) => b.type === "card" && b.title === "Shop"), false);
  const awayTurn = await loc.turn("Look around", "Cold stone.");
  assert.doesNotMatch(awayTurn.narrator, /Available to buy here/);
  assert.equal((await loc.game.call("items@1/buy", { name: "Rope", price: 3 })).ok, false);
  assert.equal((await loc.game.call("items@1/sell", { id: "sword", price: 5 })).ok, false);
  assert.ok((await loc.game.call("scene@1/move", { place: "tavern" })).ok);
  assert.ok((await loc.panel()).some((b) => b.type === "card" && b.title === "Shop"));
  const shopTurn = await loc.turn("Ask prices", "Innkeeper nods.");
  assert.match(shopTurn.narrator, /Available to buy here \(use these exact prices\): Rope \(3\)/);
  assert.doesNotMatch(shopTurn.judge, /Trading is disabled/);
  assert.equal((await loc.game.call("items@1/sell", { id: "key", price: 5 })).ok, false);
  assert.ok((await loc.game.call("items@1/buy", { name: "Rope", price: 3 })).ok);
  await loc.turn("Fight!", "Guard draws steel!", { name: "combat@1/start", input: { enemy: "Guard", hp: 8, attack: 2 } });
  for (const [m, inp] of [["items@1/equip", { id: "sword" }], ["items@1/drop", { id: "key", count: 1 }], ["items@1/buy", { name: "Rope", price: 3 }], ["items@1/sell", { id: "sword" }]] as [string, Json][]) {
    const r = await loc.game.call(m, inp);
    assert.equal(!r.ok && r.error.code, "not_allowed", m);
  }

  // 3. Item currency matches configured id strictly (not same-named ore), blocks self-trade/drop, restores empty stack, and hides Buy when unconfigured.
  const ic = await itemHarness({
    "official.items": {
      currency: { item: "coin", name: "Silver" },
      start: [{ id: "ore", name: "Silver", count: 3, price: 5 }, { id: "coin", name: "Silver coin", count: 10 }],
      shop: [{ id: "lantern", name: "Lantern", price: 10 }],
    },
  });
  assert.equal((await ic.game.call("items@1/equip", { id: "coin" })).ok, false);
  assert.equal((await ic.game.call("items@1/drop", { id: "coin", count: 1 })).ok, false);
  assert.equal((await ic.game.call("items@1/buy", { name: "Silver coin", price: 1 })).ok, false);
  assert.equal((await ic.game.call("items@1/sell", { id: "coin", price: 1 })).ok, false);
  assert.equal((await ic.game.call("items@1/buy", { name: "Lantern", price: 10, count: 2 })).ok, false);
  assert.ok((await ic.game.call("items@1/buy", { name: "Lantern", price: 10 })).ok);
  assert.equal((await ic.list()).find((i) => i.id === "coin"), undefined);
  assert.equal((await ic.list()).find((i) => i.id === "ore")?.count, 3);
  assert.ok((await ic.game.call("items@1/sell", { id: "ore", count: 1 })).ok);
  assert.equal((await ic.list()).find((i) => i.id === "coin")?.count, 5);

  const noCur = await itemHarness({ "official.items": { start: [{ id: "coin", name: "Coin", count: 5 }], shop: [{ id: "bread", name: "Bread", price: 2 }] } });
  assert.equal((await noCur.game.call("items@1/buy", { name: "Bread", price: 2 })).ok, false);
  assert.equal((await noCur.panel()).some((b) => b.type === "choices" && b.options.some((o) => o.call === "items@1/buy")), false);

  // Duplicate-named shop entries disambiguate by id and reject ambiguous name; unpriced start item never borrows another id's shop price; 101 items chunk cleanly.
  const dupShop = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 20, min: 0, max: 100, rule: "G." }] },
    "official.items": {
      currency: { value: "gold" },
      shop: [{ id: "torch-cheap", name: "Torch", price: 2 }, { id: "torch-fine", name: "Torch", price: 8 }],
      start: [{ id: "old-torch", name: "Torch" }, ...Array.from({ length: 100 }, (_, i) => ({ id: `it-${i + 1}`, name: `Item ${i + 1}`, usable: true, price: 1 }))],
    },
  });
  const ambig = await dupShop.game.call("items@1/buy", { name: "Torch" });
  assert.equal(!ambig.ok && ambig.error.code, "conflict");
  assert.equal((await dupShop.game.call("items@1/sell", { id: "old-torch" })).ok, false);
  assert.ok((await dupShop.game.call("items@1/buy", { name: "torch-fine" })).ok);
  assert.equal((await dupShop.list()).find((i) => i.id === "torch-fine")?.price, 8);
  assert.match(JSON.stringify(await dupShop.status()), /"12\/100"/);
  const dropForms = (await dupShop.panel()).filter((b) => b.type === "form" && b.call === "items@1/drop");
  assert.equal(dropForms.length, 2);
  assert.equal(dropForms[1]?.type === "form" && dropForms[1].fields[0]?.kind === "select" && dropForms[1].fields[0].options.some((o) => o.value === "it-100"), true);

  // droppable: false blocks player drop & sell and hides item from drop/sell forms while still allowing narrative items@1/lose.
  const keyBag = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 100, rule: "G." }] },
    "official.items": {
      currency: { value: "gold" },
      start: [{ id: "master-key", name: "Master key", droppable: false, price: 5 }, { id: "apple", name: "Apple", price: 1 }],
    },
  });
  const badDrop = await keyBag.game.call("items@1/drop", { id: "master-key", count: 1 });
  const badSell = await keyBag.game.call("items@1/sell", { id: "master-key", count: 1 });
  assert.equal(!badDrop.ok && badDrop.error.code, "not_allowed");
  assert.equal(!badSell.ok && badSell.error.code, "not_allowed");
  const keyForms = (await keyBag.panel()).filter((b) => b.type === "form" && (b.call === "items@1/drop" || b.call === "items@1/sell"));
  assert.equal(keyForms.some((f) => f.type === "form" && f.fields[0]?.kind === "select" && f.fields[0].options.some((o) => o.value === "master-key")), false);
  await keyBag.turn("Confiscated", "Guard takes the key.", { name: "items@1/lose", input: { id: "master-key", count: 1 } });
  assert.equal((await keyBag.list()).some((i) => i.id === "master-key"), false);
  await keyBag.turn("Recovered", "You find the key again.", { name: "items@1/gain", input: { name: "Master key" } });
  assert.equal((await keyBag.game.call("items@1/drop", { id: "master-key", count: 1 })).ok, false);

  // 4. Equipped effects.check applies via modifiers@1 and disappears on unequip.
  const gc = await itemHarness({
    "official.character": { attributes: [{ id: "str", name: "Strength", base: 10, min: 8, max: 18, formula: "score" }] },
    "official.items": { start: [{ id: "gauntlets", name: "Ogre Gauntlets", slot: "hands", equipped: true, effects: { check: { attribute: "str", modifier: 6 } } }] },
  }, { include: ["official.character", "official.checks"], randoms: [5 / 20, 5 / 20] });
  const r1 = await gc.turn("Lift gate", "You strain.", { name: "check@1/attempt", input: { what: "lift gate", kind: "str", difficulty: "normal" } });
  assert.match(JSON.stringify(r1.added[1]!.call.input), /"outcome":"success"/);
  assert.ok((await gc.game.call("items@1/unequip", { id: "gauntlets" })).ok);
  const r2 = await gc.turn("Lift gate again", "Heavy.", { name: "check@1/attempt", input: { what: "lift gate", kind: "str", difficulty: "normal" } });
  assert.match(JSON.stringify(r2.added[1]!.call.input), /"outcome":"failure"/);
});

test("same-step plot item rewards survive use/buy/sell/rebate with undo and restore, and simple worlds degrade cleanly", async () => {
  // 1. items@1/use triggers plot reward Key -> Pill consumed, Key kept; restore & undo consistent.
  const u = await itemHarness({
    "official.sheet": { values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "S." }] },
    "official.items": { start: [{ id: "pill", name: "Pill", usable: true, count: 1, effects: { change: { score: 1 } } }] },
    "official.plot": { points: [{ id: "q1", quest: "Trial", goal: "Raise", if: { score: { min: 1 } }, rewards: [{ item: "Key" }] }] },
  }, { include: ["official.plot"] });
  assert.ok((await u.game.call("items@1/use", { id: "pill", count: 1 })).ok);
  assert.deepEqual((await u.list()).map((i) => i.name), ["Key"]);
  assert.deepEqual((await u.list(await u.roundTrip("u-copy"))).map((i) => i.name), ["Key"]);
  assert.ok((await u.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await u.list()).map((i) => i.name), ["Pill"]);

  // 2. items@1/buy with same-currency cashback rebate (+1 gold) + Key succeeds while true max clamp on sell still rejects.
  const reb = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 10, min: 0, max: 12, rule: "C." }] },
    "official.items": { currency: { value: "gold" }, shop: [{ id: "rope", name: "Rope", price: 5 }], start: [{ id: "relic", name: "Relic", price: 8, count: 1 }] },
    "official.plot": { points: [{ id: "rebate", quest: "Rebate", goal: "Buy", if: { gold: { max: 5 } }, rewards: [{ item: "Key" }, { value: "gold", by: 1 }] }] },
  }, { include: ["official.plot"] });
  assert.ok((await reb.game.call("items@1/buy", { name: "Rope", price: 5, count: 1 })).ok);
  assert.deepEqual((await reb.list()).map((i) => i.name).sort(), ["Key", "Relic", "Rope"]);
  assert.match(JSON.stringify(await reb.status()), /"6\/12"/);
  assert.equal((await reb.game.call("items@1/sell", { id: "relic", count: 1 })).ok, false);
  assert.ok((await reb.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await reb.list()).map((i) => i.name), ["Relic"]);

  // 3. items@1/sell triggers plot reward Key -> Gem removed, Key kept.
  const sl = await itemHarness({
    "official.sheet": { values: [{ id: "gold", name: "Gold", start: 0, min: 0, max: 100, rule: "C." }] },
    "official.items": { currency: { value: "gold" }, start: [{ id: "gem", name: "Gem", price: 6, count: 1 }] },
    "official.plot": { points: [{ id: "q-s", quest: "Merchant", goal: "Earn", if: { gold: { min: 6 } }, rewards: [{ item: "Key" }] }] },
  }, { include: ["official.plot"] });
  assert.ok((await sl.game.call("items@1/sell", { id: "gem", count: 1 })).ok);
  assert.deepEqual((await sl.list()).map((i) => i.name), ["Key"]);
  assert.ok((await sl.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await sl.list()).map((i) => i.name), ["Gem"]);

  // 4. Simple world unchanged & disabling official.items keeps game playable.
  const simple = await itemHarness({ "official.items": { start: [{ name: "Letter", about: "Sealed" }] } });
  assert.deepEqual(await simple.panel(), [{ type: "card", title: "Belongings", rows: [{ name: "Letter", value: "Sealed" }] }]);
  assert.ok((await simple.game.call("kernel@1/change", { off: ["official.items"] })).ok);
  assert.deepEqual(await simple.panel(), []);
  assert.match((await simple.turn("Walk on", "Still walking.")).narrator, /No longer true:/);
});
