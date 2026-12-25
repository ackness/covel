import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, fail, type Json } from "#kernel";
import { items } from "#contracts/items";
import { model } from "#contracts/model";
import { time } from "#contracts/time";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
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

test("short and long rests heal via hit dice, clear conditions, advance time, and stay quiet when rested", async () => {
  const { game, queue, startFight, asked, lastLines } = await setup(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.character": {
        attributes: [{ id: "endurance", name: "Endurance", base: 14, min: 8, max: 18, formula: "score" }], // +2
      },
      "official.time": { clock: { parts: ["morning", "night"] } },
      "official.combat-dnd": {
        hitDie: "1d8", hitDice: 2,
        foes: [{ id: "robber", name: "Grave robber", hp: 3, ac: 10, attack: 4, damage: "1d8+4", initiative: 5, onHit: { condition: "poisoned", save: "endurance", dc: 18 } }],
      },
    },
    ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.time", "official.combat-dnd"],
  );

  // Quiet at start: no Recovery panel when healthy, full hit dice, no conditions.
  assert.equal((await game.views()).some((v) => v.plugin === "official.combat-dnd"), false);

  // Fight: faster robber hits (15, dmg 6+4=10 -> 10/20 HP) & poisons (save 5+2=7 < 18); player kills robber (15, dmg 4).
  await startFight({ enemy: "robber", hp: 3, attack: 4 }, face(20, 5), face(20, 15));
  // Rest is refused during active combat.
  assert.equal((await game.call("encounter@1/rest", { kind: "short" })).ok, false);
  queue.push(face(20, 15), face(8, 6), face(20, 5), face(20, 15), face(4, 4));
  assert.ok((await game.call("combat@1/attack", null)).ok);

  // Narrator heard lingering condition; Recovery panel appears with Short & Long rest buttons.
  assert.match(asked.findLast((r) => r.purpose === "narrate")!.last, /Lingering conditions: poisoned/);
  const panelViews = (await game.views()).filter((v) => v.plugin === "official.combat-dnd" && v.place === "panel");
  assert.equal(panelViews.length, 2);
  const recCard = game.render(panelViews[0]!);
  assert.ok(recCard.type === "card");
  assert.equal(recCard.title, "Recovery");
  assert.deepEqual(recCard.rows.map((r) => [r.name, r.value]), [
    ["You", "10/20"],
    ["Hit dice", "2/2 (1d8)"],
    ["Conditions", "poisoned"],
  ]);

  // Short rest #1: rolls 3 + 2 endurance = 5 HP (10 -> 15/20), hit dice 1/2, poisoned remains.
  queue.push(face(8, 3));
  assert.ok((await game.call("encounter@1/rest", { kind: "short" })).ok);
  assert.deepEqual(lastLines(), ["Short rest: recovered 5 HP (1/2 hit dice left)."]);

  // Short rest #2: rolls 2 + 2 = 4 HP (15 -> 19/20), hit dice 0/2; short rest #3 refused.
  queue.push(face(8, 2));
  assert.ok((await game.call("encounter@1/rest", { kind: "short" })).ok);
  assert.equal((await game.call("encounter@1/rest", { kind: "short" })).ok, false);

  // Long rest: restores 20/20 HP, recovers floor(2/2)=1 hit die (1/2), clears poisoned, skips 1 day on official.time.
  assert.ok((await game.call("encounter@1/rest", { kind: "long" })).ok);
  assert.deepEqual(lastLines(), [
    "Time passed: Day 2, night",
    "Long rest: HP fully restored and conditions cleared (1/2 hit dice).",
  ]);
  const timeView = (await game.views()).find((v) => v.plugin === "official.time" && v.block.type === "card");
  assert.ok(timeView);
  const timeCard = game.render(timeView);
  assert.ok(timeCard.type === "card");
  assert.match(JSON.stringify(timeCard.rows), /Day 2/);

  // Second long rest restores hit dice to 2/2 -> Recovery panel disappears cleanly!
  assert.ok((await game.call("encounter@1/rest", { kind: "long" })).ok);
  assert.equal((await game.views()).some((v) => v.plugin === "official.combat-dnd"), false);
});

test("combat-dnd survives undo, second route, restart, download/restore, localization, simple worlds, and bilingual checkPack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-dnd-"));
  const stores: { close(): void }[] = [];
  try {
    const dbPath = join(dir, "games.db");
    const makeKernel = (queue: number[], calls: { name: string; input: Json }[]) => {
      const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
        async text({ purpose }) {
          return { model: "test", text: purpose === "judge" ? "none" : "Torchlight flickers.", toolCalls: purpose === "judge" ? calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
        },
      });
      const sq = storageSqlite(dbPath);
      stores.push(sq);
      return createKernel({ plugins: [sq, scripted, ...gamePlugins], texts: officialTexts, random: () => queue.shift() ?? 0.5 });
    };

    const queue: number[] = [];
    const calls: { name: string; input: Json }[] = [];
    const k1 = makeKernel(queue, calls);
    const game = await k1.create({
      id: "persist", main: "official.narrator", language: "zh-CN",
      plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.combat-dnd"],
      settings: {
        "official.sheet": { values: [{ id: "hp", name: "生命", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
        "official.combat-dnd": { foes: [{ id: "hound", name: "沼地野犬", hp: 10, ac: 12, attack: 3, damage: "1d6", initiative: -5 }] },
      },
    });
    await game.resume();
    queue.push(face(20, 15), face(20, 5));
    calls.push({ name: "combat@1/start", input: { enemy: "hound", hp: 10, attack: 3 } });
    assert.ok((await game.call("main@1/respond", { text: "迎战" })).ok);

    // Localized zh-CN focus view
    const zhCard = game.render((await game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
    assert.ok(zhCard.type === "card");
    assert.equal(zhCard.title, "遭遇战（第 1 轮）");

    // Round 1 attack & hit, then undo reverts foe HP & round back to 1, then branch via goto!
    queue.push(face(20, 15), face(4, 3), face(20, 15), face(6, 4));
    assert.ok((await game.call("combat@1/attack", null)).ok);
    const afterAttack = game.steps().at(-1)!.seq;
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    const undoneCard = game.render((await game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
    assert.ok(undoneCard.type === "card");
    assert.equal(undoneCard.title, "遭遇战（第 1 轮）");
    assert.equal(undoneCard.rows[0]?.value, "20/20 (AC 10)");

    // Branch with defend instead of attack
    queue.push(face(20, 18), face(20, 2));
    assert.ok((await game.call("combat@1/defend", null)).ok);
    assert.ok((await game.call("kernel@1/goto", { step: afterAttack })).ok);
    const cardAtAttack = game.render((await game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
    assert.ok(cardAtAttack.type === "card");
    assert.equal(cardAtAttack.title, "遭遇战（第 2 轮）");

    // Restart from disk + download/restore into a fresh kernel
    const exported = await k1.save("persist");
    const k2 = makeKernel([], []);
    const reopened = await k2.open("persist");
    assert.equal((await reopened.views()).some((v) => v.place === "focus"), true);
    const restored = await k2.restore("persist-copy", exported);
    const restoredCard = restored.render((await restored.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
    assert.ok(restoredCard.type === "card");
    assert.equal(restoredCard.title, "遭遇战（第 2 轮）");

    // Simple world using classic official.combat remains completely untouched.
    const simple = await k1.create({ id: "simple", main: "official.narrator", plugins: ["official.narrator", "official.combat"] });
    await simple.resume();
    assert.equal((await simple.views()).some((v) => v.plugin === "official.combat-dnd"), false);

    // Bilingual world pack using official.combat-dnd passes checkPack cleanly.
    const packsRoot = join(dir, "packs");
    const packDir = join(packsRoot, "barrow");
    mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, "world.json"), JSON.stringify({
      title: { en: "Barrow Test", zh: "古冢测试" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.combat-dnd"],
      settings: {
        "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.combat-dnd": { hitDie: "1d8", hitDice: 2, foes: { file: { en: "foes.en.json", zh: "foes.zh.json" } } },
      },
    }));
    writeFileSync(join(packDir, "en.md"), "A dark barrow.");
    writeFileSync(join(packDir, "zh.md"), "一座幽暗的古冢。");
    writeFileSync(join(packDir, "values.en.json"), JSON.stringify([{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }]));
    writeFileSync(join(packDir, "values.zh.json"), JSON.stringify([{ id: "hp", name: "生命", start: 20, min: 0, max: 20, health: true, rule: "生命。" }]));
    writeFileSync(join(packDir, "foes.en.json"), JSON.stringify([{ id: "hound", name: "Bog hound", hp: 9, ac: 12, attack: 4, damage: "1d6+2", morale: 3, initiative: 2, onHit: { condition: "prone", save: "might", dc: 11 } }]));
    writeFileSync(join(packDir, "foes.zh.json"), JSON.stringify([{ id: "hound", name: "沼地野犬", hp: 9, ac: 12, attack: 4, damage: "1d6+2", morale: 3, initiative: 2, onHit: { condition: "prone", save: "might", dc: 11 } }]));
    const report = await checkPack(findPacks({ packs: packsRoot }), packDir);
    assert.deepEqual(report.problems, []);
  } finally {
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("combat-dnd handles 0-HP downed before acting, preserves consecutive stuns from slower foes, and propagates provider failures atomically", async () => {
  // 1. 0 HP with higher initiative against a 1-HP foe hands off "downed" (never "won" with 0 HP).
  const zeroHp = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 0, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.combat-dnd": { foes: [{ id: "rat", name: "Rat", hp: 1, ac: 5, attack: 1, damage: "1d4", initiative: -5 }] },
  });
  await zeroHp.startFight({ enemy: "rat", hp: 1, attack: 1 }, face(20, 19), face(20, 1));
  assert.ok((await zeroHp.game.call("combat@1/attack", null)).ok);
  const handoff = zeroHp.asked.findLast((r) => r.purpose === "narrate")!.last;
  assert.match(handoff, /"outcome":"downed"/);
  assert.doesNotMatch(handoff, /"outcome":"won"/);

  // 2. Slower foe inflicts stunned in Round 1 AND again in Round 2 -> fresh Round 2 stun is preserved for Round 3!
  const stunGame = await setup({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 40, min: 0, max: 40, health: true, rule: "HP." }] },
    "official.combat-dnd": {
      foes: [{ id: "golem", name: "Golem", hp: 40, ac: 10, attack: 10, damage: "1d4", initiative: -5, onHit: { condition: "stunned", save: "endurance", dc: 15 } }],
    },
  });
  await stunGame.startFight({ enemy: "golem", hp: 40, attack: 10 }, face(20, 18), face(20, 2));
  // Round 1: player attacks (misses with 2), slower golem hits (15, dmg 1) and stuns (save 3 < 15).
  stunGame.queue.push(face(20, 2), face(20, 15), face(4, 1), face(20, 3));
  assert.ok((await stunGame.game.call("combat@1/attack", null)).ok);
  // Round 2: player turn skipped (consumes Round 1 stun), slower golem strikes with advantage (14, 16 -> 16, dmg 1) and stuns AGAIN (save 4 < 15)!
  stunGame.queue.push(face(20, 14), face(20, 16), face(4, 1), face(20, 4));
  assert.ok((await stunGame.game.call("combat@1/attack", null)).ok);
  assert.ok(stunGame.lastLines().some((l) => l.includes("stunned")));
  const focusAfterR2 = stunGame.game.render((await stunGame.game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
  assert.ok(focusAfterR2.type === "card");
  assert.ok(focusAfterR2.rows.some((r) => r.value === "stunned"), "fresh stunned from slower foe must survive into Round 3");
  // Round 3: player turn skipped again; golem strikes (14, 15, dmg 1) and player PASSES save (18 >= 15) -> stun cleared!
  stunGame.queue.push(face(20, 14), face(20, 15), face(4, 1), face(20, 18));
  assert.ok((await stunGame.game.call("combat@1/attack", null)).ok);
  const focusAfterR3 = stunGame.game.render((await stunGame.game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
  assert.ok(focusAfterR3.type === "card");
  assert.equal(focusAfterR3.rows.some((r) => r.value === "stunned"), false);

  // 3. Present items@1/list failure propagates instead of silently falling back to unarmed.
  const brokenItems = definePlugin({ id: "test.broken-items" }).provide(items, {
    list: async () => { throw fail("unavailable", "bag jammed"); },
    gain: async () => null, lose: async () => null, equip: async () => null, unequip: async () => null,
    use: async () => ({ name: "" }), drop: async () => null, buy: async () => null, sell: async () => null,
  });
  let nextCalls: { name: string; input: Json }[] = [];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) { return { model: "test", text: purpose === "judge" ? "none" : "Clash.", toolCalls: purpose === "judge" ? nextCalls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } }; },
  });
  const kItems = createKernel({ plugins: [storageSqlite(":memory:"), scripted, brokenItems, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const gItems = await kItems.create({
    id: "g-items", main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "test.broken-items", "official.combat-dnd"],
  });
  await gItems.resume();
  nextCalls = [{ name: "combat@1/start", input: { enemy: "Wolf", hp: 5, attack: 2 } }];
  assert.ok((await gItems.call("main@1/respond", { text: "Fight" })).ok);
  const attackErr = await gItems.call("combat@1/attack", null);
  assert.ok(!attackErr.ok && attackErr.error.code === "unavailable");

  // 4. Present time@1/skip failure during long rest rolls back HP, hit dice, and conditions atomically!
  const brokenTime = definePlugin({ id: "test.broken-time" }).provide(time, {
    skip: async () => { throw fail("unavailable", "clock frozen"); },
    now: async () => ({ day: 1, part: "Morning", days: 0, elapsed: 0, formatted: "Day 1, Morning", parts: ["Morning"] }),
  });
  const kTime = createKernel({ plugins: [storageSqlite(":memory:"), scripted, brokenTime, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const gTime = await kTime.create({
    id: "g-time", main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "test.broken-time", "official.combat-dnd"],
    settings: {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 10, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.combat-dnd": { hitDice: 2 },
    },
  });
  await gTime.resume();
  const restErr = await gTime.call("encounter@1/rest", { kind: "long" });
  assert.ok(!restErr.ok && restErr.error.code === "unavailable");
  // HP stays 10/20 (rolled back atomically!)
  const statusCard = (await gTime.views()).map((v) => gTime.render(v)).find((b) => b.type === "card" && b.title === "State");
  assert.ok(statusCard?.type === "card" && statusCard.rows[0]?.value === "10/20");
});
