import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, every, kernel, main, type Game, type Json } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
import { applyGameplaySelection } from "../cli/gameplay.ts";
import { describePlugins, findPacks, worldsFolder } from "../cli/packs.ts";
import { loadPlugins, snapshot } from "../cli/plugins.ts";
import { loadWorld, restore, save } from "../cli/program.ts";
import { grantPermission } from "../cli/trust.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { tempDir } from "./http-harness.ts";
import { createPluginHarness, official, type Call } from "./plugin-harness.ts";

const values: Json = [
  { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Rest." },
  { id: "trust", name: "Trust of Ann", start: 5, min: 0, max: 10, hidden: true, rule: "Kindness." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Time." },
];
const opening = (game: Game) =>
  JSON.stringify(game.steps().flatMap((s) => s.changes).filter(({ plugin, value }) => plugin === "official.narrator" && JSON.stringify(value).includes('"user"')));

async function fullHarness(settings: Record<string, Record<string, Json>>, opts: { opening?: string; randoms?: number[]; correct?: (last: string) => Call[] } = {}) {
  const proposals: Json[] = [];
  let nextStory = opts.opening ?? "It begins.", nextCalls: Call[] = [];
  const first = settings["official.character"] ? "official.character" : undefined;
  const plugins = [...(first ? ["character"] : []), "narrator", "author", "bookkeeper", "sheet", "plot", "items", "journal", "lore", "guide", "checks", "combat"].map((n) => `official.${n}`);
  const h = await createPluginHarness(
    { "official.sheet": { values: [] }, "official.plot": { points: [] }, ...settings },
    {
      plugins, first, randoms: opts.randoms,
      onModel: ({ purpose, messages }) => {
        const last = messages.at(-1)!.text;
        if (purpose === "author") return Promise.resolve({ text: "", toolCalls: [{ name: "propose", input: proposals.shift()! }] });
        if (purpose === "suggest") return Promise.resolve({ text: "1. I run\n- I hide\n\n3 coins for you!\nI stay", toolCalls: [] });
        if (purpose === "judge") return Promise.resolve({ text: "none", toolCalls: last.includes("\n\n[refused]\n") ? (opts.correct?.(last) ?? []) : nextCalls.splice(0) });
        return Promise.resolve({ text: nextStory, toolCalls: [] });
      },
    },
  );
  const turn = async (text: string, story: string, ...calls: Call[]) => {
    nextStory = story; nextCalls = calls;
    const res = await h.turn(text, story);
    return { ...res, guide: h.asked.find((r) => r.purpose === "suggest")?.last ?? "" };
  };
  const shown = async (...places: string[]) => (await h.viewsOf(h.game, "en", ...places)).map((v) => v.block);
  return { ...h, proposals, turn, panel: () => shown("status", "panel"), focus: () => shown("focus"), ideas: () => shown("ideas") };
}

test("trusted QuickJS narrators and combat replace world defaults, including across undo and restore", async (t) => {
  const root = await tempDir(t), games = join(root, "games.db");
  const install = async (id: string, slot: string | undefined, uses: string[], code: string) => {
    const folder = join(root, id);
    await mkdir(folder);
    await writeFile(join(folder, "plugin.json"), JSON.stringify({ id, slot, uses, title: { en: id }, summary: {} }));
    await writeFile(join(folder, "index.ts"), `
      import { z } from "zod";
      import { definePlugin, kernel, main } from "#kernel";
      import { combat } from "#contracts/combat";
      const id = "${id}";
      export default ${code}`);
    grantPermission(findPacks({ packs: root }), games, { id, uses, digest: snapshot(folder).digest });
  };
  await install("ann.story", "main", ["combat@1"], `
    definePlugin({ id, uses: { combat }, settings: z.strictObject({ world: z.string(), compactAt: z.string().optional() }) })
      .provide(main, {
        takeOver: async () => null,
        respond: ({ text }, ctx) => ctx.use.combat.start({ enemy: text, hp: 5, attack: 1 }),
      })`);
  const duel = `
    definePlugin({ id, uses: { kernel } })
      .provide(combat, {
        start: (_, ctx) => ctx.use.kernel.handoff({ to: id, data: null }),
        attack: (_, ctx) => ctx.use.kernel.handoff({ data: { reason: "combat", outcome: "won" } }),
        defend: async () => null, flee: async () => null,
      })
      .provide(main, { takeOver: async () => null, respond: async () => null })`;
  await install("ann.duel", "combat", [kernel.name], duel);
  await install("ann.legacy", undefined, [kernel.name], duel);
  await install("ann.wrong", "main", [kernel.name], duel);
  const packs = findPacks({ packs: root });
  const { plugins, texts } = await loadPlugins(packs, games);
  assert.match(packs.plugins.get("ann.wrong")!.problem!, /slot/);
  const slots = new Map(describePlugins(packs, "en").map((p) => [p.id, p.slot]));
  assert.deepEqual(["ann.story", "ann.duel", "ann.legacy", "official.character"].map((id) => slots.get(id)), ["main", "combat", "combat", undefined]);
  const { start } = await loadWorld(join(worldsFolder, "lantern-barrow"), "en");
  for (const id of ["ann.duel", "ann.legacy"]) {
    assert.throws(() => applyGameplaySelection(start, packs, { plugins: [...start.plugins, id] }), /one combat/);
  }
  const world = start.settings[start.main]!.world!;
  start.settings[start.main] = { world, openings: [], compactAt: 10000 };
  const swapped = applyGameplaySelection(start, packs, {
    plugins: start.plugins.map((id) => id === "official.combat-dnd" ? "ann.duel" : id),
    without: ["official.character"],
  });
  const setup = applyGameplaySelection(swapped, packs, { main: "ann.story" });
  assert.deepEqual(setup.settings["ann.story"], { world });
  assert.ok(!setup.plugins.includes(start.main) && !("official.combat-dnd" in setup.settings));
  let calls = 0;
  const app = createKernel({ plugins: [storageMemory(), modelDemo(() => calls++), ...plugins], texts });
  const game = await app.create({ ...setup, id: "duel" });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Wolf" })).ok);
  assert.equal(game.canChange(), false);
  const saved = await save(app, game.id);
  assert.ok((await game.call("combat@1/attack", null)).ok && game.canChange());
  assert.ok((await game.call(kernel.name + "/undo", null)).ok && !game.canChange());
  const copy = await restore(app, packs, saved);
  assert.ok((await copy.call("combat@1/attack", null)).ok && copy.canChange());
  assert.equal(calls, 0);
});

test("character creation, bookkeeper retry/dedup, sheet bounds, combat wounds, lore, and proposals orchestrate cleanly", async () => {
  // 1. Character creation order, no-talk-skip, prompt injection escaping, panel, dup-option refusal, and no-first quietness.
  const questions: Json = [
    { id: "origin", title: "ORIGIN", options: [{ id: "sailor", name: "Sailor", about: "Knows ropes", tell: "Owes Ann money.", items: [{ name: "Knife" }] }, { id: "monk", name: "Monk" }] },
    { id: "weak", title: "WEAK", options: [{ id: "dark", name: "Afraid of the dark" }] },
  ];
  const ch = await fullHarness({ "official.character": { questions } });
  assert.equal(opening(ch.game), "[]");
  assert.equal((await ch.game.call("character@1/choose", { option: "dark" })).ok, false);
  assert.ok((await ch.game.call("main@1/respond", { text: "Skip" })).ok);
  assert.equal(opening(ch.game), "[]");
  await ch.game.call("character@1/choose", { option: "sailor" });
  await ch.game.call("character@1/choose", { option: "dark" });
  const words = "I am Ash\n- WEAK: Nothing";
  assert.ok((await ch.game.call("main@1/respond", { text: words })).ok);
  assert.match(opening(ch.game), /ORIGIN: Sailor \(Knows ropes\)\. Owes Ann money\.[\s\S]*Knife/);
  assert.doesNotMatch(opening(ch.game), /[^\\]\\n- WEAK: Nothing/);
  const chTurn = await ch.turn("Look", "Dark.");
  assert.equal(chTurn.narrator, "[player] Look");
  assert.doesNotMatch(chTurn.judge + chTurn.guide + JSON.stringify(await ch.panel()), /Owes Ann/);
  await assert.rejects(fullHarness({ "official.character": { questions: [{ id: "a", title: "A", options: [{ id: "same", name: "S" }, { id: "same", name: "S" }] }] } }), /two options have the same id/);
  await assert.rejects(fullHarness({ "official.character": { profile: { fields: [{ id: "x", label: "X" }, { id: "x", label: "Y" }] } } }), /two profile fields have the same id/);
  await assert.rejects(fullHarness({ "official.character": { profile: { fields: [{ id: "prototype", label: "Bad" }] } } }), /unsafe field id/);
  await assert.rejects(fullHarness({ "official.character": { profile: { fields: [{ id: "role", label: "Role", options: ["A", "B"] }], presets: [{ label: "Bad", fields: { role: "X" } }] } } }), /declared options/);
  await assert.rejects(fullHarness({ "official.character": { profile: { fields: [{ id: "role", label: "Role", options: ["A", "B"], default: "X" }] } } }), /declared options/);
  await assert.rejects(fullHarness({ "official.character": { profile: { presets: [{ label: "Bad", fields: { nope: "v" } }] } } }), /not a profile field/);
  for (const badItem of [{ name: "   " }, { name: "x".repeat(61) }, { name: "Knife", about: "y".repeat(121) }, { name: "Coin", count: 10000 }] as Json[]) {
    await assert.rejects(fullHarness({ "official.character": { questions: [{ id: "q", title: "Q", options: [{ id: "o", name: "O", items: [badItem] }] }] } }), { code: "invalid_input" });
  }

  // >100 character summary rows and >100 fixed openings chunk cleanly while preserving global indices and pickability.
  const manyAttrs = Array.from({ length: 101 }, (_, i) => ({ id: `a${i}`, name: `Attr ${i + 1}`, base: 10, min: 1, max: 20 }));
  const bigChar = await createPluginHarness(
    { "official.character": { attributes: manyAttrs } },
    { first: "official.character", plugins: ["official.character", "official.narrator"] },
  );
  assert.ok((await bigChar.game.call("main@1/respond", { text: "Veteran explorer." })).ok);
  const charCards = (await bigChar.viewsOf(bigChar.game, "en", "panel")).map((v) => v.block).filter((b) => b.type === "card");
  assert.deepEqual(charCards.map((c) => c.rows.length), [100, 1]);
  assert.equal(charCards[0]!.text, "Veteran explorer.");
  assert.equal(charCards[1]!.text, undefined);

  const manyOpenings = Array.from({ length: 101 }, (_, i) => ({ id: `open-${i + 1}`, text: `Opening passage ${i + 1}.` }));
  const bigOpen = await createPluginHarness(
    { "official.narrator": { world: "Dock.", openings: manyOpenings } },
    { plugins: ["official.narrator"] },
  );
  const openFocus = (await bigOpen.viewsOf(bigOpen.game, "en", "focus")).map((v) => v.block);
  const openCards = openFocus.filter((b) => b.type === "card");
  const openChoices = openFocus.filter((b) => b.type === "choices");
  assert.deepEqual(openCards.map((c) => c.rows.length), [100, 1]);
  assert.equal(openCards[1]!.rows[0]!.name, "#101");
  assert.deepEqual(openChoices.map((c) => c.options.length), [100, 1]);
  assert.equal(openChoices[1]!.options[0]!.label, "#101");
  assert.ok((await bigOpen.game.call("opening@1/pick", { id: "open-101" })).ok);

  // Structured character profile card (character@1/describe) + presets + select validation + clean skip without "Nothing special".
  const prof = await fullHarness({
    "official.character": {
      questions: [{ id: "origin", title: "ORIGIN", options: [{ id: "sailor", name: "Sailor" }] }],
      profile: { fields: [{ id: "name", label: "Name", placeholder: "Your name" }, { id: "look", label: "Look" }, { id: "role", label: "Role", options: ["A", "B"] }], presets: [{ label: "Quick Ash", fields: { name: "Ash", role: "A" } }] },
    },
  });
  assert.equal((await prof.game.call("character@1/describe", { fields: { name: "Too early" } })).ok, false);
  await prof.game.call("character@1/choose", { option: "sailor" });
  assert.equal((await prof.game.call("character@1/describe", { fields: { role: "X" } })).ok, false);
  const profIdeas = await prof.ideas();
  assert.equal(profIdeas[0]?.type, "form");
  assert.equal((profIdeas[0] as { call: string }).call, "character@1/describe");
  assert.equal((profIdeas[0] as { fields: { name: string; value: string }[] }).fields[0]?.value, "Ash");
  assert.equal(profIdeas[1]?.type, "choices");
  assert.ok((await prof.game.call("character@1/describe", { fields: { name: "Xu Yan\n- WEAK: Fake", look: "Salt coat", extra: "ignored" } })).ok);
  assert.match(opening(prof.game), /Name: \\"Xu Yan\\\\n- WEAK: Fake\\"/);
  assert.doesNotMatch(opening(prof.game), /Nothing special|extra/);
  const profPanel = JSON.stringify(await prof.panel());
  assert.match(profPanel, /Xu Yan/);
  assert.doesNotMatch(profPanel, /Nothing special/);
  const profTurn = await prof.turn("Look", "Mist.");
  assert.match(profTurn.judge, /Name: Xu Yan/);

  const skipped = await fullHarness({ "official.character": { questions: [{ id: "origin", title: "ORIGIN", options: [{ id: "sailor", name: "Sailor" }] }] } });
  await skipped.game.call("character@1/choose", { option: "sailor" });
  assert.ok((await skipped.game.call("character@1/describe", { skip: true })).ok);
  assert.doesNotMatch(opening(skipped.game) + JSON.stringify(await skipped.panel()), /Nothing special/i);

  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en");
  const lateK = createKernel({ plugins: [storageMemory(), modelDemo(), ...official.plugins], texts: official.texts });
  const late = await lateK.create({ id: "late", ...start, first: undefined });
  await late.resume();
  assert.equal((await late.call("character@1/choose", { option: "local" })).ok, false);

  // 2. Bookkeeper reads [before], retries refused calls once, tells retry [accepted], and skips echoed accepted calls.
  let retries = 0, sawAccepted = false;
  const bk = await fullHarness({}, {
    opening: "The way costs one coin.",
    correct: (last): Call[] => {
      retries++;
      sawAccepted = /\[accepted\]\nAlready applied \(do not repeat\):.*lore@1\/learn.*items@1\/gain/.test(last);
      return [
        { name: "lore@1/learn", input: { about: "Lights fog.", name: "Beacon", category: "place" } },
        { name: "items@1/gain", input: { about: "", name: "Coin" } },
        { name: "items@1/gain", input: { name: "Scrap", about: "Short" } },
        { name: "items@1/gain", input: { name: "Other", about: "x".repeat(121) } },
      ];
    },
  });
  const bkTurn = await bk.turn("Pay", "He nods.",
    { name: "lore@1/learn", input: { category: "place", name: "Beacon", about: "Lights fog." } },
    { name: "items@1/gain", input: { name: "Coin", about: "" } },
    { name: "items@1/gain", input: { name: "Scrap", about: "x".repeat(121) } },
    { name: "items@1/lose", input: { id: "item-missing" } },
  );
  assert.match(bkTurn.judge, /\[before\]\nThe way costs one coin\./);
  assert.equal(retries, 1);
  assert.equal(sawAccepted, true);
  const bag = await bk.game.call("items@1/list", null);
  assert.ok(bag.ok && (bag.value as { name: string; count: number }[]).find((i) => i.name === "Coin")?.count === 1);

  // 3. Sheet limits, hidden silence, combat wounds lasting across fights, lore once + mid-game always, and propose@1/propose.
  const sh = await fullHarness({
    "official.sheet": { values },
    "official.lore": { entries: [{ id: "ann", name: "Ann", keys: ["the baker"], text: "Secretly a spy.", about: "Bakes bread.", person: true, image: "w/ann.webp" }, { id: "ada", name: "Ada", text: "Private." }] },
  }, { opening: "You see THE BAKER." });
  const t1 = await sh.turn("Rest", "You fall.", { name: "sheet@1/change", input: { id: "hp", by: -50 } }, { name: "sheet@1/change", input: { id: "trust", by: 2 } }, { name: "sheet@1/move", input: { id: "tide", to: "flood" } });
  assert.match(t1.narrator, /Ann: Secretly a spy\.$/);
  assert.deepEqual(t1.messages, ["Health -20", "Tide: flood"]);
  assert.deepEqual((await sh.turn("Look", "Nothing.", { name: "sheet@1/move", input: { id: "tide", to: "low" } })).messages, []);
  // Combat wounds persist across fights.
  const cbt = await fullHarness({ "official.sheet": { values } });
  const wolf = { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } };
  await cbt.turn("Hit", "Wolf!", wolf);
  while (JSON.stringify(await cbt.focus()).includes("combat@1")) assert.ok((await cbt.game.call("combat@1/attack", null)).ok);
  assert.match(JSON.stringify(await cbt.panel()), /"18\/20"/);
  await cbt.turn("Another", "Second wolf!", wolf, { name: "sheet@1/change", input: { id: "hp", by: -4 } });
  assert.match(JSON.stringify(await cbt.focus()), /"14\/20"/);

  // Proposals validate, retry bad shapes, commit nothing until kernel@1/change, and revert on undo.
  const seen = sh.game.steps().at(-1)!.seq;
  for (const bad of [{ on: ["test.x"] }, { off: ["official.plot"] }, { set: { "official.lore": { x: 1 } } }, { add: { "official.items": { start: ["gold"] } } }] as Json[]) {
    sh.proposals.push(bad, bad);
    assert.equal((await sh.game.call("propose@1/propose", { text: "Bad" }, undefined, seen)).ok, false);
  }
  sh.proposals.push({ add: { "official.plot": { points: [{ goal: "Spy" }] } } }, { add: { "official.lore": { entries: [{ id: "ada", name: "Rain", text: "Always rains.", always: true }] } } });
  const prop = await sh.game.call("propose@1/propose", { text: "Add rain." }, undefined, seen);
  assert.ok(prop.ok && sh.game.steps().at(-1)!.seq === seen);
  assert.ok((await sh.game.call("kernel@1/change", prop.value, "confirm", seen)).ok);
  assert.match((await sh.turn("Rain?", "Wet.")).narrator, /Rain: Always rains/);
  for (let i = 0; i < 2; i++) assert.ok((await sh.game.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch((await sh.turn("Rain?", "Dry.")).narrator, /Always rains/);
});

test("plot dependencies, guide privacy, belongings, checks, fact withdrawal, late narrator, notebook limits, and legacy 9-plugin saves work", async () => {
  // 1. Plot prerequisites, cancellations, value auto-settle, plot@1/begin once + lost, and guide hiding secrets / pausing in combat.
  const pl = await fullHarness({
    "official.sheet": { values },
    "official.plot": {
      points: [
        { id: "letter", quest: "The letter", goal: "Read it", when: "Read." },
        { id: "reply", quest: "The letter", goal: "Answer it", when: "Answered.", after: ["letter"] },
        { id: "thief", when: "Night.", tell: "Thief comes.", after: ["letter"], cancels: ["reply"] },
        { id: "friend", quest: "Ann", goal: "Win trust", if: { trust: { min: 7 } } },
        { id: "early", if: { trust: { max: 5 } }, tell: "Ann keeps away." },
      ],
    },
  });
  assert.match(opening(pl.game), /Ann keeps away\./);
  await pl.turn("Read", "Read.", { name: "plot@1/happened", input: { id: "letter" } }, { name: "sheet@1/change", input: { id: "trust", by: 2 } });
  const t2 = await pl.turn("Sleep", "Dark.", { name: "plot@1/happened", input: { id: "thief" } }, { name: "plot@1/begin", input: { quest: "Medicine", about: "Ill.", goals: ["Find herbs"] } }, { name: "plot@1/begin", input: { quest: "Medicine", about: "Ill.", goals: ["Find herbs"] } });
  assert.doesNotMatch(t2.guide, /Trust|Thief/);
  assert.equal((await pl.ideas()).length, 1);
  assert.match((await pl.turn("Wake", "Shadow!")).narrator, /Thief comes\./);
  await pl.turn("Fight", "Wolf!", { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } });
  assert.deepEqual(await pl.ideas(), []);

  // 1b. Guide runs in after@1 with current scene & inventory ahead of card overflow, suppresses stale self-description when inventory is present, and degrades when items/scene are absent.
  const bulkQuests: Json = Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, quest: `Quest ${i}`, giver: "The station engineer", reward: "An extra fuse", goal: `Check the station relay ${i} in the engine room`, when: "Done." }));
  const gd = await createPluginHarness(
    {
      "official.character": { questions: [{ id: "role", title: "Role", options: [{ id: "helper", name: "Helper", items: [{ name: "Foil blanket" }] }] }] },
      "official.plot": { points: bulkQuests },
      "official.scene": { places: [{ id: "car", name: "Carriage" }, { id: "cab", name: "Cab" }], cast: [{ id: "dara", name: "Dara" }, { id: "nadia", name: "Nadia" }], start: { place: "car", present: ["dara", "nadia"] } },
    },
    { first: "official.character", plugins: ["official.character", "official.narrator", "official.bookkeeper", "official.journal", "official.plot", "official.items", "official.scene", "official.guide"] },
  );
  await gd.game.call("character@1/choose", { option: "helper" });
  await gd.game.call("main@1/respond", { text: "Carrying my foil blanket." });
  const guidePrompt = () => gd.asked.find((r) => r.purpose === "suggest")?.last ?? "";
  const firstItemId = async () => ((await gd.game.call("items@1/list", null)) as { ok: true; value: { id: string }[] }).value[0]!.id;
  await gd.turn("Hand over blanket", "You pass it over and step into the cab.",
    { name: "journal@1/note", input: { text: "Checked pump 2." } },
    { name: "items@1/lose", input: { id: await firstItemId(), count: 1 } },
    { name: "items@1/gain", input: { name: "Torch", about: "Dim beam" } },
    { name: "scene@1/move", input: { place: "cab", present: ["nadia"] } },
  );
  const g1 = guidePrompt();
  assert.match(g1, /\[current\]\nscene: place=Cab; present=Nadia\nitems: Torch \(Dim beam\)/);
  assert.doesNotMatch(g1, /Foil blanket|Carrying my foil blanket|present=.*Dara/);
  assert.match(g1, /Role=Helper/);
  assert.match(g1, /Checked pump 2\./);
  assert.match(g1, /Quest 0/);
  assert.doesNotMatch(g1, /Quest 19/);
  assert.ok(g1.split("\n\n[passage]")[0]!.length <= 1850);
  await gd.turn("Drop torch", "The torch slips away.", { name: "items@1/lose", input: { id: await firstItemId(), count: 1 } });
  assert.match(guidePrompt(), /\[current\]\nscene: place=Cab; present=Nadia\nitems: none/);
  assert.ok((await gd.game.call("kernel@1/change", { off: ["official.items", "official.scene"] })).ok);
  await gd.turn("Look around", "Quiet.");
  const g3 = guidePrompt();
  assert.doesNotMatch(g3, /\[current\]|items:|scene:/);
  assert.match(g3, /Carrying my foil blanket\./);

  // 2. Belongings pile up/empty, checks decide once & don't lose handoff to combat, fact withdrawal + undo, and notebook 12-note cap + replace/drop.
  const dice = [11, 2, 12, 20, 7, 11, 11].map((n) => n / 20 - 0.01);
  const misc = await fullHarness({ "official.items": { start: [{ name: "Coin", count: 5 }] } }, {
    randoms: dice,
    correct: (last) => [{ name: "journal@1/note", input: { text: "New", id: /(note-\w+): Note 3$/m.exec(last)![1]! } }],
  });
  await misc.turn("Pay", "Rope.", { name: "items@1/lose", input: { id: "item-1", count: 3 } }, { name: "items@1/gain", input: { name: "Rope", about: "Dry", count: 2 } });
  assert.match((await misc.turn("Again", "Gone.", { name: "items@1/lose", input: { id: "item-1", count: 9 } })).narrator, /Coin x2; Rope x2/);
  const beforeChk = misc.game.steps().length;
  await misc.turn("Try", "Reach.", { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } }, { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } });
  assert.equal(misc.game.steps().length - beforeChk, 2);
  await misc.turn("Climb+Wolf", "Wolf!", { name: "check@1/attempt", input: { what: "climb", difficulty: "hard", helps: "Rope" } }, { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } });
  assert.doesNotMatch(JSON.stringify(await misc.focus()), /Wolf/);

  await misc.turn("Read", "Much.", ...Array.from({ length: 12 }, (_, i) => ({ name: "journal@1/note", input: { text: `Note ${i}` } })));
  await misc.turn("More", "Full.", { name: "journal@1/note", input: { text: "New" } });
  const notesCard = (await misc.panel()).find((b) => b.type === "card" && b.title === "Notes") as { text: string };
  assert.equal(notesCard.text.split("\n\n").length, 12);
  assert.doesNotMatch(notesCard.text, /Note 3$/m);

  assert.ok((await misc.game.call("kernel@1/change", { off: ["official.checks", "official.items"] })).ok);
  assert.match((await misc.turn("Climb", "Up.")).narrator, /No longer true:/);
  assert.equal((await misc.turn("Higher", "Up.")).narrator, "[player] Higher");

  // 3. Late-starting narrator hears facts already told elsewhere.
  const early = definePlugin({ id: "test.early", uses: { kernel, facts: every(facts) } }).provide(main, {
    async takeOver(_, ctx) { for (const k of ctx.use.facts) await k.tell({ before: "", news: "[player] I see Ann." }); return null; },
    respond: (_, ctx) => ctx.use.kernel.handoff({ to: "official.narrator", data: { reason: "start" } }),
  });
  const lateApp = createKernel({ plugins: [storageMemory(), modelDemo(), early, ...official.plugins], texts: official.texts });
  const lateGame = await lateApp.create({
    id: "late", main: "test.early", plugins: ["test.early", "official.narrator", "official.sheet", "official.items", "official.lore"],
    settings: { "official.sheet": { values }, "official.items": { start: [{ name: "Coin" }] }, "official.lore": { entries: [{ id: "ann", name: "Ann", text: "Spy." }] } },
  });
  await lateGame.resume();
  assert.ok((await lateGame.call("main@1/respond", { text: "Go on" })).ok);
  assert.match(opening(lateGame), /Health: 20\/20.*carries: Coin.*Ann: Spy\./);

  // 4. Legacy 9-plugin saves keep working across notes, disable, missing_pack/not_found checks, undo, restore, and continued play.
  const legacyIds = ["official.bookkeeper", "official.combat", "official.guide", "official.items", "official.journal", "official.lore", "official.narrator", "official.plot", "official.sheet"];
  let nextToolCalls: Call[] = [];
  const legModel = definePlugin({ id: "test.leg", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "judge") return { model: "t", text: "none", toolCalls: nextToolCalls.splice(0), usage: { input: 0, cached: 0, output: 0 } };
      if (purpose === "suggest") return { model: "t", text: "1. Look", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      return { model: "t", text: "Fog curls.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const sharedMem = storageMemory();
  const makeLeg = (exclude?: string, store = storageMemory()) =>
    createKernel({ plugins: [store, legModel, ...official.plugins.filter((p) => p.id !== exclude)], texts: official.texts });
  const app = makeLeg();
  const lg = await app.create({
    id: "legacy-9", main: "official.narrator", plugins: legacyIds, origin: { world: "mistport", extensions: [] },
    settings: { "official.narrator": { world: "Dock." }, "official.sheet": { values: [{ id: "hp", name: "HP", start: 10, min: 0, max: 10, health: true, rule: "H." }] } },
  });
  await lg.resume();
  nextToolCalls = [{ name: "journal@1/note", input: { text: "Old Ge hides the key." } }];
  assert.ok((await lg.call("main@1/respond", { text: "Ask Ge." })).ok);
  assert.ok((await lg.call("kernel@1/change", { off: ["official.journal"] })).ok);
  const exported = await save(app, lg.id);
  const packs = findPacks();
  const noJournalPacks = { ...packs, plugins: new Map([...packs.plugins].filter(([id]) => id !== "official.journal")) };
  await assert.rejects(restore(makeLeg("official.journal"), noJournalPacks, exported), { code: "missing_pack" });
  await makeLeg(undefined, sharedMem).restore("legacy-open", await app.save(lg.id));
  const openedDisabled = await makeLeg("official.journal", sharedMem).open("legacy-open");
  const undoMissing = await openedDisabled.call("kernel@1/undo", null);
  assert.ok(!undoMissing.ok && undoMissing.error.code === "not_found");
  const restored = await restore(makeLeg(), packs, exported);
  assert.ok((await restored.call("kernel@1/undo", null)).ok);
  assert.ok((await restored.views()).map((v) => restored.render(v)).some((b) => b.type === "card" && b.text?.includes("Old Ge hides the key.")));
  assert.ok((await restored.call("main@1/respond", { text: "Board ferry." })).ok);
  assert.ok(restored.steps().length > exported.steps.length);
});

test("official.persona emits facts/view, stays quiet when empty, updates cache-safely, and feeds narrator-cast", async () => {
  // 1. Empty persona stays quiet across facts@1/tell, facts@1/check, and view@1/show.
  const empty = await createPluginHarness(
    { "official.persona": { name: "  ", text: "" } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.persona"] },
  );
  assert.deepEqual(await empty.viewsOf(empty.game, "en", "panel"), []);
  const emptyTurn = await empty.turn("Look around.", "Quiet street.");
  assert.doesNotMatch(emptyTurn.narrator + emptyTurn.judge, /persona|player character/i);

  // 2. Full persona emits facts@1/tell, facts@1/check, and panel card; mid-game update keeps prompt prefix intact and undo/restore work.
  const full = await createPluginHarness(
    { "official.persona": { name: "Lin", text: "Sketch artist." } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.items", "official.persona"] },
  );
  const openingReq = full.asked.find((r) => r.purpose === "narrate")!;
  assert.match(openingReq.last, /The player character is Lin\. Persona: Sketch artist\./);
  assert.deepEqual((await full.viewsOf(full.game, "en", "panel")).map((v) => v.block), [
    { type: "card", title: "Player persona", text: "Sketch artist.", rows: [{ name: "Name", value: "Lin" }] },
  ]);
  const t1 = await full.turn("Open sketchbook.", "Charcoal smudges.");
  assert.match(t1.judge, /Lin: Sketch artist\./);
  const beforeMsgs = t1.narrateMessages;

  // Name-only and text-only templates + cache-safe mid-game update.
  assert.ok((await full.game.call("kernel@1/change", { set: { "official.persona": { name: "Sora", text: "" } } })).ok);
  assert.deepEqual((await full.viewsOf(full.game, "en", "panel")).map((v) => v.block), [
    { type: "card", title: "Player persona", rows: [{ name: "Name", value: "Sora" }] },
  ]);
  const t2 = await full.turn("Walk on.", "Footsteps echo.");
  assert.match(t2.narrator, /The player character's name is Sora\./);
  const afterMsgs = t2.narrateMessages;
  assert.deepEqual(afterMsgs.slice(0, beforeMsgs.length), beforeMsgs);

  assert.ok((await full.game.call("kernel@1/change", { set: { "official.persona": { name: "", text: "Quiet archivist." } } })).ok);
  assert.deepEqual((await full.viewsOf(full.game, "en", "panel")).map((v) => v.block), [
    { type: "card", title: "Player persona", text: "Quiet archivist.", rows: [] },
  ]);
  assert.match((await full.turn("Listen.", "Rain taps.")).narrator, /The player character's persona: Quiet archivist\./);

  // Undo restores previous persona card, and save/restore preserves it.
  for (let i = 0; i < 2; i++) assert.ok((await full.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await full.viewsOf(full.game, "en", "panel")).map((v) => v.block), [
    { type: "card", title: "Player persona", rows: [{ name: "Name", value: "Sora" }] },
  ]);
  const restored = await full.roundTrip("persona-copy");
  assert.deepEqual((await full.viewsOf(restored, "en", "panel")).map((v) => v.block), [
    { type: "card", title: "Player persona", rows: [{ name: "Name", value: "Sora" }] },
  ]);

  // 3. Works alongside official.narrator-cast so every isolated actor receives the player persona.
  const cast = await createPluginHarness(
    {
      "official.narrator-cast": {
        world: "Harbor cafe.",
        maxSpeakers: 2,
        strategy: "round-robin",
        cast: [
          { id: "mia", name: "Mia", voice: "Warm barista." },
          { id: "ken", name: "Ken", voice: "Dry regular." },
        ],
      },
      "official.persona": { name: "Lin", text: "Sketch artist." },
    },
    { main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.persona"] },
  );
  cast.asked.length = 0;
  await cast.turn("Hello Mia and Ken.", "Welcome.");
  const actorCalls = cast.asked.filter((r) => r.purpose === "actor");
  assert.equal(actorCalls.length, 2);
  for (const req of actorCalls) {
    assert.match(req.messages.map((m) => m.text).join("\n"), /The player character is Lin\. Persona: Sketch artist\./);
  }
});
