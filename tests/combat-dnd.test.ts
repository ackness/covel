import assert from "node:assert/strict";
import { test } from "node:test";
import { definePlugin, fail, type Json } from "#kernel";
import { items } from "#contracts/items";
import { time } from "#contracts/time";
import { createPluginHarness, faces, type HarnessOptions } from "./plugin-harness.ts";

const DND_PLUGINS = ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.items", "official.combat-dnd"];
const face = (sides: number, n: number) => faces(sides, n)[0]!;

async function dndHarness(settings: Record<string, Record<string, Json>>, opts: HarnessOptions = {}) {
  const h = await createPluginHarness(settings, { plugins: DND_PLUGINS, ...opts });
  const startFight = async (input: Json, ...rolls: number[]) => {
    h.queue.push(...rolls);
    await h.turn("Draw blade", "Blades clash.", { name: "combat@1/start", input });
  };
  const stepLines = (offset = -1) => h.game.steps().at(offset)!.shows.map((s) => h.game.render(s)).map((b) => (b.type === "text" ? b.text : b.type));
  return { ...h, startFight, lastLines: () => stepLines(-1), stepLines };
}

test("combat-dnd handles multi-enemy initiative, AC/gear/crit/defend, and bare degradation", async () => {
  const h = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.combat-dnd": {
      foes: [
        { id: "hound", name: "Bog hound", hp: 4, ac: 12, attack: 3, damage: "1d4", initiative: 4 },
        { id: "robber", name: "Grave robber", hp: 5, ac: 13, attack: 3, damage: "1d6", initiative: -2 },
      ],
    },
  });
  await h.startFight({ enemy: "hound", hp: 4, attack: 3, enemies: [{ name: "hound" }, { name: "robber" }] }, face(20, 10), face(20, 15), face(20, 5));
  assert.match(h.asked.find((r) => r.purpose === "judge")!.last, /- hound: Bog hound \(HP 4, AC 12\)/);
  const choices = (await h.viewsOf()).map((v) => v.block).find((b) => b.type === "choices");
  assert.ok(choices?.type === "choices");
  assert.deepEqual(choices.options.map((o) => o.label), ["Attack Bog hound", "Attack Grave robber", "Defend", "Parley", "Flee"]);

  h.queue.push(face(20, 10), face(4, 2), face(20, 15), face(4, 4), face(20, 2));
  assert.ok((await h.game.call("combat@1/attack", { target: "foe-2" })).ok);
  assert.deepEqual(h.lastLines(), [
    "Bog hound hits you (10 + 3 = 13 vs AC 10) for 2.",
    "You hit Grave robber (15 + 2 = 17 vs AC 13) for 4.",
    "Grave robber misses you (2 + 3 = 5 vs AC 10).",
  ]);
  h.queue.push(face(20, 1), face(20, 15), face(4, 2));
  assert.ok((await h.game.call("combat@1/attack", { target: "foe-2" })).ok);
  assert.equal(h.lastLines().at(-1), "Grave robber falls!");
  h.queue.push(face(20, 1), face(20, 15), face(4, 4));
  assert.ok((await h.game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.match(JSON.stringify(h.game.steps().at(-1)!.call.input), /"outcome":"won"/);

  // Preset stats survive model guesses. Reversed initiative keeps the target labels aligned.
  const twins = await dndHarness({ "official.combat-dnd": { foes: [{ id: "rat", name: "Rat", hp: 4, attack: 5, damage: "1d4" }] } });
  await twins.startFight({ enemy: "rat", hp: 9, attack: 2, enemies: [{ name: "rat" }, { name: "Rat", attack: 1, damage: "1d10" }] },
    face(20, 10), face(20, 5), face(20, 15));
  const [roster, targets] = (await twins.viewsOf(twins.game, "en", "focus")).map((v) => v.block);
  assert.ok(roster?.type === "card" && targets?.type === "choices");
  assert.deepEqual(roster.rows?.slice(1).map((r) => r.name), ["Rat (2)", "Rat (1)"]);
  assert.deepEqual(targets.options.slice(0, 2).map((o) => [o.label, o.input]), [
    ["Attack Rat (2)", { target: "foe-2" }], ["Attack Rat (1)", { target: "foe-1" }],
  ]);
  twins.queue.push(face(20, 15), face(20, 18), face(4, 3));
  assert.ok((await twins.game.call("combat@1/defend", null)).ok);
  assert.match(twins.lastLines()[0]!, /15 \+ 5 = 20.*for 3/);

  // AC = 10 + 2 (agility) + 4 (mail) = 16; nat 1 miss, defend disadvantage, nat 20 crit 2d8+2; bare fallback with negative bonus.
  const gear = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.character": { attributes: [{ id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }, { id: "agility", name: "Agility", base: 14, min: 8, max: 18, formula: "score" }] },
    "official.items": { start: [{ id: "sword", name: "Short sword", slot: "weapon", equipped: true, effects: { damage: "1d8" } }, { id: "mail", name: "Mail shirt", slot: "armor", equipped: true, effects: { armor: 4 } }] },
    "official.combat-dnd": { foes: [{ id: "warden", name: "Drowned warden", hp: 20, ac: 15, attack: 5, damage: "1d8", initiative: -5 }] },
  });
  await gear.startFight({ enemy: "warden", hp: 20, attack: 5 }, face(20, 15), face(20, 5));
  const fCard = (await gear.viewsOf(gear.game, "en", "focus")).find((v) => v.block.type === "card")!.block;
  assert.ok(fCard.type === "card" && fCard.rows[0]?.value === "20/20 (AC 16)");
  gear.queue.push(face(20, 1), face(20, 10));
  assert.ok((await gear.game.call("combat@1/attack", null)).ok);
  assert.equal(gear.lastLines()[0], "You miss Drowned warden (1 + 4 = 5 vs AC 15).");
  gear.queue.push(face(20, 18), face(20, 4));
  assert.ok((await gear.game.call("combat@1/defend", null)).ok);
  assert.equal(gear.lastLines()[1], "Drowned warden misses you (4 + 5 = 9 vs AC 16).");
  gear.queue.push(face(20, 20), face(8, 6), face(8, 7), face(20, 2));
  assert.ok((await gear.game.call("combat@1/attack", null)).ok);
  assert.equal(gear.lastLines()[0], "Critical hit! You strike Drowned warden (20 + 4 = 24 vs AC 15) for 15.");

  const bare = await dndHarness({ "official.combat-dnd": { foes: [{ id: "rat", name: "Crypt rat", hp: 4, ac: 10, attack: -1, damage: "1d4", initiative: -5 }] } }, { plugins: ["official.narrator", "official.bookkeeper", "official.combat-dnd"] });
  await bare.startFight({ enemy: "rat", hp: 4, attack: 1 }, face(20, 12), face(20, 5));
  bare.queue.push(face(20, 10), face(4, 2), face(20, 10));
  assert.ok((await bare.game.call("combat@1/attack", null)).ok);
  assert.equal(bare.lastLines()[1], "Crypt rat misses you (10 - 1 = 9 vs AC 10).");
});

test("saving throws, conditions, consecutive stuns, morale routs, undead, and parley resolve cleanly", async () => {
  // Prone + poisoned saving throws.
  const cond = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 30, min: 0, max: 30, health: true, rule: "HP." }] },
    "official.character": { attributes: [{ id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" }, { id: "endurance", name: "Endurance", base: 10, min: 8, max: 18, formula: "score" }] },
    "official.combat-dnd": {
      foes: [
        { id: "hound", name: "Bog hound", hp: 20, ac: 12, attack: 3, damage: "1d4", initiative: 5, onHit: { condition: "prone", save: "might", dc: 12 } },
        { id: "robber", name: "Grave robber", hp: 20, ac: 12, attack: 3, damage: "1d4", initiative: -5, onHit: { condition: "poisoned", save: "endurance", dc: 12 } },
      ],
    },
  });
  await cond.startFight({ enemy: "hound", hp: 20, attack: 3, enemies: [{ name: "hound" }, { name: "robber" }] }, face(20, 10), face(20, 15), face(20, 5));
  cond.queue.push(face(20, 10), face(4, 1), face(20, 10), face(20, 2), face(20, 10), face(4, 1), face(20, 5));
  assert.ok((await cond.game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.equal(cond.lastLines()[1], "Might save (10 + 2 = 12 vs DC 12): resisted prone.");
  assert.equal(cond.lastLines()[4], "Endurance save (5 + 0 = 5 vs DC 12): you are poisoned!");
  cond.queue.push(face(20, 10), face(4, 1), face(20, 4), face(20, 18), face(20, 3), face(20, 2));
  assert.ok((await cond.game.call("combat@1/attack", { target: "foe-1" })).ok);
  assert.equal(cond.lastLines()[2], "You scramble back to your feet.");
  assert.equal(cond.lastLines()[3], "You miss Bog hound (3 + 4 = 7 vs AC 12).");

  // Consecutive stuns from a slower foe survive into Round 3, then clear when save succeeds.
  const stun = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 40, min: 0, max: 40, health: true, rule: "HP." }] },
    "official.combat-dnd": { foes: [{ id: "golem", name: "Golem", hp: 40, ac: 10, attack: 10, damage: "1d4", initiative: -5, onHit: { condition: "stunned", save: "endurance", dc: 15 } }] },
  });
  await stun.startFight({ enemy: "golem", hp: 40, attack: 10 }, face(20, 18), face(20, 2));
  stun.queue.push(face(20, 2), face(20, 15), face(4, 1), face(20, 3));
  assert.ok((await stun.game.call("combat@1/attack", null)).ok);
  stun.queue.push(face(20, 14), face(20, 16), face(4, 1), face(20, 4));
  assert.ok((await stun.game.call("combat@1/attack", null)).ok);
  assert.equal(stun.lastLines()[0], "You are stunned and lose your action!");
  assert.match(JSON.stringify(await stun.viewsOf(stun.game, "en", "focus")), /stunned/);
  stun.queue.push(face(20, 14), face(20, 15), face(4, 1), face(20, 18));
  assert.ok((await stun.game.call("combat@1/attack", null)).ok);
  assert.doesNotMatch(JSON.stringify(await stun.viewsOf(stun.game, "en", "focus")), /stunned/);

  // Morale routs living foe, undead ignores morale/parley, parley resolves in initiative order.
  const mor = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 25, min: 0, max: 25, health: true, rule: "HP." }] },
    "official.character": { attributes: [{ id: "presence", name: "Presence", base: 14, min: 8, max: 18, formula: "score" }] },
    "official.combat-dnd": {
      foes: [
        { id: "robber", name: "Grave robber", hp: 6, ac: 10, attack: 2, damage: "1d4", morale: 3, initiative: -5, parley: true },
        { id: "bones", name: "Ossuary dead", hp: 6, ac: 10, attack: 2, damage: "1d4", initiative: -5, parley: false },
      ],
    },
  });
  await mor.startFight({ enemy: "robber", hp: 6, attack: 2 }, face(20, 15), face(20, 5));
  mor.queue.push(face(20, 15), face(4, 3));
  assert.ok((await mor.game.call("combat@1/attack", null)).ok);
  assert.match(JSON.stringify(mor.game.steps().at(-1)!.call.input), /"outcome":"won".*"status":"fled"/);

  await mor.startFight({ enemy: "bones", hp: 6, attack: 2 }, face(20, 15), face(20, 5));
  assert.equal((await mor.game.call("encounter@1/parley", null)).ok, false);
  mor.queue.push(face(20, 15), face(4, 4), face(20, 1));
  assert.ok((await mor.game.call("combat@1/attack", null)).ok);
  assert.equal((await mor.viewsOf(mor.game, "en", "focus")).length > 0, true);
  mor.queue.push(face(20, 15), face(4, 3));
  assert.ok((await mor.game.call("combat@1/attack", null)).ok);

  await mor.startFight({ enemy: "robber", hp: 6, attack: 2, enemies: [{ name: "robber", initiative: 5 }, { name: "bones", initiative: -5 }] }, face(20, 10), face(20, 15), face(20, 5));
  mor.queue.push(face(20, 2), face(20, 5), face(20, 2));
  assert.ok((await mor.game.call("encounter@1/parley", null)).ok);
  assert.equal(mor.lastLines().length, 3);
  mor.queue.push(face(20, 2), face(20, 10));
  assert.ok((await mor.game.call("encounter@1/parley", null)).ok);
  assert.match(JSON.stringify(mor.game.steps().at(-1)!.call.input), /"outcome":"parleyed"/);
});

test("world-defined persistent poison starts on a failed save and follows the same watch through flight, rest and cure", async () => {
  for (const poison of ["untilCured", "untilLongRest"]) {
    const h = await dndHarness({
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.combat-dnd": { poison },
      "official.watch": { maxActive: 1, initial: [{ id: "cold", target: "Mio", state: "Cold" }] },
      "official.items": { start: [{ id: "dose", name: "Antidote", effects: { clears: ["combat-poisoned"] } }] },
    }, {
      plugins: [...DND_PLUGINS, "official.watch", "official.agent", "official.checks"],
      onModel: ({ messages, tools }) => {
        if (!tools.some(t => t.name === "submit_verdicts")) return undefined;
        const prompt = messages.at(-1)!.text;
        const edge = prompt.includes('"id":"check_edge"') && prompt.includes("combat-poisoned");
        const verdicts = edge ? [{ id: "check_edge", choice: "disadvantage", reason: "Venom" }]
          : [{ id: "combat-poisoned", choice: "cleared", reason: "Unconfirmed cure" }];
        return Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts } }] });
      },
    });
    const poisons = async (g = h.game) => {
      const active = await g.call("watch@1/list", { target: "player" });
      assert.ok(active.ok);
      return (active.value as { id: string }[]).map(r => r.id);
    };
    const poisoned = ["combat-poisoned"];
    await h.startFight({ enemy: "Serpent", hp: 15, attack: 4, damage: "1d4", onHit: { condition: "poisoned", save: "might", dc: 15 } }, ...faces(20, 2, 18));
    h.queue.push(...faces(20, 18), ...faces(4, 2), ...faces(20, 2, 18, 3));
    assert.ok((await h.game.call("combat@1/attack", null)).ok);
    assert.match(h.lastLines().at(-1)!, /miss Serpent \(3 /);
    assert.deepEqual(await poisons(), poisoned, "published immediately, before the fight ends");
    for (let r = 0; r < 2; r++) {
      h.queue.push(...faces(20, 1, 1));
      assert.ok((await h.game.call("combat@1/defend", null)).ok);
    }
    h.queue.push(...faces(20, 1), ...faces(2, 2));
    assert.ok((await h.game.call("combat@1/flee", null)).ok);
    assert.deepEqual(await poisons(), poisoned);
    assert.ok((await h.game.call("encounter@1/rest", { kind: "long" })).ok);
    assert.deepEqual(await poisons(), poison === "untilCured" ? poisoned : []);
    if (poison === "untilCured") {
      assert.doesNotMatch(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /encounter@1\/rest/);
      assert.equal((await h.game.call("encounter@1/rest", { kind: "long" })).ok, false, "full recovery cannot be repeated to cure this poison");
      await h.turn("Claim a cure", "No remedy in sight.",
        { name: "watch@1/resolve", input: { id: "combat-poisoned" } },
        { name: "watch@1/publish", input: { id: "combat-poisoned", target: "player", state: "Well" } });
      assert.deepEqual(await poisons(), poisoned);
      await h.startFight({ enemy: "Warden", hp: 10, attack: 1 }, ...faces(20, 18, 1));
      h.queue.push(...faces(20, 18, 2, 1), ...faces(2, 2));
      assert.ok((await h.game.call("combat@1/attack", null)).ok);
      assert.match(h.lastLines()[0]!, /miss Warden \(2 /);
      assert.ok((await h.game.call("combat@1/flee", null)).ok);
      assert.ok((await h.game.call("kernel@1/change", { off: ["official.combat-dnd"] })).ok);
      assert.deepEqual(await poisons(await h.roundTrip()), poisoned);
      const climb = { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } };
      h.queue.push(...faces(20, 15, 2, 15, 2));
      const sick = await h.turn("Climb", "You reach for the ladder.", climb);
      assert.match(JSON.stringify(sick.added), /"activeState":"Venom"/);
      const well = await h.turn("Take the cure and climb", "You drink, then reach up.", { name: "items@1/use", input: { id: "dose" } }, climb);
      assert.match(JSON.stringify(well.added), /"outcome":"success"/);
      assert.deepEqual(h.queue, faces(20, 2), "only the first check rolls twice");
      assert.deepEqual(await poisons(), []);
    }
  }
});

test("a fresh failed poison save replaces an ordinary poison timer with the world's persistent rule", async () => {
  const h = await dndHarness({
    "official.combat-dnd": { poison: "untilCured" },
    "official.watch": { initial: [{ id: "combat-poisoned", target: "player", state: "Mild poison", expiresAt: { turn: 2 } }] },
  }, { plugins: [...DND_PLUGINS, "official.watch"] });
  await h.startFight({ enemy: "Serpent", hp: 15, attack: 4, damage: "1d4", onHit: { condition: "poisoned", save: "might", dc: 15 } }, ...faces(20, 2, 18));
  h.queue.push(...faces(20, 18), ...faces(4, 2), ...faces(20, 2), ...faces(2, 2));
  assert.ok((await h.game.call("combat@1/flee", null)).ok);
  await h.turn("Wait", "Another turn passes.");
  assert.match(JSON.stringify(await h.game.call("watch@1/list", {})), /"managed":true/);
});

test("short/long rests, 0-HP downed, zh localization, undo/branch/restore, and atomic provider failures work cleanly", async () => {
  // Short/long rests + Recovery panel + official.time skip.
  const rest = await dndHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.character": { attributes: [{ id: "endurance", name: "Endurance", base: 14, min: 8, max: 18, formula: "score" }] },
      "official.time": { clock: { parts: ["morning", "night"] } },
      "official.combat-dnd": { hitDie: "1d8", hitDice: 2, foes: [{ id: "robber", name: "Grave robber", hp: 3, ac: 10, attack: 4, damage: "1d8+4", initiative: 5, onHit: { condition: "poisoned", save: "endurance", dc: 18 } }] },
    },
    { plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.time", "official.combat-dnd"] },
  );
  assert.equal((await rest.viewsOf()).some((v) => v.plugin === "official.combat-dnd"), false);
  await rest.startFight({ enemy: "robber", hp: 3, attack: 4 }, face(20, 5), face(20, 15));
  assert.equal((await rest.game.call("encounter@1/rest", { kind: "short" })).ok, false);
  rest.queue.push(face(20, 15), face(8, 6), face(20, 5), face(20, 15), face(4, 4));
  assert.ok((await rest.game.call("combat@1/attack", null)).ok);
  assert.match(rest.asked.findLast((r) => r.purpose === "narrate")!.last, /Lingering conditions: poisoned/);
  rest.queue.push(face(8, 3));
  assert.ok((await rest.game.call("encounter@1/rest", { kind: "short" })).ok);
  assert.deepEqual(rest.lastLines(), ["Short rest: recovered 5 HP (1/2 hit dice left)."]);
  rest.queue.push(face(8, 2));
  assert.ok((await rest.game.call("encounter@1/rest", { kind: "short" })).ok);
  assert.equal((await rest.game.call("encounter@1/rest", { kind: "short" })).ok, false);
  assert.ok((await rest.game.call("encounter@1/rest", { kind: "long" })).ok);
  assert.match(JSON.stringify(await rest.viewsOf()), /Day 2/);
  assert.ok((await rest.game.call("encounter@1/rest", { kind: "long" })).ok);
  assert.equal((await rest.viewsOf()).some((v) => v.plugin === "official.combat-dnd"), false);
  // Nothing left to recover -> long rest refused; shortRestParts + restPlaces + model-callable long rest.
  assert.equal((await rest.game.call("encounter@1/rest", { kind: "long" })).ok, false);

  const camped = await dndHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 10, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.time": { clock: { parts: ["morning", "afternoon", "night"] } },
      "official.scene": { places: [{ id: "inn", name: "Inn" }, { id: "wilds", name: "Wilds" }], start: { place: "wilds" } },
      "official.combat-dnd": { hitDie: "1d8", hitDice: 2, shortRestParts: 1, restPlaces: ["inn"] },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.time", "official.scene", "official.combat-dnd"] },
  );
  assert.equal((await camped.game.call("encounter@1/rest", { kind: "long" })).ok, false);
  camped.queue.push(face(8, 2));
  assert.ok((await camped.game.call("encounter@1/rest", { kind: "short" })).ok);
  assert.match(JSON.stringify(await camped.viewsOf(camped.game, "en", "status")), /afternoon/);
  await camped.turn("Make camp", "You pitch camp.", { name: "encounter@1/rest", input: { kind: "long" } });
  assert.match(JSON.stringify(await camped.viewsOf(camped.game, "en", "status")), /"20\/20".*Day 2/);
  const wrongPlace = await camped.game.call("encounter@1/rest", { kind: "long" });
  assert.ok(!wrongPlace.ok && wrongPlace.error.message === "Cannot take a long rest here");

  // zh-CN focus localization + undo/goto/restore.
  const zh = await dndHarness(
    {
      "official.sheet": { values: [{ id: "hp", name: "\u751f\u547d", start: 20, min: 0, max: 20, health: true, rule: "HP." }] },
      "official.combat-dnd": { foes: [{ id: "hound", name: "\u6cbc\u5730\u91ce\u72ac", hp: 10, ac: 12, attack: 3, damage: "1d6", initiative: -5 }] },
    },
    { language: "zh-CN", plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.combat-dnd"] },
  );
  await zh.startFight({ enemy: "hound", hp: 10, attack: 3 }, face(20, 15), face(20, 5));
  const title = async (g = zh.game) => ((await zh.viewsOf(g, "zh-CN", "focus")).find((v) => v.block.type === "card")!.block as { title: string }).title;
  assert.equal(await title(), "\u906d\u9047\u6218\uff08\u7b2c 1 \u8f6e\uff09");
  zh.queue.push(face(20, 15), face(4, 3), face(20, 15), face(6, 4));
  assert.ok((await zh.game.call("combat@1/attack", null)).ok);
  const at2 = zh.game.steps().at(-1)!.seq;
  assert.equal(await title(), "\u906d\u9047\u6218\uff08\u7b2c 2 \u8f6e\uff09");
  assert.ok((await zh.game.call("kernel@1/undo", null)).ok);
  assert.equal(await title(), "\u906d\u9047\u6218\uff08\u7b2c 1 \u8f6e\uff09");
  assert.ok((await zh.game.call("kernel@1/goto", { step: at2 })).ok);
  assert.equal(await title(await zh.roundTrip("dnd-copy")), "\u906d\u9047\u6218\uff08\u7b2c 2 \u8f6e\uff09");

  // 0-HP downed before acting; present items@1/list and time@1/skip failures propagate & roll back atomically.
  const z0 = await dndHarness({
    "official.sheet": { values: [{ id: "hp", name: "HP", start: 0, min: 0, max: 20, health: true, rule: "HP." }] },
    "official.combat-dnd": { foes: [{ id: "rat", name: "Rat", hp: 1, ac: 5, attack: 1, damage: "1d4", initiative: -5 }] },
  });
  await z0.startFight({ enemy: "rat", hp: 1, attack: 1 }, face(20, 19), face(20, 1));
  assert.ok((await z0.game.call("combat@1/attack", null)).ok);
  assert.match(z0.asked.findLast((r) => r.purpose === "narrate")!.last, /"outcome":"downed"/);

  const brokenItems = definePlugin({ id: "test.bi" }).provide(items, {
    list: async () => { throw fail("unavailable", "bag jammed"); },
    gain: async () => null, lose: async () => null, equip: async () => null, unequip: async () => null,
    use: async () => ({ name: "" }), drop: async () => null, buy: async () => null, sell: async () => null,
  });
  const bi = await dndHarness({}, { plugins: ["official.narrator", "official.bookkeeper", "test.bi", "official.combat-dnd"], extraPlugins: [brokenItems] });
  await bi.startFight({ enemy: "Wolf", hp: 5, attack: 2 });
  const attErr = await bi.game.call("combat@1/attack", null);
  assert.ok(!attErr.ok && attErr.error.code === "unavailable");

  const brokenTime = definePlugin({ id: "test.bt" }).provide(time, {
    skip: async () => { throw fail("unavailable", "clock frozen"); },
    now: async () => ({ day: 1, part: "Morning", days: 0, elapsed: 0, formatted: "Day 1, Morning", parts: ["Morning"] }),
  });
  const bt = await dndHarness(
    { "official.sheet": { values: [{ id: "hp", name: "HP", start: 10, min: 0, max: 20, health: true, rule: "HP." }] }, "official.combat-dnd": { hitDice: 2 } },
    { plugins: ["official.narrator", "official.sheet", "test.bt", "official.combat-dnd"], extraPlugins: [brokenTime] },
  );
  const restErr = await bt.game.call("encounter@1/rest", { kind: "long" });
  assert.ok(!restErr.ok && restErr.error.code === "unavailable");
  assert.match(JSON.stringify(await bt.viewsOf(bt.game, "en", "status")), /"10\/20"/);
});
