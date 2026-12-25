import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

async function setup(
  settings: Record<string, Record<string, Json>>,
  rolls: number[] = [],
  plugins = ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.items", "official.combat-dnd"],
) {
  const queue = [...rolls];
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
  return { game, queue, startFight, asked };
}

test("combat-dnd handles multiple enemies, preset bestiary, initiative order, targeting, and handoff", async () => {
  const { game, queue, startFight, asked } = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.combat-dnd": {
      foes: [
        { id: "hound", name: "Bog hound", hp: 4, ac: 12, attack: 3, damage: "1d4", initiative: 4 },
        { id: "robber", name: "Grave robber", hp: 5, ac: 13, attack: 3, damage: "1d6", initiative: -2 },
      ],
    },
  });

  // Player init d20=10; hound d20=15 (+4=19, faster!); robber d20=5 (-2=3, slower!)
  await startFight(
    { enemy: "hound", hp: 4, attack: 3, enemies: [{ name: "hound" }, { name: "robber" }] },
    (10 - 0.5) / 20,
    (15 - 0.5) / 20,
    (5 - 0.5) / 20,
  );
  assert.match(asked.find((r) => r.purpose === "judge")!.last, /- hound: Bog hound \(HP 4, AC 12\)/);
  const views = (await game.views()).map((v) => game.render(v));
  const choices = views.find((b) => b.type === "choices");
  assert.ok(choices?.type === "choices");
  assert.deepEqual(choices.options.map((o) => o.label), ["Attack Bog hound", "Attack Grave robber", "Defend", "Flee"]);

  // Target Grave robber specifically: Bog hound (faster) strikes first, then player downs Grave robber, then Grave robber cannot strike back!
  queue.push(0.5, 0.99); // hound hits for 2, player hits robber for 7 (down!)
  const r1 = await game.call("combat@1/attack", { target: "foe-2" });
  assert.ok(r1.ok);
  const shows1 = game.steps().at(-1)!.shows.map((s) => game.render(s)).map((b) => (b.type === "text" ? b.text : b.type));
  assert.equal(shows1[0], "Bog hound hits you for 2.");
  assert.equal(shows1[1], "You hit Grave robber for 7.");
  assert.equal(shows1[2], "Grave robber falls!");
  assert.equal(shows1.length, 3, "downed slower foe does not strike back");

  // Finish Bog hound -> fight ends and hands baton back to narrator with outcome won!
  queue.push(0.5, 0.99);
  assert.ok((await game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.equal((await game.views()).some((v) => v.place === "focus"), false);
  assert.match(JSON.stringify(game.steps().at(-1)!.call.input), /"outcome":"won"/);
});
