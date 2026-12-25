import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Json } from "#kernel";
import { items, type ItemView } from "#contracts/items";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

const gearRead = defineContract("gear-read@1", {
  methods: {
    equipped: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] },
  },
});

async function setup(
  settings: Record<string, Record<string, Json>>,
  options: { random?: () => number; without?: string[]; extra?: ReturnType<typeof definePlugin>[] } = {},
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
  const allPlugins = [...plugins, ...extra.map((p) => p.id)];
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
  return { game, list, panel, status, messages, turn };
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

  const choices = (await panel()).find((b) => b.type === "choices");
  assert.ok(choices && choices.type === "choices");
  assert.ok(choices.options.some((o) => o.call === "items@1/use" && JSON.stringify(o.input) === '{"id":"potion","count":1}'));
  assert.ok(choices.options.some((o) => o.call === "items@1/drop" && JSON.stringify(o.input) === '{"id":"sword","count":1}'));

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

test("use still works cleanly when official.sheet is disabled", async () => {
  const { game, list, messages } = await setup(
    { "official.items": { start: [{ id: "potion", name: "Healing draught", count: 1, effects: { heal: 5, change: { stamina: 2 } } }] } },
    { without: ["official.sheet"] },
  );
  const res = await game.call("items@1/use", { id: "potion" });
  assert.deepEqual(res, { ok: true, value: { name: "Healing draught" } });
  assert.deepEqual(messages(), ["Used: Healing draught"]);
  assert.deepEqual(await list(), []);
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

test("simple worlds without equipment look unchanged and disabling official.items keeps the game playable", async () => {
  const { game, panel, turn } = await setup({ "official.items": { start: [{ name: "Letter", about: "Sealed" }] } });
  assert.deepEqual(await panel(), [{ type: "card", title: "Belongings", rows: [{ name: "Letter", value: "Sealed" }] }]);
  assert.ok((await game.call("kernel@1/change", { off: ["official.items"] })).ok);
  assert.deepEqual(await panel(), []);
  const { narrator } = await turn("I walk on", "You keep walking.");
  assert.match(narrator, /No longer true:/);
});
