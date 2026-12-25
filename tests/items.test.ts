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
  return { game, list, panel, messages, turn };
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

test("simple worlds without equipment look unchanged and disabling official.items keeps the game playable", async () => {
  const { game, panel, turn } = await setup({ "official.items": { start: [{ name: "Letter", about: "Sealed" }] } });
  assert.deepEqual(await panel(), [{ type: "card", title: "Belongings", rows: [{ name: "Letter", value: "Sealed" }] }]);
  assert.ok((await game.call("kernel@1/change", { off: ["official.items"] })).ok);
  assert.deepEqual(await panel(), []);
  const { narrator } = await turn("I walk on", "You keep walking.");
  assert.match(narrator, /No longer true:/);
});
