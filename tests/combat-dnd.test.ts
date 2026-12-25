import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
const face = (sides: number, n: number) => (n - 0.5) / sides;

async function setup(
  settings: Record<string, Record<string, Json>>,
  plugins = ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.items", "official.combat-dnd"],
) {
  const queue: number[] = [];
  let calls: { name: string; input: Json }[] = [];
  const asked: { purpose: string; last: string }[] = [];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      asked.push({ purpose, last: messages.at(-1)!.text });
      return { model: "test", text: purpose === "judge" ? "none" : "Blades clash.", toolCalls: purpose === "judge" ? calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins],
    texts: officialTexts,
    random: () => queue.shift() ?? 0.5,
  });
  const game = await kernel.create({ id: "dnd", main: "official.narrator", plugins, settings });
  await game.resume();
  const startFight = async (input: Json, ...nextRolls: number[]) => {
    queue.push(...nextRolls);
    calls = [{ name: "combat@1/start", input }];
    const res = await game.call("main@1/respond", { text: "I draw my blade" });
    assert.ok(res.ok, JSON.stringify(res));
  };
  const lastLines = () => game.steps().at(-1)!.shows.map((s) => game.render(s)).map((b) => (b.type === "text" ? b.text : b.type));
  return { game, queue, startFight, asked, lastLines };
}

test("combat-dnd handles multiple enemies, preset bestiary, initiative order, targeting, and handoff", async () => {
  const { game, queue, startFight, asked, lastLines } = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.combat-dnd": {
      foes: [
        { id: "hound", name: "Bog hound", hp: 4, ac: 12, attack: 3, damage: "1d4", initiative: 4 },
        { id: "robber", name: "Grave robber", hp: 5, ac: 13, attack: 3, damage: "1d6", initiative: -2 },
      ],
    },
  });

  // Player init d20=10; hound d20=15 (+4=19, faster); robber d20=5 (-2=3, slower).
  await startFight(
    { enemy: "hound", hp: 4, attack: 3, enemies: [{ name: "hound" }, { name: "robber" }] },
    face(20, 10), face(20, 15), face(20, 5),
  );
  assert.match(asked.find((r) => r.purpose === "judge")!.last, /- hound: Bog hound \(HP 4, AC 12\)/);
  const choices = (await game.views()).map((v) => game.render(v)).find((b) => b.type === "choices");
  assert.ok(choices?.type === "choices");
  assert.deepEqual(choices.options.map((o) => o.label), ["Attack Bog hound", "Attack Grave robber", "Defend", "Flee"]);

  // Hound attacks (d20=10 +3 = 13 vs AC 10 -> hits for 2); player attacks robber (d20=15 +2 = 17 vs AC 13 -> hits unarmed 1d4=4, robber 1 HP); robber misses (d20=2 +3 = 5 vs AC 10).
  queue.push(face(20, 10), face(4, 2), face(20, 15), face(4, 4), face(20, 2));
  assert.ok((await game.call("combat@1/attack", { target: "foe-2" })).ok);
  assert.deepEqual(lastLines(), [
    "Bog hound hits you (10 + 3 = 13 vs AC 10) for 2.",
    "You hit Grave robber (15 + 2 = 17 vs AC 13) for 4.",
    "Grave robber misses you (2 + 3 = 5 vs AC 10).",
  ]);

  // Finish robber (hound misses, player hits robber -> falls), then finish hound -> won!
  queue.push(face(20, 1), face(20, 15), face(4, 2));
  assert.ok((await game.call("combat@1/attack", { target: "foe-2" })).ok);
  assert.equal(lastLines().at(-1), "Grave robber falls!");
  queue.push(face(20, 1), face(20, 15), face(4, 4));
  assert.ok((await game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.equal((await game.views()).some((v) => v.place === "focus"), false);
  assert.match(JSON.stringify(game.steps().at(-1)!.call.input), /"outcome":"won"/);
});

test("AC, equipped weapon/armor, attribute mods, nat 20 crit, nat 1 miss, and defend disadvantage work cleanly", async () => {
  const { game, queue, startFight, lastLines } = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.character": {
      attributes: [
        { id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }, // +2
        { id: "agility", name: "Agility", base: 14, min: 8, max: 18, formula: "score" }, // +2
      ],
    },
    "official.items": {
      start: [
        { id: "sword", name: "Short sword", slot: "weapon", equipped: true, effects: { damage: "1d8" } },
        { id: "mail", name: "Mail shirt", slot: "armor", equipped: true, effects: { armor: 4 } },
      ],
    },
    "official.combat-dnd": { foes: [{ id: "warden", name: "Drowned warden", hp: 20, ac: 15, attack: 5, damage: "1d8", initiative: -5 }] },
  });

  // Player AC = 10 + 2 (agility) + 4 (mail) = 16; attack bonus = +2 (might) + 2 (prof) = +4.
  await startFight({ enemy: "warden", hp: 20, attack: 5 }, face(20, 15), face(20, 5));
  const focusCard = (await game.views()).find((v) => v.place === "focus" && v.block.type === "card");
  assert.ok(focusCard);
  const card = game.render(focusCard);
  assert.ok(card.type === "card");
  assert.equal(card.rows[0]?.value, "20/20 (AC 16)");

  // Natural 1 always misses even against low AC; foe rolls 10 + 5 = 15 vs AC 16 -> misses!
  queue.push(face(20, 1), face(20, 10));
  assert.ok((await game.call("combat@1/attack", null)).ok);
  assert.deepEqual(lastLines(), [
    "You miss Drowned warden (1 + 4 = 5 vs AC 15).",
    "Drowned warden misses you (10 + 5 = 15 vs AC 16).",
  ]);

  // Defend gives foe disadvantage: rolls 18 and 4 -> keeps 4 (+5 = 9 vs AC 16 -> misses!).
  queue.push(face(20, 18), face(20, 4));
  assert.ok((await game.call("combat@1/defend", null)).ok);
  assert.deepEqual(lastLines(), [
    "You brace yourself; incoming attacks have disadvantage this round.",
    "Drowned warden misses you (4 + 5 = 9 vs AC 16).",
  ]);

  // Natural 20 crit rolls 2d8 (6 + 7) + 2 (might) = 15 damage!
  queue.push(face(20, 20), face(8, 6), face(8, 7), face(20, 2));
  assert.ok((await game.call("combat@1/attack", null)).ok);
  assert.equal(lastLines()[0], "Critical hit! You strike Drowned warden (20 + 4 = 24 vs AC 15) for 15.");

  // Degrades cleanly without official.items or official.character (AC 10, unarmed 1d4, negative foe bonus formatted cleanly).
  const bare = await setup(
    { "official.combat-dnd": { foes: [{ id: "rat", name: "Crypt rat", hp: 4, ac: 10, attack: -1, damage: "1d4", initiative: -5 }] } },
    ["official.narrator", "official.bookkeeper", "official.combat-dnd"],
  );
  await bare.startFight({ enemy: "rat", hp: 4, attack: 1 }, face(20, 12), face(20, 5));
  bare.queue.push(face(20, 10), face(4, 2), face(20, 10));
  assert.ok((await bare.game.call("combat@1/attack", null)).ok);
  assert.deepEqual(bare.lastLines(), [
    "You hit Crypt rat (10 + 2 = 12 vs AC 10) for 2.",
    "Crypt rat misses you (10 - 1 = 9 vs AC 10).",
  ]);
});
