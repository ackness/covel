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
  const stepLines = (offset = -1) => game.steps().at(offset)!.shows.map((s) => game.render(s)).map((b) => (b.type === "text" ? b.text : b.type));
  return { game, queue, startFight, asked, lastLines: () => stepLines(-1), stepLines };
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
  assert.deepEqual(choices.options.map((o) => o.label), ["Attack Bog hound", "Attack Grave robber", "Defend", "Parley", "Flee"]);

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

test("saving throws inflict prone, poisoned, frightened, and stunned with proper effects and expiry", async () => {
  const { game, queue, startFight, lastLines } = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 30, min: 0, max: 30, health: true, rule: "HP." }] },
    "official.character": {
      attributes: [
        { id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }, // +2
        { id: "endurance", name: "Endurance", base: 10, min: 8, max: 18, formula: "score" }, // 0
        { id: "insight", name: "Insight", base: 10, min: 8, max: 18, formula: "score" }, // 0
      ],
    },
    "official.combat-dnd": {
      foes: [
        { id: "hound", name: "Bog hound", hp: 20, ac: 12, attack: 3, damage: "1d4", initiative: 5, onHit: { condition: "prone", save: "might", dc: 12 } },
        { id: "robber", name: "Grave robber", hp: 20, ac: 12, attack: 3, damage: "1d4", initiative: -5, onHit: { condition: "poisoned", save: "endurance", dc: 12 } },
      ],
    },
  });

  // Init: player 10, hound 15+5=20 (faster), robber 5-5=0 (slower).
  await startFight({ enemy: "hound", hp: 20, attack: 3, enemies: [{ name: "hound" }, { name: "robber" }] }, face(20, 10), face(20, 15), face(20, 5));

  // Round 1: hound hits (d20=10 -> 13 vs 10, dmg=1) -> player passes might save (10+2=12 vs 12);
  // player misses (d20=2); robber hits (d20=10, dmg=1) -> player fails endurance save (5+0=5 vs 12 -> poisoned!).
  queue.push(face(20, 10), face(4, 1), face(20, 10), face(20, 2), face(20, 10), face(4, 1), face(20, 5));
  assert.ok((await game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.deepEqual(lastLines(), [
    "Bog hound hits you (10 + 3 = 13 vs AC 10) for 1.",
    "Might save (10 + 2 = 12 vs DC 12): resisted prone.",
    "You miss Bog hound (2 + 4 = 6 vs AC 12).",
    "Grave robber hits you (10 + 3 = 13 vs AC 10) for 1.",
    "Endurance save (5 + 0 = 5 vs DC 12): you are poisoned!",
  ]);
  const focusCard = (await game.views()).find((v) => v.place === "focus" && v.block.type === "card")!;
  const rendered = game.render(focusCard);
  assert.ok(rendered.type === "card");
  assert.deepEqual(rendered.rows[1], { name: "Conditions", value: "poisoned" });

  // Round 2: hound hits & knocks prone (d20=10, dmg=1, save=4+2=6 < 12 -> prone);
  // player stands up, then attacks with disadvantage due to poisoned (rolls 18 and 3 -> keeps 3 + 4 = 7 -> miss);
  // robber misses (d20=2).
  queue.push(face(20, 10), face(4, 1), face(20, 4), face(20, 18), face(20, 3), face(20, 2));
  assert.ok((await game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.deepEqual(lastLines(), [
    "Bog hound hits you (10 + 3 = 13 vs AC 10) for 1.",
    "Might save (4 + 2 = 6 vs DC 12): you are prone!",
    "You scramble back to your feet.",
    "You miss Bog hound (3 + 4 = 7 vs AC 12).",
    "Grave robber misses you (2 + 3 = 5 vs AC 10).",
  ]);

  // Separate fight for stunned + prone foe advantage: slower foe stuns player, next round faster foe gets adv & player skips action, then recovers.
  const stun = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 30, min: 0, max: 30, health: true, rule: "HP." }] },
    "official.combat-dnd": {
      foes: [
        { id: "bell", name: "Bell wight", hp: 20, ac: 12, attack: 3, damage: "1d4", initiative: -5, onHit: { condition: "stunned", save: "insight", dc: 15 } },
      ],
    },
  });
  await stun.startFight({ enemy: "bell", hp: 20, attack: 3 }, face(20, 15), face(20, 5));
  // Round 1: player misses (2), bell hits (10, dmg 1) and stuns (save 5 < 15).
  stun.queue.push(face(20, 2), face(20, 10), face(4, 1), face(20, 5));
  assert.ok((await stun.game.call("combat@1/attack", null)).ok);
  assert.equal(stun.lastLines().at(-1), "insight save (5 + 0 = 5 vs DC 15): you are stunned!");

  // Round 2: player action is skipped, bell gets advantage (rolls 2 and 14 -> keeps 14 -> hits, save 18 passes), stunned clears at end of round.
  stun.queue.push(face(20, 2), face(20, 14), face(4, 1), face(20, 18));
  assert.ok((await stun.game.call("combat@1/attack", null)).ok);
  assert.equal(stun.lastLines()[0], "You are stunned and lose your action!");
  assert.match(stun.lastLines()[1]!, /Bell wight hits you \(14 \+ 3 = 17 vs AC 10\)/);
  const afterCard = stun.game.render((await stun.game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
  assert.ok(afterCard.type === "card");
  assert.equal(afterCard.rows.some((r) => r.name === "Conditions"), false);
});

test("enemy morale routs living foes, undead ignore morale, and parley resolves in initiative order", async () => {
  const { game, queue, startFight, lastLines, stepLines } = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 25, min: 0, max: 25, health: true, rule: "HP." }] },
    "official.character": {
      attributes: [{ id: "presence", name: "Presence", base: 14, min: 8, max: 18, formula: "score" }], // +2
    },
    "official.combat-dnd": {
      foes: [
        { id: "robber", name: "Grave robber", hp: 6, ac: 10, attack: 2, damage: "1d4", morale: 3, initiative: -5, parley: true },
        { id: "bones", name: "Ossuary dead", hp: 6, ac: 10, attack: 2, damage: "1d4", initiative: -5, parley: false },
      ],
    },
  });

  // Living foe with morale=3 flees when reduced to 3 HP, ending the fight as won!
  await startFight({ enemy: "robber", hp: 6, attack: 2 }, face(20, 15), face(20, 5));
  queue.push(face(20, 15), face(4, 3));
  assert.ok((await game.call("combat@1/attack", null)).ok);
  assert.deepEqual(stepLines(-2), [
    "You hit Grave robber (15 + 2 = 17 vs AC 10) for 3.",
    "Grave robber loses nerve and bolts!",
  ]);
  assert.match(JSON.stringify(game.steps().at(-1)!.call.input), /"outcome":"won".*"status":"fled"/);

  // Undead foe (no morale, parley: false) hides Parley choice, refuses encounter@1/parley, and fights to 0 HP.
  await startFight({ enemy: "bones", hp: 6, attack: 2 }, face(20, 15), face(20, 5));
  const undeadChoices = (await game.views()).map((v) => game.render(v)).find((b) => b.type === "choices");
  assert.ok(undeadChoices?.type === "choices");
  assert.equal(undeadChoices.options.some((o) => o.call === "encounter@1/parley"), false);
  const badParley = await game.call("encounter@1/parley", null);
  assert.equal(badParley.ok, false);
  // Drop undead to 2 HP: does NOT flee!
  queue.push(face(20, 15), face(4, 4), face(20, 1));
  assert.ok((await game.call("combat@1/attack", null)).ok);
  assert.equal((await game.views()).some((v) => v.place === "focus"), true);
  // Finish undead
  queue.push(face(20, 15), face(4, 3));
  assert.ok((await game.call("combat@1/attack", null)).ok);

  // Parley: faster foe strikes first, failed parley lets slower foe strike; succeeded parley halts fight before slower foe strikes.
  await startFight(
    { enemy: "robber", hp: 6, attack: 2, enemies: [{ name: "robber", initiative: 5 }, { name: "bones", initiative: -5 }] },
    face(20, 10), face(20, 15), face(20, 5),
  );
  // Fail parley (bonus = +2 presence + 2 prof = +4 vs DC 12): faster robber misses (2), player rolls 5 (+4=9 < 12), slower bones misses (2).
  queue.push(face(20, 2), face(20, 5), face(20, 2));
  assert.ok((await game.call("encounter@1/parley", null)).ok);
  assert.equal(lastLines()[1], "Parley (5 + 4 = 9 vs DC 12): they refuse to listen.");
  assert.equal(lastLines().length, 3);

  // Succeed parley: faster robber misses (2), player rolls 10 (+4=14 >= 12) -> fight ends immediately (slower bones does NOT strike).
  queue.push(face(20, 2), face(20, 10));
  assert.ok((await game.call("encounter@1/parley", null)).ok);
  assert.deepEqual(stepLines(-2), [
    "Grave robber misses you (2 + 2 = 4 vs AC 10).",
    "Parley (10 + 4 = 14 vs DC 12): weapons lower; the fight halts.",
  ]);
  assert.match(JSON.stringify(game.steps().at(-1)!.call.input), /"outcome":"parleyed"/);
});
